import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createApiMiddleware } from './api.js'

async function startLocal(env, databaseFile = ':memory:') {
  const api = createApiMiddleware({ env: { ...env, NO_PROXY: '*' }, databaseFile,
    openWebSocket() { throw new Error('Exchange WebSocket unavailable in REST fixture') } })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    async close() {
      await new Promise(resolve => server.close(resolve))
      await api.close()
    },
  }
}

test('a self-bound futures client can read its position mode and leverage until disconnected', async t => {
  const localFetch = globalThis.fetch.bind(globalThis)
  const payload = { environment: 'live', apiKey: 'http-fixture-key', apiSecret: 'http-fixture-secret' }
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(init.method, 'GET')
    assert.equal(init.headers.get('X-MBX-APIKEY'), payload.apiKey)
    assert.ok(url.searchParams.has('signature'))
    if (url.pathname === '/fapi/v3/account') return Response.json({ assets: [] })
    if (url.pathname === '/api/v3/account') {
      assert.equal(url.hostname, 'api.binance.com')
      return Response.json({ balances: [], uid: 741 })
    }
    if (url.pathname === '/fapi/v1/positionSide/dual') return Response.json({ dualSidePosition: true })
    const symbol = url.searchParams.get('symbol')
    assert.equal(symbol, 'BTCUSDT')
    if (url.pathname === '/fapi/v1/leverageBracket') return Response.json({ symbol, brackets: [
      { notionalFloor: 0, notionalCap: 1000, initialLeverage: 150 }, { notionalFloor: 1000, notionalCap: 5000, initialLeverage: 50 }] })
    if (url.pathname === '/fapi/v1/symbolConfig') return Response.json([{ symbol, leverage: 10 }])
    assert.equal(url.pathname, '/fapi/v3/positionRisk')
    return Response.json([{ symbol, notional: '-1200' }])
  })
  const api = createApiMiddleware({ env: { NO_PROXY: '*' }, databaseFile: ':memory:',
    openWebSocket() { throw new Error('Exchange WebSocket unavailable in REST fixture') } })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + server.address().port + '/api/'
    const response = await localFetch(base + 'accounts/bind', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    assert.equal(response.status, 200)
    const { token, markets } = await response.json()
    assert.deepEqual(markets, ['spot', 'futures'])
    const headers = { Authorization: 'Bearer ' + token }
    const modePath = base + 'futures/position-mode'
    const mode = await localFetch(modePath, { headers })
    assert.deepEqual(await mode.json(), { environment: 'live', mode: 'hedge' })
    assert.equal((await localFetch(modePath, { headers: { ...headers, 'X-Trading-Environment': 'testnet' } })).status, 400)
    const path = base + 'futures/leverage?symbol=BTCUSDT'
    const info = await (await localFetch(path, { headers })).json()
    assert.deepEqual([info.symbol, info.symbolMaxLeverage, info.maxLeverage, info.leverage], ['BTCUSDT', 150, 50, 10])
    assert.equal((await localFetch(base + 'accounts/session', { method: 'DELETE', headers })).status, 204)
    assert.equal((await localFetch(path, { headers })).status, 401)
    assert.equal((await localFetch(modePath, { headers })).status, 401)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await api.close()
  }
})

