import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { createBinanceWsApi } from './binance-ws-api.js'
import { binanceRequest } from '../worker/trading.js'

function fixtureSocket(respond) {
  return {
    readyState: 1,
    send(frame) {
      const request = JSON.parse(frame)
      const data = respond(request)
      queueMicrotask(() => this.onmessage?.({ data }))
    },
    close() { this.readyState = 3; this.onclose?.() },
  }
}

const futuresBase = 'https://fapi.binance.com'
const spotBase = 'https://api.binance.com'
const user = { apiKey: 'fixture-key', apiSecret: 'fixture-secret' }

const closeOrder = { symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', positionSide: 'BOTH',
  quantity: '0.010', reduceOnly: 'true', newClientOrderId: 'fixture-close', newOrderRespType: 'RESULT' }
function orderFixture(t, respond) {
  const orders = []
  const socket = fixtureSocket(request => {
    if (request.method === 'ticker.book') return JSON.stringify({ id: request.id, status: 200, result: { symbol: request.params.symbol } })
    orders.push(request)
    return respond(request)
  })
  const api = createBinanceWsApi(() => socket, 'futures')
  t.after(() => api.close())
  return { api, orders, socket }
}

test('only a fresh unbuffered WS can submit a signed order, preserving decimal strings and large IDs', async t => {
  const now = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now })
  const { api, orders, socket } = orderFixture(t, ({ id }) =>
    '{"id":"' + id + '","status":200,"result":{"symbol":"BTCUSDT","orderId":90071992547409931,"clientOrderId":"fixture-close"}}')
  let recorded = 0
  const place = () => api.placeIfReady(closeOrder, user, () => { recorded++ })
  assert.equal(await place(), undefined)
  await api.warm('BTCUSDT')
  socket.bufferedAmount = 1
  assert.equal(await place(), undefined)
  socket.bufferedAmount = 0
  assert.equal((await place()).orderId, '90071992547409931')
  assert.equal(orders[0].method, 'order.place')
  const { signature, ...fields } = orders[0].params
  assert.deepEqual(fields, { ...closeOrder, timestamp: now, apiKey: user.apiKey, recvWindow: 5000 })
  const payload = Object.keys(fields).sort().map(key => key + '=' + fields[key]).join('&')
  assert.equal(signature, createHmac('sha256', user.apiSecret).update(payload).digest('hex'))
  t.mock.timers.setTime(now + 31000)
  assert.equal(await place(), undefined)
  assert.equal(recorded, 1)
  assert.equal(orders.length, 1)
})

test('a guard failure or disconnection during signing leaves no WS order on the wire', async t => {
  const { api, orders, socket } = orderFixture(t, () => undefined)
  await api.warm('BTCUSDT')
  await assert.rejects(api.placeIfReady(closeOrder, user, () => { throw Error('changed') }), /changed/)
  const request = api.placeIfReady(closeOrder, user, () => assert.fail('not ready'))
  socket.close()
  assert.equal(await request, undefined)
  assert.equal(orders.length, 0)
})

