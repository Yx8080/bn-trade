import { ApiError, binanceRequest, invalidData, isUsdtSymbol } from '../worker/trading.js'
import { futuresBase } from '../worker/futures.js'
import { settlementReplayMs } from './funding-simulation-book.js'

// The execution ledger survives a reset of the latency monitor. Only compare
// confirmed, single-attempt round trips with matched fills and a checked bill.
export function reviewRound(plan, report) {
  const { entry, exit, scheduledAt, openBeforeMs, closeAfterMs, side } = plan
  const totals = report?.totals
  const entryAt = report?.fillTimes?.entry?.last
  const exitAt = report?.fillTimes?.exit?.last
  if (plan.state !== 'closed' || plan.attempts !== 1 || plan.retries || !isUsdtSymbol(plan.symbol)
    || !['LONG', 'SHORT'].includes(side) || entry?.status !== 'FILLED' || exit?.status !== 'FILLED'
    || !Number.isSafeInteger(entryAt) || !Number.isSafeInteger(exitAt)
    || !Number.isSafeInteger(openBeforeMs) || !Number.isSafeInteger(closeAfterMs)
    || !(entryAt >= plan.openAt && entryAt < scheduledAt && exitAt >= plan.closeAt)
    || !(plan.income?.checkedAt >= scheduledAt + 60000) || !Array.isArray(plan.income.entries)
    || totals?.length !== 1 || totals[0].asset !== 'USDT') return null
  const { gross, fee, funding, net } = totals[0]
  const entryPrice = Number(entry.avgPrice)
  const notional = entryPrice * Number(entry.executedQty)
  if (!(entryPrice > 0 && notional > 0) || ![notional, gross, fee, funding ?? 0, net].every(Number.isFinite)) return null
  return { id: plan.id, symbol: plan.symbol, side, scheduledAt, openBeforeMs, closeAfterMs,
    checkedAt: plan.income.checkedAt, slippagePercent: plan.slippagePercent,
    channel: plan.exitChannel, entryLag: entryAt - plan.openAt, exitMs: exitAt - scheduledAt,
    entryPrice, notional, gross, fee, funding: funding ?? 0, net }
}

export function createReviewStore(db, pnl) {
  const checked = `SELECT p.payload, i.checked_at AS checkedAt, i.entries
    FROM funding_live_plans p JOIN funding_live_income i ON p.id=i.plan_id
    WHERE p.owner=? AND p.state='closed' AND p.scheduled_at>=?`
  const history = db.prepare(checked + ` AND (? IS NULL OR json_extract(p.payload,'$.seriesId')=?)
    AND (? IS NULL OR json_extract(p.payload,'$.symbol')=?) ORDER BY p.scheduled_at DESC LIMIT 100`)
  const byId = db.prepare(checked + ' AND p.id=?')
  function read(record) {
    if (!record) return null
    const plan = JSON.parse(record.payload)
    plan.income = { checkedAt: record.checkedAt, entries: JSON.parse(record.entries) }
    return reviewRound(plan, pnl.report(plan))
  }
  return {
    list(owner, from, series, symbol) {
      const records = history.all(owner, from, series, series, symbol, symbol)
      const rows = records.map(read).filter(Boolean)
      return { rows, excluded: records.length - rows.length }
    },
    get: (owner, from, id) => read(byId.get(owner, from, id)),
  }
}

// Public taker prints are a price comparison, not a fill simulation. Never
// substitute a later tick past settlement or look through an unobserved gap.
function validateTrades(trades, start, end) {
  let previous = start
  for (const t of trades) {
    const price = Number(t.p)
    if (!(price > 0) || !Number.isFinite(price) || !Number.isSafeInteger(t.T)
      || t.T < previous || t.T > end || typeof t.m !== 'boolean') throw invalidData()
    previous = t.T
  }
}

export function entryWindow(row, trades) {
  const at = row.scheduledAt
  validateTrades(trades, at - 5000, at - 1)
  const observed = trades.map(t => Number(t.p))
  const prices = {}
  for (const lead of [5000, 4000, 3000, 2000, 1000, 500]) {
    const target = at - lead + row.entryLag
    const tick = trades.find(t => t.T >= target && t.T <= target + 250 && t.m === (row.side === 'SHORT'))
    if (tick) prices[lead] = Number(tick.p)
  }
  return { prices, low: trades.length ? Math.min(...observed) : null, high: trades.length ? Math.max(...observed) : null }
}

// Optional comparison for old records without post-exit order books. Keep
// the last same-direction print in each observed millisecond, never a fill.
export function exitWindow(row, trades) {
  validateTrades(trades, row.scheduledAt + row.exitMs + 1, row.scheduledAt + settlementReplayMs)
  const prices = new Map()
  for (const t of trades) if (t.m === (row.side === 'LONG')) prices.set(t.T, t.p)
  return [...prices].map(([time, price]) => ({ time, price, realized: 0,
    floating: (Number(price) - row.entryPrice) * (row.side === 'LONG' ? 1 : -1) * row.notional / row.entryPrice }))
}

// Only called on demand by the review UI. No credentials or order reads are
// sent to the public endpoint. Bound the archive load even across multiple tabs.
export function createTradeArchive(env, busy) {
  const cache = new Map()
  const pending = new Map()
  const requests = []
  let resume = 0
  const pause = () => { throw new ApiError(429, 'ARCHIVE_BUSY', '历史成交查询暂缓，请稍后重试。') }
  async function fetchTrades(symbol, startTime, endTime, split = true) {
    const now = Date.now()
    while (requests.length && now - requests[0] >= 60000) requests.shift()
    if (busy() || now < resume || requests.length >= 24) pause()
    requests.push(now)
    const data = await binanceRequest({ fetchBinance: env.fetchBinance }, futuresBase, '/fapi/v1/aggTrades',
      { params: { symbol, startTime, endTime, limit: 1000 } })
    if (!Array.isArray(data)) throw invalidData()
    if (data.length < 1000) return data
    if (!split) throw new ApiError(409, 'INCOMPLETE_WINDOW', '成交过密，无法完整还原该区间。')
    const mid = Math.floor((startTime + endTime) / 2)
    const left = await fetchTrades(symbol, startTime, mid, false)
    return left.concat(await fetchTrades(symbol, mid + 1, endTime, false))
  }
  async function load(row, afterExit = false) {
    if (!row) throw new ApiError(404, 'NO_SETTLED_ROUND', '未找到可核对的实盘轮次。')
    const key = afterExit ? 'exit:' + row.id : row.id
    if (cache.has(key)) return cache.get(key)
    if (pending.has(key)) return pending.get(key)
    if (afterExit && row.exitMs >= settlementReplayMs) return []
    const request = afterExit
      ? fetchTrades(row.symbol, row.scheduledAt + row.exitMs + 1, row.scheduledAt + settlementReplayMs)
        .then(data => exitWindow(row, data))
      : fetchTrades(row.symbol, row.scheduledAt - 5000, row.scheduledAt - 1).then(data => entryWindow(row, data))
    pending.set(key, request)
    try {
      const result = await request
      if (cache.size >= 300) cache.delete(cache.keys().next().value)
      cache.set(key, result)
      return result
    }
    catch (error) {
      if ([418, 429].includes(error.status) && error.code !== 'ARCHIVE_BUSY') {
        resume = Date.now() + Math.max(60000, Number(error.headers?.['Retry-After'] || 0) * 1000 || 0)
      }
      throw error
    } finally { pending.delete(key) }
  }
  return { load, cached: id => cache.get(id) }
}
