import { futuresBase } from '../worker/futures.js'
import { invalidData } from '../worker/trading.js'
import { hour } from './alpha-indicators.js'
import { horizons } from './alpha-signals.js'

const minute = 60_000
export const feePerSide = 0.0005
const priceOnly = event => event.kind === 'risk' || event.kind === 'extended'

// Returns use one unit of initial contract notional. A risk warning has no
// trading direction, so it only records price movement, not simulated profit.
export function replayAlpha(event, candles, payments, periods) {
  const start = Math.ceil(event.at / minute) * minute
  const side = event.kind === 'short' ? -1 : priceOnly(event) ? 0 : 1
  const target = h => Math.floor((event.at + h * hour) / minute) * minute
  const until = target(periods.at(-1))
  if (!(event.price > 0) || !Array.isArray(payments) || !Array.isArray(candles)
    || candles.length !== (until - start) / minute) throw invalidData()
  const fees = payments.filter(p => p.fundingTime > event.at && p.fundingTime < until)
  if (side && event.nextAt && event.nextAt < until && !fees.some(p => Math.abs(p.fundingTime - event.nextAt) < minute)) {
    throw invalidData()
  }
  const outcomes = { ...event.outcomes }
  let funding = 0, payment = 0, peak = 1, adverse = 0, favorable = 0, drawdown = 0
  const deadlines = new Map(periods.map(h => [target(h), h]))
  for (const [i, k] of candles.entries()) {
    const [at, , high, low, close, , last] = k.map(Number)
    if (at !== start + i * minute || last !== at + minute - 1 || !(low > 0 && high >= close && close >= low)) throw invalidData()
    while (payment < fees.length && fees[payment].fundingTime <= last) {
      const p = fees[payment++]
      if (!(Number(p.markPrice) > 0) || !Number.isFinite(Number(p.fundingRate))) throw invalidData()
      funding -= side * Number(p.fundingRate) * Number(p.markPrice) / event.price
    }
    const move = close / event.price - 1
    const costs = feePerSide * (1 + close / event.price)
    const net = side * move + funding - costs
    const equity = side ? 1 + net : 1 + move
    peak = Math.max(peak, equity)
    drawdown = Math.max(drawdown, (peak - equity) / peak)
    adverse = Math.max(adverse, side === -1 ? high / event.price - 1 : 1 - low / event.price)
    favorable = Math.max(favorable, side === -1 ? 1 - low / event.price : high / event.price - 1)
    const h = deadlines.get(last + 1)
    if (h) outcomes[h] = { price: close, at: last + 1, change: move * 100, adverse: adverse * 100, favorable: favorable * 100,
      drawdown: drawdown * 100, net: side ? net * 100 : null, funding: side ? funding * 100 : null }
  }
  return outcomes
}

export async function settleAlpha(event, now, read) {
  const periods = horizons.filter(h => !event.outcomes[h] && now >= event.at + h * hour + 120_000)
  if (!periods.length) return event.outcomes
  const endTime = Math.floor((event.at + periods.at(-1) * hour) / minute) * minute - 1
  const symbol = event.symbol
  const candles = []
  for (let startTime = Math.ceil(event.at / minute) * minute; startTime < endTime; startTime += 1000 * minute) {
    const limit = Math.min(1000, (endTime + 1 - startTime) / minute)
    const page = await read(futuresBase, '/fapi/v1/klines', { symbol, interval: '1m', limit, startTime, endTime })
    if (!Array.isArray(page) || page.length !== limit) throw invalidData()
    candles.push(...page)
  }
  const payments = priceOnly(event) ? [] : await read(futuresBase, '/fapi/v1/fundingRate',
    { symbol, startTime: event.at + 1, endTime, limit: 100 })
  return replayAlpha(event, candles, payments, periods)
}