test('a stalled warmup reconnects within preflight, coalesces probes and reports fresh readiness', async t => {
  const now = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const attempted = Promise.withResolvers()
  const sockets = [], frames = []
  const api = createBinanceWsApi(() => {
    const socket = fixtureSocket(({ method, id, params }) => {
      frames.push(method)
      if (sockets.length === 1) { attempted.resolve(); return }
      if (method === 'ticker.book') return JSON.stringify({ id, status: 200, result: { symbol: params.symbol } })
      return JSON.stringify({ id, status: 200, result: { symbol: params.symbol, orderId: '42', clientOrderId: params.newClientOrderId } })
    })
    sockets.push(socket)
    return socket
  }, 'futures', () => Date.now() + 75)
  t.after(() => api.close())
  assert.equal(api.orderStatus().state, 'idle')
  const first = api.warm(closeOrder.symbol)
  assert.equal(api.warm(closeOrder.symbol), first)
  await attempted.promise
  assert.equal(api.orderStatus().state, 'warming')
  const cold = {}
  assert.equal(await api.placeIfReady(closeOrder, user, () => assert.fail(), cold), undefined)
  assert.equal(cold.fallback, 'checking')
  t.mock.timers.tick(2000)
  await first
  assert.equal(sockets[0].readyState, 3)
  assert.equal(api.orderStatus().state, 'unavailable')
  t.mock.timers.tick(1500)
  await api.warm(closeOrder.symbol)
  assert.deepEqual(api.orderStatus(), { state: 'ready', checkedAt: now + 3575, rttMs: 0 })
  const trace = {}
  await api.placeIfReady(closeOrder, user, () => {}, trace)
  assert.equal(trace.warm.readyAt, now + 3575)
  assert.equal(trace.dispatchedAt, now + 3575)
  assert.equal(trace.responseAt, now + 3575)
  assert.equal(sockets.length, 2)
  assert.deepEqual(frames, ['ticker.book','ticker.book','order.place'])
  t.mock.timers.tick(15000)
  assert.equal(api.orderStatus().state, 'idle')
  assert.equal(await api.placeIfReady(closeOrder, user, () => assert.fail()), undefined)
})

test('ambiguous WS failures, malformed responses and duplicate IDs must be queried, never resubmitted', async t => {
  for (const response of [
    { status: 408, error: { code: -1010 } }, { status: 503, error: { code: -1008 } },
    { status: 400, error: { code: -1007 } }, { status: 400, error: { code: -4116 } },
    { status: 400, error: { code: -2010, msg: 'Duplicate order sent.' } },
    { status: 200, result: null }, { status: 200, result: { ...closeOrder, orderId: 42, clientOrderId: 'another' } },
  ]) {
    const { api, orders } = orderFixture(t, ({ id }) => JSON.stringify({ ...response, id }))
    await api.warm('BTCUSDT')
    let recorded = false
    await assert.rejects(api.placeIfReady(closeOrder, user, () => { recorded = true }), { code: 'ORDER_UNKNOWN' })
    assert.ok(recorded)
    assert.equal(orders.length, 1)
  }
})

test('a missing WS receipt times out with an unknown state and a late receipt cannot match another order', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = Promise.withResolvers()
  const { api, orders, socket } = orderFixture(t, () => sent.resolve())
  await api.warm('BTCUSDT')
  const pending = assert.rejects(api.placeIfReady(closeOrder, user, () => {}), { code: 'ORDER_UNKNOWN' })
  await sent.promise
  t.mock.timers.tick(1500)
  await pending
  assert.equal(socket.readyState, 3)
  assert.equal(socket.onmessage, null)
  assert.equal(orders.length, 1)
})

test('a WS order rate limit prevents a second submission and preserves retry timing', async t => {
  const { api, orders } = orderFixture(t, ({ id }) => JSON.stringify({
    id, status: 429, error: { code: -1003, data: { retryAfter: Date.now() + 95000 } },
  }))
  await api.warm('BTCUSDT')
  let recorded = 0
  for (let i = 0; i < 2; ++i) {
    await assert.rejects(api.placeIfReady(closeOrder, user, () => { recorded++ }),
      error => error.status === 429 && error.code === '-1003' && Number(error.headers['Retry-After']) >= 90)
  }
  assert.equal(recorded, 1)
  assert.equal(orders.length, 1)
})

