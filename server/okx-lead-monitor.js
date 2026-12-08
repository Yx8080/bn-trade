import { randomUUID } from 'node:crypto'
import { okxLeadCode } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'
import { okxLeadKinds } from './okx-lead-store.js'

const paths = { current: 'public-current-subpositions', closed: 'public-subpositions-history' }
const intervals = { current: 8_000, closed: 30_000 }
const requestGap = 1_000
const pageSize = 100
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const blankState = () => ({ lastSuccessAt: null, error: '' })
const invalidPage = () => new ApiError(502, 'INVALID_OKX_LEAD_SAMPLE', '欧易返回的带单仓位格式异常，将自动重试。')

function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !decimal.test(value.trim()))) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function timestamp(value) {
  const parsed = number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function publicText(value) {
  return typeof value === 'string' ? value.trim() || null : null
}

function position(row, kind, code) {
  if (!row || typeof row.subPosId !== 'string' || !/^\d{1,30}$/.test(row.subPosId)
    || (row.uniqueCode && row.uniqueCode !== code) || (row.instType && row.instType !== 'SWAP')) throw invalidPage()
  const size = number(row.subPos)
  const direction = row.posSide === 'long' || (row.posSide === 'net' && size > 0) ? 'long'
    : row.posSide === 'short' || (row.posSide === 'net' && size < 0) ? 'short' : null
  const open = kind === 'current'
  return { positionId: row.subPosId, symbol: publicText(row.instId), direction, asset: publicText(row.ccy),
    quantity: size == null ? null : Math.abs(size), openedAt: timestamp(row.openTime), closedAt: open ? null : timestamp(row.closeTime),
    openPrice: number(row.openAvgPx), otherPrice: number(open ? row.markPx : row.closeAvgPx),
    pnl: number(open ? row.upl : row.pnl) }
}

async function subpositions(fetchOkx, task, after) {
  const code = okxLeadCode(task.id)
  const url = new URL('/api/v5/copytrading/' + paths[task.kind], 'https://www.okx.com')
  url.search = new URLSearchParams({ instType: 'SWAP', uniqueCode: code, limit: String(pageSize) })
  if (after) url.searchParams.set('after', after)
  const signal = AbortSignal.any([task.controller.signal, AbortSignal.timeout(8_000)])
  let response
  try {
    response = await fetchOkx(url, { signal, redirect: 'error', headers: { Accept: 'application/json' } })
    if (!response.ok) {
      const error = new ApiError(response.status, 'OKX_LEAD_UPSTREAM', `欧易带单接口返回 HTTP ${response.status}，将自动重试。`)
      error.retryAfter = response.headers.get('retry-after')
      await response.body?.cancel().catch(() => {})
      throw error
    }
    const data = JSON.parse(await response.text(), (key, value, context) =>
      key === 'subPosId' && typeof value === 'number' ? context.source : value)
    if (['59269', '60004'].includes(data?.code)) {
      throw new ApiError(404, 'OKX_LEAD_NOT_FOUND', '欧易未找到该合约带单员。请检查带单主页链接或 ID。')
    }
    if (['50011', '50061'].includes(data?.code)) {
      throw new ApiError(429, 'OKX_LEAD_RATE_LIMIT', '欧易带单接口限流，将自动重试。')
    }
    if (data?.code !== '0') {
      const suffix = /^\d{5}$/.test(data?.code) ? `（${data.code}）` : ''
      throw new ApiError(502, 'OKX_LEAD_UPSTREAM', `欧易暂未返回公开带单仓位${suffix}，将自动重试。`)
    }
    if (!Array.isArray(data.data) || data.data.length > pageSize) throw invalidPage()
    return data.data.map(row => position(row, task.kind, code))
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(502, 'OKX_LEAD_UNAVAILABLE', '暂时无法读取欧易公开带单数据，将自动重试。')
  }
}

function retryDelay(error, at, failures) {
  const header = error.retryAfter
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - at
  if (Number.isSafeInteger(wait) && wait > 0) return Math.max(requestGap, wait)
  if (error.status === 404) return 300_000
  if ([401, 403, 429, 451].includes(error.status)) return 60_000
  return Math.min(60_000, 5_000 * 2 ** (failures - 1))
}

export function createOkxLeadMonitor({ fetchOkx = fetch, getStore, getPortfolioIds, now = Date.now }) {
  const tasks = new Map()
  const owner = randomUUID()
  let stopped = false
  let leaseUntil = 0
  let nextAt = 0
  let running

  function refresh() {
    if (stopped) return new Set()
    const ids = new Set(getPortfolioIds())
    for (const [key, task] of tasks) {
      if (ids.has(task.id)) continue
      tasks.delete(key)
      task.controller.abort()
    }
    for (const id of ids) for (const kind of okxLeadKinds) {
      const key = `${id}:${kind}`
      if (!tasks.has(key)) tasks.set(key, { key, id, kind, controller: new AbortController(), dueAt: 0, failures: 0 })
    }
    return ids
  }

  function status(ids) {
    const active = refresh()
    const store = getStore()
    return [...new Set(ids)].filter(id => active.has(id)).map(id => store.status(id) ?? {
      portfolioId: id, current: blankState(), closed: blankState(),
    })
  }

  async function sample(task, store) {
    const { id, kind } = task
    const saved = store.status(id) ?? { portfolioId: id, current: blankState(), closed: blankState() }
    task.scan ??= { rows: new Map(), after: undefined }
    const scan = task.scan
    const current = () => !stopped && leaseUntil > now() && !task.controller.signal.aborted
    try {
      const page = await subpositions(fetchOkx, task, scan.after)
      if (!current()) return
      const at = now()
      for (const row of page) {
        if (scan.rows.has(row.positionId)) throw invalidPage()
        scan.rows.set(row.positionId, { ...row, observedAt: at })
      }
      // OKX paginates history by sub-position ID. An older ID can have a recent close time.
      if (page.length === pageSize) {
        scan.after = page.at(-1).positionId
        return
      }
      store.record({ ...saved, [kind]: { lastSuccessAt: at, error: '' } }, kind, scan.rows)
      task.scan = undefined
      task.dueAt = at + intervals[kind]
      task.failures = 0
    } catch (error) {
      task.scan = undefined
      if (!current()) return
      const at = now()
      task.dueAt = at + retryDelay(error, at, ++task.failures)
      if (error.retryAfter || [401, 403, 429, 451].includes(error.status)) {
        nextAt = Math.max(nextAt, task.dueAt)
        store.schedule(owner, nextAt)
      }
      store.save({ ...saved, [kind]: { ...saved[kind],
        error: error instanceof ApiError ? error.message : '暂时无法保存欧易带单仓位，将自动重试。' } })
    }
  }

  function poll() {
    if (stopped || running) return running
    try {
      const at = now()
      if (at < nextAt || !refresh().size) return
      const task = [...tasks.values()].find(task => task.dueAt <= at)
      if (!task) return
      const store = getStore()
      if (leaseUntil - at <= 10_000) {
        const lease = store.claim(owner, at, at + 30_000)
        if (!lease) {
          leaseUntil = 0
          for (const pending of tasks.values()) pending.scan = undefined
          return
        }
        leaseUntil = at + 30_000
        nextAt = Math.max(nextAt, lease.nextAt)
        if (at < nextAt) return
      }
      nextAt = at + requestGap
      store.schedule(owner, nextAt)
      tasks.delete(task.key)
      tasks.set(task.key, task)
      running = sample(task, store).catch(report).finally(() => { running = undefined })
      return running
    } catch (error) { report(error) }
  }

  function report(error) {
    nextAt = Math.max(nextAt, now() + requestGap)
    console.warn('读取欧易带单监控失败', error?.code ?? error?.name)
  }

  const timer = setInterval(poll, 500)
  timer.unref()
  return { refresh, status, poll, async close() {
    stopped = true
    clearInterval(timer)
    for (const task of tasks.values()) task.controller.abort()
    await running
    if (leaseUntil) getStore().release(owner)
  } }
}