test('the Node API preserves a submitted order ID across restarts and rotation of a configured key', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-node-'))
  const databaseFile = join(directory, 'orders.sqlite')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const localFetch = globalThis.fetch.bind(globalThis)
  const boundKeys = []
  let orderCount = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.pathname === '/api/v3/account') {
      assert.equal(url.hostname, 'api.binance.com')
      assert.ok(url.searchParams.has('signature'))
      boundKeys.push(options.headers.get('X-MBX-APIKEY'))
      return Response.json({ balances: [], uid: 97531 })
    }
    assert.equal(url.href, 'https://api.binance.com/api/v3/order')
    assert.equal(options.method, 'POST')
    orderCount++
    return Response.json({
      symbol: 'BTCUSDT', clientOrderId: 'restart-test', orderId: 1, status: 'FILLED', side: 'BUY', type: 'MARKET',
      executedQty: '0.001', cummulativeQuoteQty: '50',
    })
  })
  // Open a fresh HTTP listener and SQLite connection for each attempt.
  for (const expected of [201, 409]) {
    const env = { BINANCE_FUTURES_ENV: 'live', NO_PROXY: '*', BINANCE_FUTURES_USERS: JSON.stringify([{
      id: 'local', name: 'Local', token: 'local-test-token', spotApiKey: 'test-key-' + expected, spotApiSecret: 'test-secret-' + expected,
    }]) }
    const api = createApiMiddleware({ env, databaseFile,
      openWebSocket() { throw new Error('Exchange WebSocket unavailable in REST fixture') } })
    const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const response = await localFetch('http://127.0.0.1:' + server.address().port + '/api/spot/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-test-token' },
        body: JSON.stringify({ symbol: 'BTCUSDT', clientOrderId: 'restart-test', environment: 'live', quoteOrderQty: '50' }),
      })
      assert.equal(response.status, expected)
      await response.arrayBuffer()
    } finally {
      await new Promise(resolve => server.close(resolve))
      await api.close()
    }
  }
  assert.deepEqual(boundKeys, ['test-key-201', 'test-key-409'])
  assert.equal(orderCount, 1)
})

