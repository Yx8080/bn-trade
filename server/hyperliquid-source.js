import { parseHyperliquidId } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'

const infoUrl = new URL('https://api.hyperliquid.xyz/info')
const leaderboardUrl = new URL('https://stats-data.hyperliquid.xyz/Mainnet/leaderboard')
const infoFillLimit = 2_000
const backfillAge = 24 * 60 * 60 * 1000
const leaderboardLimit = 64 * 1024 * 1024
const invalid = () => new ApiError(502, 'HYPERLIQUID_INVALID_SAMPLE', 'Hyperliquid 返回的数据格式异常。')
const unavailable = () => new ApiError(502, 'HYPERLIQUID_UNAVAILABLE', '暂时无法读取 Hyperliquid 公开数据。')

function amount(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const result = Number(value)
  return Number.isFinite(result) ? result : null
}

export function parseHyperliquidPayload(raw) {
  try {
    return JSON.parse(raw, (key, value, context) =>
      (key === 'tid' || key === 'oid') && typeof value === 'number' ? context.source : value)
  } catch { throw invalid() }
}

export function hyperliquidPositions(data, dex) {
  if (!Array.isArray(data?.assetPositions)) throw invalid()
  return data.assetPositions.flatMap(({ position } = {}) => {
    const size = amount(position?.szi)
    const coin = position?.coin
    if (typeof coin !== 'string' || !coin || size === null) throw invalid()
    if (!size) return []
    const symbol = dex && !coin.includes(':') ? dex + ':' + coin : coin
    const notional = amount(position.positionValue)
    return [{ symbol, side: size > 0 ? 'LONG' : 'SHORT', size: Math.abs(size), notional,
      entryPrice: amount(position.entryPx), pnl: amount(position.unrealizedPnl),
      liquidationPrice: amount(position.liquidationPx), leverage: amount(position.leverage?.value),
      markPrice: notional === null ? null : notional / Math.abs(size) }]
  })
}

export function hyperliquidFills(fills, startTime, endTime) {
  if (!Array.isArray(fills)) throw invalid()
  const rows = new Map()
  for (const raw of fills) {
    const time = raw?.time
    const symbol = raw?.coin
    if (!Number.isSafeInteger(time) || typeof symbol !== 'string' || !symbol) throw invalid()
    if (time < startTime || time > endTime || symbol.startsWith('@') || symbol.startsWith('#') || symbol.includes('/')) continue
    const price = amount(raw.px)
    const quantity = amount(raw.sz)
    const start = amount(raw.startPosition)
    const tradeId = String(raw.tid)
    const orderId = String(raw.oid)
    if (!/^\d+$/.test(tradeId) || (raw.side !== 'B' && raw.side !== 'A') ||
      !(price > 0) || !(quantity > 0) || start === null || !Number.isFinite(price * quantity)) throw invalid()
    const id = `${symbol}:${tradeId}:${raw.side}`
    rows.set(id, { id, tradeId, ...(/^\d+$/.test(orderId) && { orderId }),
      symbol, time, price, quantity, start, side: raw.side, notional: price * quantity,
      direction: typeof raw.dir === 'string' ? raw.dir : '', pnl: amount(raw.closedPnl),
      fee: amount(raw.fee), feeAsset: typeof raw.feeToken === 'string' ? raw.feeToken.trim() : '' })
  }
  return [...rows.values()]
}

async function readResponse(fetchPublic, url, options) {
  let response
  try {
    response = await fetchPublic(url, { ...options, redirect: 'error' })
  } catch { throw unavailable() }
  if (response.ok || response.status === 304) return response
  await response.body?.cancel().catch(() => {})
  const error = new ApiError(response.status === 429 ? 429 : 502, 'HYPERLIQUID_UPSTREAM',
    `Hyperliquid 接口返回 HTTP ${response.status}。`)
  error.retryAfter = response.headers.get('retry-after')
  throw error
}

