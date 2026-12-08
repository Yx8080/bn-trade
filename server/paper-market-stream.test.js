import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createPaperMarketStream } from './paper-market-stream.js'

test('paper quotes combine fresh book and mark ticks and only accept contiguous closed WS candles', async t => {
  const middle = 1_800_000_000_000
  let now = middle + 60_001
  const sockets = new Map()
  const feed = createPaperMarketStream(address => {
    const socket = {
      readyState: 1,
      requests: [],
      send(frame) { this.requests.push(JSON.parse(frame)) },
      tick(stream, data) { this.onmessage?.({ data: JSON.stringify({ stream, data }) }) },
      close() { this.readyState = 3 },
    }
    sockets.set(new URL(address).pathname, socket)
    return socket
  }, () => now)
  t.after(() => feed.close())
  const config = { symbol: 'BTCUSDT', interval: '1m' }
  feed.update([config, config])
  await setImmediate()
  const book = sockets.get('/public/stream'), market = sockets.get('/market/stream')
  assert.deepEqual(book.requests[0], { method: 'SUBSCRIBE', params: ['btcusdt@bookTicker'], id: 1 })
  assert.deepEqual(market.requests[0], { method: 'SUBSCRIBE', params: ['btcusdt@markPrice@1s', 'btcusdt@kline_1m'], id: 1 })
  const symbol = config.symbol
  book.tick('btcusdt@bookTicker', { e: 'bookTicker', s: symbol, T: now, b: '99', a: '101' })
  assert.equal(feed.quote(symbol), undefined)
  market.tick('btcusdt@markPrice@1s', { e: 'markPriceUpdate', s: symbol, E: now, p: '100' })
  book.tick('btcusdt@bookTicker', { e: 'bookTicker', s: symbol, T: now - 1000, b: '98', a: '100' })
  assert.deepEqual(feed.quote(symbol), { bid: 99, ask: 101, mark: 100, bookTime: now, markTime: now, observedAt: now })
  const kline = (openTime, x = true) => ({
    e: 'kline', s: symbol, k: { i: '1m', t: openTime, T: openTime + 59_999, x, o: '95', l: '94', h: '101', c: '100', v: '3' },
  })
  market.tick('btcusdt@kline_1m', kline(middle, false))
  assert.equal(feed.candles(config, middle, middle), undefined)
  market.tick('btcusdt@kline_1m', kline(middle))
  assert.deepEqual(feed.candles(config, middle, middle), [{
    openTime: middle, closeTime: middle + 59_999, open: 95, low: 94, high: 101, close: 100, volume: 3,
  }])
  assert.equal(feed.candles(config, middle - 60_000, middle), undefined)
  now += 15_001
  assert.equal(feed.quote(symbol), undefined)
  feed.update([])
  assert.equal(book.readyState, 3)
  assert.equal(market.readyState, 3)
  assert.equal(feed.candles(config, middle, middle), undefined)
})