test('the env account starts and resumes a saved strategy and settlement independently of browser sessions', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_800_000_000_000 })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-local-account-'))
  const file = join(directory, 'orders.sqlite')
  const localFetch = globalThis.fetch.bind(globalThis)
  const probes = []
  const firstProbes = Promise.withResolvers()
  const apiSecret = 'fixture-only-secret'
  let apiKey = 'fixture-first-key'
  let settlements = 0
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url.hostname === 'www.binance.com') return Response.json({ code: '000000', data: { list: [], total: 0 } })
    assert.equal(init.headers.get('X-MBX-APIKEY'), apiKey)
    if (init.method === 'GET') assert.ok(url.searchParams.has('signature'))
    switch (url.pathname) {
      case '/fapi/v3/account':
      case '/api/v3/account':
        probes.push([apiKey, url.pathname])
        if (probes.length === 2) firstProbes.resolve()
        return Response.json(url.pathname.startsWith('/fapi') ? { assets: [] } : { balances: [], uid: 741 })
      case '/fapi/v1/positionSide/dual': return Response.json({ dualSidePosition: true })
      case '/fapi/v3/positionRisk': return Response.json([])
      case '/api/v3/order':
        assert.equal(init.method, 'POST')
        return Response.json({ clientOrderId: 'local-saved', orderId: '82', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET',
          status: 'FILLED', executedQty: '2', cummulativeQuoteQty: '30' })
      case '/api/v3/myTrades':
        settlements++
        return Response.json([{ id: '17', orderId: '82', symbol: 'BTCUSDT', price: '15', qty: '2', quoteQty: '30',
          time: Date.now(), isBuyer: true, commission: '0.03', commissionAsset: 'USDT' }])
      default: throw Error('Unexpected mock exchange route: ' + url.pathname)
    }
  })
  let server
  let database
  t.after(async () => {
    database?.close()
    await server?.close()
    await rm(directory, { recursive: true, force: true })
  })

  function start() { return startLocal({ BINANCE_API_KEY: apiKey, BINANCE_API_SECRET: apiSecret }, file) }
  function call(path, options) { return localFetch(server.origin + '/api/' + path, options) }
  function openSession() { return call('accounts/session', { headers: { 'Sec-Fetch-Site': 'same-origin' } }) }

  server = await start()
  await firstProbes.promise
  const first = await openSession()
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('Cache-Control'), 'no-store')
  const { session } = await first.json()
  assert.equal(session.id, 'uid:741')
  assert.deepEqual(session.markets, ['spot', 'futures'])
  assert.ok(!JSON.stringify(session).includes(apiKey) && !JSON.stringify(session).includes(apiSecret))
  assert.equal((await (await openSession()).json()).session.token, session.token)
  assert.equal(probes.length, 2)

  const headers = { Origin: server.origin, Authorization: 'Bearer ' + session.token }
  for (const originHeaders of [{}, { Origin: 'http://127.0.0.1:18', 'Sec-Fetch-Site': 'same-site' },
    { Origin: server.origin, 'X-Forwarded-For': '203.0.113.5' }]) {
    const rejected = await call('accounts/session', { headers: originHeaders })
    assert.equal(rejected.status, 403)
    assert.equal((await rejected.json()).code, 'LOCAL_ACCOUNT_ONLY')
  }
  assert.equal((await call('futures/session', { headers: { ...headers, Origin: 'https://example.com' } })).status, 403)
  assert.equal((await call('accounts/bind', { method: 'POST' })).status, 410)
  assert.equal((await call('accounts/session', { method: 'DELETE', headers })).status, 405)
  const mode = await call('futures/position-mode', { headers })
  assert.deepEqual(await mode.json(), { environment: 'live', mode: 'hedge' })

  function submit(path, body) {
    return call(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, environment: 'live' }) })
  }
  const config = { portfolioIds: ['20'], leverage: 1, sizingMode: 'margin', amount: 10,
    repeat: 'first', maxEntries: 1, maxPositions: 1, stopLoss: 5 }
  assert.equal((await submit('futures/copy', { action: 'start', config })).status, 200)
  assert.equal((await submit('spot/orders', { symbol: 'BTCUSDT', clientOrderId: 'local-saved', quoteOrderQty: '30' })).status, 201)
  await server.close()
  server = undefined

  apiKey = 'fixture-rotated-key'
  server = await start()
  database = new DatabaseSync(file, { readOnly: true })
  const strategy = database.prepare("SELECT json_extract(state, '$.lastCheck') AS lastCheck FROM copy_strategies WHERE user_id=?")
  for (let attempt = 0; attempt < 100 && (!settlements || !strategy.get(session.id)?.lastCheck); attempt++) {
    t.mock.timers.tick(5_000)
    await wait(10)
  }
  assert.ok(settlements > 0)
  assert.ok(strategy.get(session.id)?.lastCheck)
  assert.equal(probes.filter(([key]) => key === apiKey).length, 2)

  const resumed = (await (await openSession()).json()).session
  assert.equal(resumed.id, session.id)
  assert.notEqual(resumed.token, session.token)
  const ledger = await call('platform/pnl', { headers: { 'Sec-Fetch-Site': 'same-origin', Authorization: 'Bearer ' + resumed.token } })
  assert.equal(ledger.status, 200)
  const report = await ledger.json()
  assert.equal(report.pendingCount, 0)
  assert.equal(report.rows[0].clientOrderId, 'local-saved')

  t.mock.timers.setTime(resumed.expiresAt - 1)
  const renewed = (await (await openSession()).json()).session
  assert.notEqual(renewed.token, resumed.token)
  assert.ok(renewed.expiresAt > resumed.expiresAt)
  assert.equal(probes.length, 4)
})

test('blank env keys allow public data and incomplete credentials fail without probing Binance', async t => {
  const localFetch = globalThis.fetch.bind(globalThis)
  const exchange = t.mock.method(globalThis, 'fetch', url => {
    assert.equal(url.pathname, '/api/v3/ticker/price')
    return Response.json({ symbol: 'BTCUSDT', price: '100' })
  })
  for (const [apiKey, status] of [['', 200], ['fixture-without-secret', 503]]) {
    const server = await startLocal({ BINANCE_API_KEY: apiKey, BINANCE_API_SECRET: '' })
    try {
      const response = await localFetch(server.origin + '/api/accounts/session', { headers: { Origin: server.origin } })
      assert.equal(response.status, status)
      const data = await response.json()
      if (status === 200) assert.deepEqual(data, { session: null })
      else assert.equal(data.code, 'LOCAL_ACCOUNT_CONFIG_INVALID')
      const quote = await localFetch(server.origin + '/api/spot/quote?symbol=BTCUSDT')
      assert.equal(quote.status, 200)
      assert.equal((await quote.json()).lastPrice, '100')
    } finally {
      await server.close()
    }
  }
  assert.equal(exchange.mock.callCount(), 2)
})
