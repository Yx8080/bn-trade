import Decimal from 'decimal.js'
import { decimal, scale, sizeMarketOrder, units } from '../worker/futures-sizing.js'
import { isPositiveDecimal } from '../worker/trading.js'

export const settlementReplayMs = 5000

function levels(input, direction) {
  if (!Array.isArray(input) || !input.length || input.length > 20) return
  let last
  for (const row of input) {
    if (!Array.isArray(row) || !isPositiveDecimal(row[0]) || !isPositiveDecimal(row[1])) return
    const price = Number(row[0])
    if (!Number.isFinite(price) || !Number.isFinite(Number(row[1])) || (last && (price - last) * direction <= 0)) return
    last = price
  }
  return input
}

export function parseFundingBook(raw, symbol, receivedAt) {
  if (typeof raw !== 'string' || raw.length > 64_000) return
  let data
  try { data = JSON.parse(raw) } catch { return }
  if (data?.e !== 'depthUpdate' || data.s !== symbol || !Number.isSafeInteger(data.T) || !Number.isSafeInteger(data.E)
    || data.T <= 0 || data.T > data.E || Math.abs(receivedAt - data.T) > 1500) return
  const bids = levels(data.b, -1), asks = levels(data.a, 1)
  if (bids && asks && Number(bids[0][0]) < Number(asks[0][0])) {
    return { bids, asks, time: data.T, eventAt: data.E, receivedAt }
  }
}

// Use the top price for the initial lot calculation, then consume actual
// quantities from the opposing side. Never extrapolate beyond visible depth.
export function fundingBookFill(book, run, rules) {
  const opening = run.state === 'waiting'
  const buy = (run.side === 'LONG') === opening
  const rows = buy ? book.asks : book.bids
  let quantity
  if (opening) {
    const price = units(rows[0][0])
    const size = sizeMarketOrder(units(run.notional) * scale / price, rules)
    if (size * price < rules.minNotional * scale) throw Error('金额低于币安合约的最低名义价值')
    quantity = decimal(size)
  } else quantity = run.entry.quantity
  let remaining = new Decimal(quantity)
  let value = new Decimal(0)
  for (const [i, [price, available]] of rows.entries()) {
    const take = Decimal.min(remaining, available)
    value = value.plus(take.mul(price))
    remaining = remaining.minus(take)
    if (remaining.isZero()) {
      return { time: book.time, eventAt: book.eventAt, receivedAt: book.receivedAt,
        delayMs: book.time - (opening ? run.openAt : run.closeAt), quantity,
        value: value.toString(), price: value.div(quantity).toSignificantDigits(13).toFixed(),
        levels: i + 1, best: rows[0][0] }
    }
  }
  throw Error('前 20 档深度不足，无法估算全部仓位的成交价')
}

// A partial-depth message is a complete top-20 snapshot. Multiple timing
// variants for a symbol share a socket but simulate independent executions.
export function openFundingBook(openSocket, symbol, now, onBook) {
  let stopped = false, socket, retryTimer, timeout, lastTime = 0
  function disconnect() {
    clearTimeout(timeout)
    const ws = socket
    socket = undefined
    if (ws) {
      ws.onmessage = ws.onerror = ws.onclose = null
      if (ws.readyState < 2) ws.close()
    }
  }
  function retry() {
    disconnect()
    if (!stopped) {
      retryTimer = setTimeout(connect, 1000)
      retryTimer.unref()
    }
  }
  function watchdog() {
    clearTimeout(timeout)
    timeout = setTimeout(retry, 6000)
    timeout.unref()
  }
  async function connect() {
    const stream = encodeURIComponent(symbol.toLowerCase()) + '@depth20@100ms'
    try {
      const ws = await openSocket('wss://fstream.binance.com/public/ws/' + stream)
      if (stopped) { ws.close(); return }
      socket = ws
      ws.onerror = ws.onclose = retry
      ws.onmessage = event => {
        const book = parseFundingBook(event.data, symbol, now())
        if (!book || book.time <= lastTime) return
        lastTime = book.time
        watchdog()
        onBook(book)
      }
      if (ws.readyState >= 2) retry()
      else watchdog()
    } catch { retry() }
  }
  void connect()
  return () => {
    stopped = true
    clearTimeout(retryTimer)
    disconnect()
  }
}
