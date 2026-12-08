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
