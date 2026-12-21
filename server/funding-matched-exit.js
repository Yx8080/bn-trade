import Decimal from 'decimal.js'
import { isDecimal, isPositiveDecimal } from '../worker/trading.js'
import { historyWeek, readHistoryRange, tradeLookback } from './futures-history-range.js'

// This is accounting only. Do not synthesize a platform order or use these
// historical fills as permission to submit, retry or suppress a live exit.
export function canMatchExit(row, now) {
  return row?.state === 'closed' && !!row.entry && !row.exitSentAt && !row.attempts && !row.exit
    && Number.isSafeInteger(row.entrySentAt) && Number.isSafeInteger(row.flatAt) && row.flatAt >= row.entrySentAt
    && row.flatAt - row.entrySentAt < historyWeek - 1000 && now - row.entrySentAt < tradeLookback
}

export async function readMatchedExit(read, row) {
  const start = row.entrySentAt - 1000
  const rows = await readHistoryRange(read, '/fapi/v1/userTrades', start, row.flatAt, { symbol: row.symbol })
  const seen = new Set()
  const trades = []
  for (const t of rows) {
    if (t?.symbol !== row.symbol || t.positionSide !== row.positionSide || !Number.isSafeInteger(t.time)
      || t.time < start || t.time > row.flatAt || !/^\d{1,20}$/.test(t.id) || !/^\d{1,20}$/.test(t.orderId)
      || seen.has(t.id) || !isPositiveDecimal(t.qty) || !isPositiveDecimal(t.price)
      || !isDecimal(t.realizedPnl) || !isDecimal(t.commission) || !t.commissionAsset) return
    seen.add(t.id)
    const opening = t.orderId === row.entry.orderId
    if (t.side !== ((row.side === 'LONG') === opening ? 'BUY' : 'SELL')) return
    trades.push({ event: opening ? 'entry' : 'exit', id: t.id, orderId: t.orderId,
      time: t.time, quantity: t.qty, price: t.price, realized: Number(t.realizedPnl),
      realizedAsset: t.marginAsset ?? 'USDT', fee: Number(t.commission), feeAsset: t.commissionAsset })
  }
  trades.sort((a, b) => a.time - b.time || (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
  // Accept only an unambiguous cycle with exactly one other order. Split
  // fills count towards the same order, never towards two independent exits.
  const boundary = trades.findIndex(t => t.event === 'exit')
  if (boundary <= 0) return
  const exits = trades.slice(boundary)
  const orderId = exits[0].orderId
  if (exits.some(t => t.orderId !== orderId)) return
  const quantity = rows => rows.reduce((s, t) => s.plus(t.quantity), new Decimal(0))
  const size = new Decimal(row.entry.executedQty)
  if (!quantity(trades.slice(0, boundary)).eq(size) || !quantity(exits).eq(size)) return
  const quote = exits.reduce((s, t) => s.plus(new Decimal(t.price).mul(t.quantity)), new Decimal(0))
  return { orderId, time: exits.at(-1).time, quantity: size.toFixed(), price: quote.div(size).toSignificantDigits(12).toFixed(), trades }
}
