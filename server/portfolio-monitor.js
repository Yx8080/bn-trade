import { randomUUID } from 'node:crypto'
import worker from '../worker/index.js'
import { ApiError } from '../worker/trading.js'
import { copySignalDisclosureWindow as recentOverlap, copySignalHistory, copySignalOverlap, normalizeCopySignal } from './copy-signals.js'

const interval = 5_000
const copyPollInterval = 2_000
const minCopyRequestGap = 1_000
const maxConcurrentRequests = 2
const historyWindow = 86_400_000
const pageSize = 50
const exactNumericFields = new Set(['orderId', 'positionId', 'avgPrice', 'executedQty', 'quoteQuantity', 'totalPnl'])

async function historyPage(fetchBinance, portfolioId, { startTime, endTime, indexValue }, signal) {
  const body = { portfolioId, startTime, endTime, pageSize, indexValue }
  const req = new Request('http://localhost/api/binance/latest-records', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const response = await worker.fetch(req, { fetchBinance: (url, init) =>
    fetchBinance(url, { ...init, signal: AbortSignal.any([signal, init.signal]) }) })
  const data = JSON.parse(await response.text(), (key, value, context) =>
    typeof value === 'number' && exactNumericFields.has(key) ? context.source : value)
  if (!response.ok || data?.code !== '000000' || data.success === false || !Array.isArray(data.data?.list)) {
    const message = data?.code === '11012005' ? '币安查询繁忙（11012005），将自动重试。'
      : data?.message || '币安暂未提供这个组合的公开成交。'
    const error = new ApiError(response.ok ? 502 : response.status, 'MONITOR_UPSTREAM', message)
    error.retryAfter = response.headers.get('Retry-After')
    error.offline = ['UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE'].includes(data?.code)
    throw error
  }
  return data.data
}

function backoff(error, now, failures) {
  const header = error.retryAfter ?? error.headers?.['Retry-After']
  const after = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  if (Number.isFinite(after) && after > 0) return Math.max(interval, after)
  if ([401, 403, 418, 429, 451].includes(error.status)) return 60_000
  return Math.min(60_000, interval * 2 ** Math.min(4, failures - 1))
}

export function createPortfolioMonitor({ fetchBinance, getStore, getPortfolioIds, getCopyPortfolios = () => [],
  getCopySignals, getSamplerStore, onCopyUpdate, now = Date.now }) {
  const feeds = new Map()
  const owner = randomUUID()
  let leaseUntil = 0
  let stopped = false
  let nextAt = 0
  let nextWatchlistAt = 0
  let watchlistRequest
  let preferCopy = true
  const running = new Map()

  function refresh(at = now()) {
    if (stopped) return
    const copies = new Map(getCopyPortfolios().map(({ id, since }) => [id, since]))
    const ids = new Set([...getPortfolioIds(), ...copies.keys()])
    for (const [id, feed] of feeds) {
      if (ids.has(id)) continue
      feeds.delete(id)
      feed.controller.abort()
      if (leaseUntil > at) getSamplerStore?.().remove(id)
    }
    for (const id of ids) {
      const feed = feeds.get(id)
      const since = copies.get(id)
      if (feed) {
        feed.endTime = Math.max(feed.endTime, at)
        feed.copySince = since
      }
      else {
        feeds.set(id, { id, controller: new AbortController(), startedAt: at, endTime: at,
          sampledThrough: -1, history: undefined, lastSuccessAt: null, lastPositionChangeAt: null, error: '',
          failures: 0, retryAt: 0, nextPollAt: 0, copySince: since })
      }
    }
  }

  function feedStatus(feed) {
    return { portfolioId: feed.id, startedAt: feed.startedAt, lastSuccessAt: feed.lastSuccessAt,
      syncing: feed.sampledThrough < 0, sampledThrough: feed.sampledThrough < 0 ? null : feed.sampledThrough,
      lastPositionChangeAt: feed.lastPositionChangeAt, error: feed.error }
  }

  function status(ids) {
    refresh()
    return [...new Set(ids)].flatMap(id => {
      const feed = feeds.get(id)
      if (!feed) return []
      return [getSamplerStore?.().status(id) ?? feedStatus(feed)]
    })
  }

  function current(feed) {
    return !stopped && (!getSamplerStore || leaseUntil > now()) && feeds.get(feed.id) === feed
  }

  function newQuery(feed, copy) {
    const target = feed.endTime
    // Keep an overlap for delayed disclosures. Older copy positions can need
    // successive windows when the service has been offline for more than a day.
    let startTime = Math.max(0, target - historyWindow, Math.min(feed.sampledThrough, target - recentOverlap))
    if (copy && feed.copySince != null) {
      const needed = Math.max(0, target - copySignalHistory, feed.copySince - copySignalOverlap)
      const saved = getCopySignals().status(feed.id)
      if (needed < startTime) {
        startTime = saved?.start != null && saved.start <= needed && saved.end >= needed
          ? Math.min(startTime, Math.max(needed, saved.end - copySignalOverlap)) : needed
      }
    }
    return { startTime, endTime: Math.min(target, startTime + (copy ? feed.querySpan ?? historyWindow : historyWindow)),
      archiveSince: target - historyWindow, cursors: new Set(), count: 0,
      rows: copy ? new Map() : undefined }
  }

  function collectCopyRows(rows, list) {
    const previousCount = rows.size
    for (const row of list) {
      const key = JSON.stringify([row?.orderId, row?.symbol, row?.positionSide, row?.side, row?.type, row?.status,
        row?.orderTime, row?.orderUpdateTime, row?.executedQty, row?.avgPrice, row?.totalPnl, row?.positionId])
      if (!rows.has(key)) rows.set(key, row)
    }
    return rows.size - previousCount
  }

  async function sample(feed) {
    const copy = feed.copySince !== undefined
    if (!feed.history?.indexValue || Boolean(feed.history.rows) !== copy
      || (!copy && feed.history.endTime <= feed.endTime - historyWindow)) feed.history = newQuery(feed, copy)
    const query = feed.history
    const { startTime, endTime } = query
    const { list, total, indexValue } = await historyPage(fetchBinance, feed.id, query, feed.controller.signal)
    if (!current(feed)) return
    const newRows = copy ? collectCopyRows(query.rows, list) : list.length
    query.count += newRows
    const validTotal = Number.isSafeInteger(total) && total >= 0
    const hasCursor = list.length > 0 && typeof indexValue === 'string' && indexValue !== '' && indexValue !== '-1'
    // Binance can undercount the rows or return the last row's cursor on the final page.
    // Confirm a full page or a count mismatch by reading the cursor when one is available.
    const hasMore = hasCursor && (list.length >= pageSize || query.count !== total)
    const incomplete = (hasMore && query.cursors.has(indexValue))
      || (copy && (!validTotal || (list.length > 0 && newRows === 0)))
      || (!hasMore && validTotal && query.count < total)
    const visible = list.filter(row => {
      const raw = row?.orderUpdateTime
      const time = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
      return Number.isSafeInteger(time) && time >= Math.max(startTime, query.archiveSince) && time <= endTime
    })
    if (visible.length) {
      const observedAt = now()
      const changed = getStore().record(feed.id, { startTime, endTime, rows: visible, observedAt, deferPaperCopy: true })
      // An older entry can complete a position whose close was already saved.
      if (changed.length) feed.lastPositionChangeAt = observedAt
    }
    if (incomplete) {
      feed.history = undefined
      if (copy) feed.querySpan = Math.max(recentOverlap, Math.floor((endTime - startTime) / 2))
      throw new ApiError(502, 'MONITOR_UPSTREAM_CURSOR', '币安返回的成交分页不完整，将重新同步。')
    }
    if (hasMore) {
      query.cursors.add(indexValue)
      query.indexValue = indexValue
    } else {
      if (copy) {
        const signals = new Map()
        try {
          for (const row of query.rows.values()) {
            const signal = normalizeCopySignal(feed.id, row)
            if (signal && signal.time >= startTime && signal.time <= endTime && !signals.has(signal.id)) signals.set(signal.id, signal)
          }
        } catch (error) {
          feed.history = undefined
          throw error
        }
        if (getCopySignals().publish(feed.id, startTime, endTime, signals.values(), now())) onCopyUpdate?.(feed.id)
      }
      // Binance pages newest-first. Only release paper signals once the full
      // range is archived, so a close cannot overtake an entry on an older page.
      getStore().recordPaperRange?.(feed.id, Math.max(startTime, query.archiveSince), endTime)
      feed.sampledThrough = endTime
      if (endTime >= feed.endTime - recentOverlap) delete feed.querySpan
      feed.history = undefined
    }
    feed.lastSuccessAt = now()
    feed.error = ''
    feed.failures = 0
  }

  function deferRequests(samplerStore, deadline) {
    nextAt = Math.max(nextAt, deadline)
    samplerStore?.schedule(owner, nextAt)
  }

  async function sampleFeed(feed, samplerStore, isCopy, hasCopy) {
    try {
      await sample(feed)
    } catch (error) {
      if (current(feed)) {
        feed.error = error instanceof ApiError ? error.message : '监控采样暂时失败，请稍后查看。'
        if (feed.copySince !== undefined) {
          const signals = getCopySignals()
          if (signals.status(feed.id)?.error !== feed.error) signals.fail(feed.id, feed.error)
        }
        const failedAt = now()
        feed.retryAt = failedAt + backoff(error, failedAt, ++feed.failures)
        if ([401, 403, 418, 429, 451].includes(error.status) || error.offline || error.retryAfter || error.headers?.['Retry-After']) {
          deferRequests(samplerStore, feed.retryAt)
        }
      }
    } finally {
      if (current(feed)) {
        if (!isCopy) {
          nextWatchlistAt = now() + interval
          if (!hasCopy) deferRequests(samplerStore, nextWatchlistAt)
        }
        samplerStore?.save(feedStatus(feed))
      }
    }
  }

  function onPollError(error) {
    nextAt = Math.max(nextAt, now() + interval)
    console.warn('读取后台监控组合失败', error?.code ?? error?.name)
  }

  function dispatch() {
    const at = now()
    if (stopped) return
    const samplerStore = getSamplerStore?.()
    if (samplerStore && leaseUntil - at <= 15_000) {
      const lease = samplerStore.claim(owner, at, at + 30_000)
      if (!lease) { leaseUntil = 0; return }
      leaseUntil = at + 30_000
      nextAt = Math.max(nextAt, lease.nextAt)
    }
    if (at < nextAt) return
    refresh(at)
    const hasCopy = [...feeds.values()].some(feed => feed.copySince !== undefined)
    if (running.size >= (hasCopy ? maxConcurrentRequests : 1)) return
    let feed
    for (const candidate of feeds.values()) {
      if (running.has(candidate) || at < Math.max(candidate.nextPollAt, candidate.retryAt)
        || (!candidate.history && candidate.endTime <= candidate.sampledThrough)) continue
      const isCopy = candidate.copySince !== undefined
      if (!isCopy && (watchlistRequest || at < nextWatchlistAt)) continue
      feed ??= candidate
      if (isCopy === preferCopy) { feed = candidate; break }
    }
    if (!feed) return

    const isCopy = feed.copySince !== undefined
    deferRequests(samplerStore, at + (hasCopy ? minCopyRequestGap : interval))
    if (isCopy) feed.nextPollAt = at + copyPollInterval
    // Rotate eligible portfolios within each class, with slots for the watchlist between copy polls.
    preferCopy = !isCopy
    feeds.delete(feed.id)
    feeds.set(feed.id, feed)
    const request = sampleFeed(feed, samplerStore, isCopy, hasCopy).catch(onPollError).finally(() => {
      running.delete(feed)
      if (!isCopy) watchlistRequest = undefined
    })
    running.set(feed, request)
    if (!isCopy) watchlistRequest = request
    return request
  }

  function poll() {
    try { return dispatch() ?? running.values().next().value }
    catch (error) { onPollError(error) }
  }
  const timer = setInterval(poll, 250)
  timer.unref()
  return { refresh, status, poll, async close() {
    stopped = true
    clearInterval(timer)
    for (const feed of feeds.values()) feed.controller.abort()
    feeds.clear()
    await Promise.all(running.values())
    if (leaseUntil) {
      leaseUntil = 0
      getSamplerStore().release(owner)
    }
  } }
}
