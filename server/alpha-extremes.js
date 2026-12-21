import { futuresBase } from '../worker/futures.js'
import { invalidData } from '../worker/trading.js'
import { trackingWindow } from './alpha-rounds.js'

const minute = 60_000

// Reconcile WS gaps after restarts and backfill old rounds. Only full bars
// belong to the window. Query trades for the two partial minutes separately.
export async function readExtremes(entry, now, read) {
  const { symbol, at, start } = entry
  const until = at + trackingWindow
  const stop = now >= until + 2000 ? until : Math.floor((now - 2000) / minute) * minute
  const first = Math.ceil(start / minute) * minute
  const end = Math.min(Math.floor(stop / minute) * minute, first + 1000 * minute)
  const result = { high: null, low: null, to: start, partial: false }
  function include(high, low, time) {
    if (!(low > 0 && high >= low && Number.isFinite(high))) throw invalidData()
    if (!result.high || high > result.high) { result.high = high; result.highAt = time }
    if (!result.low || low < result.low) { result.low = low; result.lowAt = time }
  }
  let budget = 12
  async function boundary(from, to) {
    if (from >= to) return
    // A whole minute containing pre-trigger trades can prove the extrema
    // unchanged, but must never supply an out-of-window high or low.
    if (entry.partial && from === at && entry.high && entry.low) {
      const time = Math.floor(from / minute) * minute
      const bars = await read(futuresBase, '/fapi/v1/klines',
        { symbol, interval: '1m', startTime: time, endTime: time + minute - 1, limit: 1 })
      const k = bars?.[0]
      if (k?.[0] === time && k[6] === time + minute - 1 && Number(k[2]) >= Number(k[3]) &&
          Number(k[2]) <= entry.high && Number(k[3]) >= entry.low) return
    }
    if (--budget < 0) { result.partial = true; return }
    const trades = await read(futuresBase, '/fapi/v1/aggTrades', { symbol, startTime: from, endTime: to - 1, limit: 1000 })
    if (!Array.isArray(trades)) throw invalidData()
    if (trades.length >= 1000 && to - from > 1) {
      const mid = Math.floor((from + to) / 2)
      await boundary(from, mid)
      await boundary(mid, to)
      return
    }
    if (trades.length >= 1000) result.partial = true
    for (const trade of trades) {
      if (trade.T >= from && trade.T < to) include(Number(trade.p), Number(trade.p), trade.T)
    }
  }
  if (stop <= start && !entry.partial) return result
  if (end > first) {
    const bars = await read(futuresBase, '/fapi/v1/klines',
      { symbol, interval: '1m', startTime: first, endTime: end - 1, limit: (end - first) / minute })
    if (!Array.isArray(bars) || bars.length !== (end - first) / minute) throw invalidData()
    for (const [i, bar] of bars.entries()) {
      const time = first + i * minute
      if (bar[0] !== time || bar[6] !== time + minute - 1) throw invalidData()
      include(Number(bar[2]), Number(bar[3]), time)
    }
  }
  const to = end === Math.floor(until / minute) * minute && stop === until ? until : end
  try {
    if (entry.partial || start === at) await boundary(at, Math.min(Math.ceil(at / minute) * minute, to))
    if (to === until) await boundary(Math.floor(until / minute) * minute, until)
  } catch {
    // Do not lose hours of verified candles when partial trade history is unavailable.
    result.partial = true
  }
  result.to = to
  return result
}