test('signed futures reads and stream setup share a connection and recover after it closes', async t => {
  const now = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now })
  const connections = [], requests = []
  const api = createBinanceWsApi(url => {
    assert.equal(url, 'wss://ws-fapi.binance.com/ws-fapi/v1')
    const socket = fixtureSocket(request => {
      requests.push(request)
      const { id, method } = request
      const result = method === 'userDataStream.start' ? '{"listenKey":"fixture-listen-key"}'
        : method === 'order.status' ? '{"symbol":"BTCUSDT","orderId":90071992547409931}' : '[]'
      return '{"id":"' + id + '","status":200,"result":' + result + '}'
    })
    connections.push(socket)
    return socket
  }, 'futures')
  t.after(() => api.close())
  const fallback = []
  const env = { readBinanceWs: (_, ...args) => api.read(...args),
    fetchBinance(url) { fallback.push(url.pathname); return Response.json([]) } }
  const position = () => binanceRequest(env, futuresBase, '/fapi/v3/positionRisk',
    { credentials: user, params: { symbol: 'BTCUSDT' } })
  const order = () => binanceRequest(env, futuresBase, '/fapi/v1/order',
    { credentials: user, params: { symbol: 'BTCUSDT', orderId: '317' } })
  const [key, positions, receipt] = await Promise.all([api.request('userDataStream.start', { apiKey: user.apiKey }), position(), order()])
  assert.deepEqual(key, { listenKey: 'fixture-listen-key' })
  assert.deepEqual(positions, [])
  assert.equal(receipt.orderId, '90071992547409931')
  assert.equal(connections.length, 1)
  assert.deepEqual(requests.find(r => r.method === 'userDataStream.start').params, { apiKey: user.apiKey })
  const { signature, ...params } = requests.find(r => r.method === 'v2/account.position').params
  assert.deepEqual(params, { symbol: 'BTCUSDT', apiKey: user.apiKey, timestamp: now, recvWindow: 5000 })
  assert.equal(signature, createHmac('sha256', user.apiSecret)
    .update('apiKey=fixture-key&recvWindow=5000&symbol=BTCUSDT&timestamp=' + now).digest('hex'))
  assert.equal(requests.find(r => r.method === 'order.status').params.orderId, 317)
  assert.deepEqual(fallback, [])

  connections[0].close()
  assert.deepEqual(await position(), [])
  assert.deepEqual(fallback, ['/fapi/v3/positionRisk'])
  t.mock.timers.setTime(now + 6000)
  assert.deepEqual(await position(), [])
  assert.equal(connections.length, 2)
  assert.equal(fallback.length, 1)
})

test('spot WS preserves account and trade IDs and honors throttling without another REST request', async t => {
  const requests = []
  const api = createBinanceWsApi(url => {
    assert.equal(url, 'wss://ws-api.binance.com/ws-api/v3')
    return fixtureSocket(request => {
      requests.push(request)
      const id = JSON.stringify(request.id)
      if (request.method === 'account.status') return '{"id":' + id + ',"status":200,"result":{"uid":90071992547409931,"balances":[]}}'
      if (request.method === 'myTrades') return '{"id":' + id + ',"status":200,"result":[{"id":90071992547409939}]}'
      return JSON.stringify({ id: request.id, status: 429, error: { code: -1003, data: { retryAfter: Date.now() + 95_000 } } })
    })
  }, 'spot')
  t.after(() => api.close())
  let fallback = 0
  const env = { readBinanceWs: (_, ...args) => api.read(...args), fetchBinance() { fallback++; return Response.json([]) } }
  const read = (path, params) => binanceRequest(env, spotBase, path, { credentials: user, params })
  assert.equal((await read('/api/v3/account', { omitZeroBalances: 'true' })).uid, '90071992547409931')
  assert.equal(requests[0].params.omitZeroBalances, true)
  assert.deepEqual(await read('/api/v3/myTrades', { symbol: 'BTCUSDT', limit: 1000 }), [{ id: '90071992547409939' }])
  assert.equal(requests[1].params.limit, 1000)
  assert.deepEqual(await read('/api/v3/myTrades', { symbol: 'BTCUSDT', fromId: '90071992547409940' }), [])
  assert.equal(fallback, 1)
  const limited = error => error.status === 429 && Number(error.headers['Retry-After']) >= 90
  await assert.rejects(read('/api/v3/order', { symbol: 'BTCUSDT', orderId: '1' }), limited)
  await assert.rejects(read('/api/v3/account', {}), limited)
  assert.equal(requests.length, 3)
  assert.equal(fallback, 1)
})
