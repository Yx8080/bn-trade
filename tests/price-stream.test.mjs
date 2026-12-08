import assert from 'node:assert/strict'
import test from 'node:test'
import { createTradePriceStream } from '../src/price-stream.ts'

const started = 1_800_000_000_000

test('one trade socket tracks editable symbols, publishes the newest fills each second, and resubscribes after a drop', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started })
  const sockets = []
  class ExchangeSocket {
    readyState = 0
    requests = []
    constructor(url) { this.url = url; sockets.push(this) }
    open() { this.readyState = 1; this.onopen?.() }
    send(data) { this.requests.push(JSON.parse(data)) }
    close() { this.readyState = 3; this.onclose?.() }
    message(data) { this.onmessage?.({ data: JSON.stringify(data) }) }
    fill(s, p, a, T, st = 1) { this.message({ data: { e: 'aggTrade', s, p, a, T, st } }) }
    ack() { this.message({ result: null, id: this.requests.at(-1).id }) }
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = ExchangeSocket
  t.after(() => { globalThis.WebSocket = original })
  const updates = []
  const states = []
  const feed = createTradePriceStream(trades => updates.push(trades), state => states.push(state))
  t.after(() => feed.close())
  feed.update(['BTCUSDT', 'ETHUSDT'])
  const socket = sockets[0]
  assert.equal(socket.url, 'wss://fstream.binance.com/market/stream')
  socket.open()
  socket.ack()
  assert.deepEqual(states, ['connecting', 'live'])
  assert.deepEqual(socket.requests[0], {
    method: 'SUBSCRIBE', id: 1, params: ['btcusdt@aggTrade', 'ethusdt@aggTrade'],
  })
  socket.fill('BTCUSDT', '100', 3, started)
  socket.fill('BTCUSDT', '101', 4, started)
  socket.fill('BTCUSDT', '99', 3, started)
  socket.fill('BTCUSDT', '99', 4, started - 1)
  socket.fill('BTCUSDT', '999', 5, started, 2)
  socket.fill('ETHUSDT', '0.0000012', 1, started)
  socket.message({ data: { e: 'markPriceUpdate', s: 'ETHUSDT', p: '1', T: started } })
  t.mock.timers.tick(999)
  assert.deepEqual(updates, [])
  t.mock.timers.tick(1)
  assert.deepEqual(updates, [[
    { symbol: 'BTCUSDT', price: '101', time: started }, { symbol: 'ETHUSDT', price: '0.0000012', time: started },
  ]])

  socket.fill('ETHUSDT', '0.0000013', 2, started + 1000)
  feed.update(['BTCUSDT', 'SOLUSDT'])
  assert.equal(sockets.length, 1)
  assert.deepEqual(socket.requests.slice(1).map(({ method, params }) => [method, params]), [
    ['UNSUBSCRIBE', ['ethusdt@aggTrade']], ['SUBSCRIBE', ['solusdt@aggTrade']],
  ])
  socket.fill('ETHUSDT', '1', 9, started + 1000)
  socket.fill('SOLUSDT', '50', 4, started + 1000)
  t.mock.timers.tick(1000)
  assert.deepEqual(updates.at(-1), [{ symbol: 'SOLUSDT', price: '50', time: started + 1000 }])

  socket.close()
  assert.equal(states.at(-1), 'reconnecting')
  t.mock.timers.tick(1000)
  sockets[1].open()
  sockets[1].ack()
  assert.deepEqual(sockets[1].requests[0].params, ['btcusdt@aggTrade', 'solusdt@aggTrade'])
  assert.equal(states.at(-1), 'live')
  feed.close()
  assert.equal(sockets[1].readyState, 3)
})