export async function fetchHyperliquidInfo(fetchPublic, body, signal, endpoint = infoUrl) {
  const timeout = AbortSignal.timeout(8_000)
  const response = await readResponse(fetchPublic, endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const raw = await response.text().catch(() => { throw unavailable() })
  return parseHyperliquidPayload(raw)
}

export function createHyperliquidSource(fetchPublic = fetch, now = Date.now, fetchRanking = fetchPublic) {
  let dexCache
  let ranked
  let etag
  let rankingPending
  let rankingNextAt = 0
  let rankingError

  const info = (body, signal) => fetchHyperliquidInfo(fetchPublic, body, signal)

  async function positions(user, signal) {
    if (!dexCache || dexCache.expiresAt <= now()) {
      const dexs = await info({ type: 'perpDexs' }, signal)
      if (!Array.isArray(dexs) || dexs[0] !== null || dexs.slice(1).some(dex =>
        typeof dex?.name !== 'string' || !/^[\w-]{1,16}$/.test(dex.name))) throw invalid()
      dexCache = { names: ['', ...new Set(dexs.slice(1).map(dex => dex.name))], expiresAt: now() + 1_800_000 }
    }
    const markets = await Promise.allSettled(dexCache.names.map(async dex => {
      const data = await info({ type: 'clearinghouseState', user, dex }, signal)
      return hyperliquidPositions(data, dex)
    }))
    const failed = markets.find(result => result.status === 'rejected' && result.reason?.status === 429)
      ?? markets.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    return markets.flatMap(result => result.value)
  }

  async function readFills(request, startTime, endTime, signal) {
    const result = await info({ ...request, aggregateByTime: false }, signal)
    if (!Array.isArray(result) || result.length > infoFillLimit) throw invalid()
    const rows = hyperliquidFills(result, startTime, endTime)
    const full = result.length === infoFillLimit
    if (request.type === 'userFillsByTime' && full) {
      const lastTime = result.reduce((time, fill) => fill.time <= endTime ? Math.max(time, fill.time) : time, startTime)
      // The time cursor is inclusive. Keep the boundary fills on the next page so ties deduplicate by fill ID.
      return { rows, resumeAt: Math.max(lastTime, startTime + 1), capped: lastTime === startTime }
    }
    // A full initial snapshot only covers the newest trades. Fetch the earlier
    // part of the day through the normal paged recovery path, even on a cold start.
    const capped = full && result.every(row => row.time >= startTime)
    return { rows, resumeAt: capped ? startTime : null, capped }
  }

  function fillsByTime(user, startTime, endTime, signal) {
    return readFills({ type: 'userFillsByTime', user, startTime, endTime }, startTime, endTime, signal)
  }

  function fills(user, previousAt, at, signal, resumeAt) {
    if (previousAt != null || resumeAt != null) {
      return fillsByTime(user, resumeAt ?? Math.max(0, previousAt - 30_000), at, signal)
    }
    return readFills({ type: 'userFills', user }, at - backfillAge, at, signal)
  }

  async function downloadRanking(fetcher, signal, timeout) {
    const headers = { Accept: 'application/json', 'Accept-Encoding': 'gzip, deflate, br' }
    if (etag) headers['If-None-Match'] = etag
    const response = await readResponse(fetcher, leaderboardUrl, { headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) })
    if (response.status === 304 && ranked) return
    if (!response.body || Number(response.headers.get('content-length')) > leaderboardLimit) {
      await response.body?.cancel().catch(() => {})
      throw invalid()
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > leaderboardLimit) throw invalid()
      chunks.push(chunk)
    }
    return { response, data: JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) }
  }

  async function rank(signal) {
    let result
    try {
      result = await downloadRanking(fetchRanking, signal, 10_000)
    } catch (error) {
      if (fetchRanking === fetchPublic || signal.aborted || error.status === 429) throw error
      result = await downloadRanking(fetchPublic, signal, 25_000)
    }
    if (!result) return
    const { data, response } = result
    if (!Array.isArray(data?.leaderboardRows)) throw invalid()
    const candidates = new Map()
    for (const row of data.leaderboardRows) {
      const id = typeof row?.ethAddress === 'string' && parseHyperliquidId(row.ethAddress)
      if (!id || !Array.isArray(row.windowPerformances)) continue
      const windows = Object.fromEntries(row.windowPerformances.filter(item => Array.isArray(item) && item.length === 2))
      const equity = amount(row.accountValue)
      const volume = amount(windows.month?.vlm)
      const weekVolume = amount(windows.week?.vlm)
      if (!(equity > 0) || !(volume >= 1_000_000) || !(weekVolume >= 100_000)) continue
      candidates.set(id, { id, equity, volume, pnl: amount(windows.month?.pnl), roi: amount(windows.month?.roi),
        weekPnl: amount(windows.week?.pnl),
        name: typeof row.displayName === 'string' ? row.displayName.trim().slice(0, 80) : '' })
    }
    const active = [...candidates.values()]
    if (!active.length) throw invalid()
    const whales = active.sort((a, b) => b.equity - a.equity).slice(0, 10)
    const smart = active.filter(row => row.equity >= 250_000 && row.pnl > 0 && row.weekPnl > 0 && row.roi > 0)
      .sort((a, b) => b.pnl - a.pnl).slice(0, 10)
    const asOf = Date.parse(response.headers.get('last-modified'))
    ranked = { asOf: Number.isFinite(asOf) ? asOf : null, fetchedAt: now(), whales, smart }
    etag = response.headers.get('etag')
  }

  async function leaderboard(signal) {
    if (now() >= rankingNextAt && !rankingPending) {
      rankingPending = rank(signal).then(() => {
        rankingError = undefined
        rankingNextAt = now() + 30 * 60 * 1000
      }, cause => {
        rankingError = cause instanceof ApiError ? cause : unavailable()
        rankingNextAt = now() + 60_000
      }).finally(() => { rankingPending = undefined })
    }
    await rankingPending
    if (!ranked) throw rankingError ?? unavailable()
    return { ...ranked, error: rankingError?.message ?? '' }
  }
  return { positions, fills, fillsByTime, leaderboard }
}
