import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { ApiError, apiErrorResponse } from '../worker/trading.js'
import { createApiMiddleware } from './api.js'
import { paperDefaults, paperIntervals } from './paper-futures-engine.js'
import { createPaperFutures } from './paper-futures.js'
import { createPaperFuturesStore } from './paper-futures-store.js'

const workspace = '1'.repeat(32)
const anotherWorkspace = '2'.repeat(32)
const localPath = 'http://localhost/api/paper-futures'
const step = paperIntervals['1m']
const startOfMinute = 1_800_000_000_000
const near = (expected, actual) => assert.ok(Math.abs(expected - actual) < 1e-8, expected + ' vs ' + actual)

function mockMarket(clock) {
  const closed = new Map()
  const missing = new Set()
  const requests = []
  const book = { bid: 99.9, ask: 100.1, mark: 100, stale: false }
  function fetch(url, init) {
    assert.equal(url.origin, 'https://fapi.binance.com')
    assert.equal(init.method, 'GET')
    assert.equal(new Headers(init.headers).has('X-MBX-APIKEY'), false)
    assert.equal(new Headers(init.headers).has('authorization'), false)
    assert.equal(url.searchParams.has('signature'), false)
    requests.push(url)
    const symbol = url.searchParams.get('symbol')
    if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({ symbols: [
      { symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', marginAsset: 'USDT' },
    ] })
    assert.equal(symbol, 'BTCUSDT')
    const time = clock() - (book.stale ? 60_000 : 0)
    if (url.pathname === '/fapi/v1/ticker/bookTicker') {
      return Response.json({ symbol, bidPrice: String(book.bid), askPrice: String(book.ask), time })
    }
    if (url.pathname === '/fapi/v1/premiumIndex') return Response.json({ symbol, markPrice: String(book.mark), time })
    assert.equal(url.pathname, '/fapi/v1/klines')
    const interval = paperIntervals[url.searchParams.get('interval')]
    const limit = Number(url.searchParams.get('limit'))
    const end = Math.floor(Number(url.searchParams.get('endTime')) / interval) * interval
    const first = Number(url.searchParams.get('startTime') ?? end - (limit - 1) * interval)
    const bars = []
    for (let time = first; time <= end && bars.length < limit; time += interval) {
      if (missing.has(time)) continue
      const close = closed.get(time) ?? 100
      bars.push([time, '100', String(Math.max(close + 1, 101)), String(Math.min(close - 1, 99)),
        String(close), '15', time + interval - 1])
    }
    return Response.json(bars)
  }
  return { fetch, requests, closed, missing, book }
}

function options(key, body) {
  const headers = { 'X-Paper-Workspace': key }
  if (!body) return { headers }
  return { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

function directClient(service) {
  return async (suffix = '', body) => {
    try { return await service.handle(new Request(localPath + suffix, options(workspace, body))) }
    catch (error) {
      if (error instanceof ApiError) return apiErrorResponse(error)
      throw error
    }
  }
}

async function readWhen(client, check) {
  for (let attempt = 0; attempt < 125; attempt += 1) {
    const state = await (await client()).json()
    if (check(state)) return state
    await delay(20)
  }
  assert.fail('Timed out waiting for the simulated session')
}

test('the normal Node API starts without an account, archives public historical candles, and scopes the download to the virtual user', async t => {
  const localFetch = globalThis.fetch.bind(globalThis)
  const market = mockMarket(Date.now)
  t.mock.method(globalThis, 'fetch', market.fetch)
  const directory = await mkdtemp(join(tmpdir(), 'bn-paper-api-'))
  const api = createApiMiddleware({ env: { NO_PROXY: '*' }, databaseFile: join(directory, 'orders.sqlite'),
    openWebSocket() { throw new Error('WebSocket disconnected in this REST fixture') } })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/api/paper-futures'
  try {
    assert.equal((await localFetch(url)).status, 400)
    const setting = await (await localFetch(url, options(workspace))).json()
    assert.equal(setting.run, null)
    assert.ok(setting.defaults.initialBalance)
    assert.equal(market.requests.length, 0)
    const response = await localFetch(url, options(workspace, { action: 'start', config: setting.defaults }))
    assert.equal(response.status, 201)
    const initial = await response.json()
    const { id, data, position } = initial.run
    assert.equal(position, null)
    assert.equal(data.count, 200)
    assert.equal(initial.run.equity, setting.defaults.initialBalance)
    assert.equal((await localFetch(url + '?run=' + id, options(anotherWorkspace))).status, 404)
    assert.equal((await localFetch(url + '/candles?run=' + id, options(anotherWorkspace))).status, 404)
    const localHeaders = { ...options(anotherWorkspace).headers, 'Sec-Fetch-Site': 'same-origin' }
    const localHistory = await (await localFetch(url + '?run=' + id, { headers: localHeaders })).json()
    assert.deepEqual(localHistory.runs.map(run => run.id), [id])
    assert.equal(localHistory.run.id, id)
    assert.equal(localHistory.active, null)
    const proxiedHeaders = { ...localHeaders, 'X-Forwarded-For': '192.0.2.5' }
    assert.equal((await localFetch(url + '?run=' + id, { headers: proxiedHeaders })).status, 404)
    const remote = { ...localHeaders, Origin: 'https://example.test', 'Sec-Fetch-Site': 'cross-site' }
    assert.equal((await localFetch(url + '?run=' + id, { headers: remote })).status, 404)
    const stop = options(anotherWorkspace, { action: 'stop', runId: id })
    assert.equal((await localFetch(url, stop)).status, 404)
    assert.equal((await localFetch(url, { ...stop, headers: { ...stop.headers, ...localHeaders } })).status, 404)
    assert.equal((await localFetch(url, { ...stop, headers: { ...stop.headers, ...remote } })).status, 404)
    const download = await localFetch(url + '/candles?run=' + id, options(workspace))
    assert.match(download.headers.get('content-type'), /text\/csv/)
    const csv = (await download.text()).trim().split('\r\n')
    assert.ok(csv.length >= 201)
    assert.equal(csv[0], 'open_time_ms,close_time_ms,open,high,low,close,volume')
    assert.deepEqual(csv[1].split(',').map(Number), [data.first, data.first + step - 1, 100, 101, 99, 100, 15])
    const localDownload = await localFetch(url + '/candles?run=' + id, { headers: localHeaders })
    assert.equal(localDownload.status, 200)
    assert.deepEqual((await localDownload.text()).split('\r\n').slice(0, 2), csv.slice(0, 2))
    assert.equal((await localFetch(url, options(workspace, { action: 'start', config: setting.defaults }))).status, 409)

    const other = await localFetch(url, options(anotherWorkspace, { action: 'start', config: setting.defaults }))
    assert.equal(other.status, 201)
    const otherId = (await other.json()).run.id
    const localStopHeaders = { ...stop.headers, ...localHeaders, Origin: new URL(url).origin }
    const forwardedStopHeaders = { ...localStopHeaders, 'X-Forwarded-For': '192.0.2.5' }
    assert.equal((await localFetch(url, { ...stop, headers: forwardedStopHeaders })).status, 404)

    const stopped = await localFetch(url, { ...stop, headers: localStopHeaders })
    assert.equal(stopped.status, 200)
    const result = await stopped.json()
    assert.equal(result.run.id, id)
    assert.equal(result.run.phase, 'stopping')
    assert.equal(result.active.id, otherId)
    assert.equal(result.active.phase, 'running')
  } finally {
    await new Promise(resolve => server.close(resolve))
    await api.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('simulated long and short fills use the correct side of the book, calculate P&L, and wait for fresh quotes to flatten', async t => {
  let now = startOfMinute + 5000
  const market = mockMarket(() => now)
  const service = createPaperFutures({ filename: ':memory:', fetchBinance: market.fetch, now: () => now, pollMs: 10 })
  t.after(() => service.close())
  const client = directClient(service)
  const config = { ...paperDefaults, margin: 120, leverage: 10, entryBars: 2, exitBars: 2 }
  const notional = config.margin * config.leverage
  const entryFee = notional * config.feeBps / 10_000
  const invalid = { ...config, initialBalance: config.margin + entryFee / 2 }
  assert.equal((await client('', { action: 'start', config: invalid })).status, 400)
  const start = { action: 'start', config }
  const concurrent = await Promise.all([client('', start), client('', start)])
  assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409])
  const started = await concurrent.find(response => response.status === 201).json()
  const id = started.run.id
  assert.equal(started.run.position, null)
  assert.equal(started.run.config.notional, notional)
  assert.equal(started.run.config.leverage, 10)

  market.closed.set(startOfMinute, 120)
  Object.assign(market.book, { bid: 119.9, ask: 120.1, mark: 120 })
  now = startOfMinute + step + 1000
  const long = (await readWhen(client, state => state.run?.position?.direction === 'LONG')).run
  const buy = 120.1 * 1.0002
  const longQty = notional / buy
  near(buy, long.position.entry.price)
  near(longQty, long.position.quantity)
  near(entryFee, long.position.entry.fee)
  near(config.initialBalance - entryFee + longQty * (120 - buy), long.equity)
  assert.equal(long.position.entry.signalAt, startOfMinute + step)
  assert.deepEqual(long.position.entry.basis, { bars: 2, close: 120, high: 101, low: 99 })
  await delay(40)
  assert.equal((await (await client()).json()).run.position.entry.time, long.position.entry.time)

  market.closed.set(startOfMinute + step, 80)
  Object.assign(market.book, { bid: 79.9, ask: 80.1, mark: 80 })
  now = startOfMinute + 2 * step + 1000
  const afterLong = await readWhen(client, state => state.run?.tradeCount === 1)
  assert.equal(afterLong.run.position, null)
  const sell = 79.9 * 0.9998
  const longNet = longQty * (sell - buy) - entryFee - longQty * sell * 0.0005
  near(sell, afterLong.trades[0].exit.price)
  near(longNet, afterLong.trades[0].netPnl)
  near(longNet, afterLong.run.realizedPnl)
  assert.deepEqual(afterLong.trades[0].entry.basis, long.position.entry.basis)

  market.closed.set(startOfMinute + 2 * step, 75)
  Object.assign(market.book, { bid: 74.9, ask: 75.1, mark: 75 })
  now = startOfMinute + 3 * step + 1000
  const short = (await readWhen(client, state => state.run?.position?.direction === 'SHORT')).run
  const shortEntry = 74.9 * 0.9998
  near(shortEntry, short.position.entry.price)
  market.book.stale = true
  assert.equal((await client('', { action: 'stop', runId: id })).status, 200)
  const pending = (await readWhen(client, state => state.run?.phase === 'stopping' && state.run?.feed === 'unavailable')).run
  assert.equal(pending.position.direction, 'SHORT')

  Object.assign(market.book, { bid: 69.9, ask: 70.1, mark: 70, stale: false })
  now += 20
  const completed = await readWhen(client, state => state.run?.phase === 'stopped')
  assert.equal(completed.active, null)
  assert.equal(completed.run.position, null)
  assert.equal(completed.run.tradeCount, 2)
  assert.equal(completed.trades[0].exit.reason, 'stopped')
  const shortExit = 70.1 * 1.0002
  const shortQty = notional / shortEntry
  const shortNet = shortQty * (shortEntry - shortExit) - entryFee - shortQty * shortExit * 0.0005
  near(shortNet, completed.trades[0].netPnl)
  near(longNet + shortNet, completed.run.realizedPnl)
  near(config.initialBalance + longNet + shortNet, completed.run.equity)
})

test('older saved rounds retain 1× sizing and reconstruct a trade from archived closed candles', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-paper-legacy-'))
  const file = join(directory, 'simulation.sqlite')
  const db = createPaperFuturesStore(file)
  const time = startOfMinute
  const candle = (openTime, close) => ({ openTime, closeTime: openTime + step - 1,
    open: 100, high: Math.max(101, close), low: Math.min(99, close), close, volume: 5 })
  const config = { ...paperDefaults, entryBars: 2 }
  delete config.margin
  delete config.leverage
  const state = { balance: 10005, realizedPnl: 5, fees: 1, tradeCount: 1, position: null, feed: 'online',
    candlesThrough: time, lastSignalOpen: time, market: null }
  const id = db.create(workspace, config, state, time - step, [candle(time - 2 * step, 100), candle(time - step, 100), candle(time, 102)])
  const trade = { direction: 'LONG', quantity: 10, entry: { price: 103, time: time + step + 2000, signalAt: time + step }, netPnl: 5 }
  db.update({ ...db.findRun(workspace, id), phase: 'stopped', endedAt: time + 2 * step }, [], trade)
  db.close()
  const service = createPaperFutures({ filename: file, fetchBinance() { throw new Error('unexpected network request') } })
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }) })
  const result = await (await directClient(service)('?run=' + id)).json()
  assert.deepEqual([result.run.config.leverage, result.run.config.margin, result.run.config.notional], [1, 1000, 1000])
  assert.deepEqual(result.trades[0].entry.basis, { bars: 2, close: 102, high: 101, low: 99 })
  assert.equal(result.trades[0].quantity, trade.quantity)
  assert.equal(result.trades[0].netPnl, trade.netPnl)
})

test('a restarted simulator fills historical gaps without creating retroactive trades from expired candles', async t => {
  let now = startOfMinute + 5000
  const market = mockMarket(() => now)
  const directory = await mkdtemp(join(tmpdir(), 'bn-paper-gap-'))
  const factory = () => createPaperFutures({ filename: join(directory, 'simulation.sqlite'),
    fetchBinance: market.fetch, now: () => now, pollMs: 10 })
  let service = factory()
  t.after(async () => {
    await service?.close()
    await rm(directory, { recursive: true, force: true })
  })
  const started = await (await directClient(service)('', { action: 'start', config: { ...paperDefaults, entryBars: 2 } })).json()
  await service.close()
  service = undefined

  market.missing.add(startOfMinute)
  market.closed.set(startOfMinute + 3 * step, 130)
  now = startOfMinute + 4 * step + 45_000
  service = factory()
  const client = directClient(service)
  const stale = (await readWhen(client, state => state.run?.feed === 'syncing')).run
  assert.equal(stale.id, started.run.id)
  assert.equal(stale.data.count, 200)
  assert.equal(stale.position, null)

  market.missing.clear()
  const recovered = (await readWhen(client, state => state.run?.data?.count === 204)).run
  assert.equal(recovered.position, null)
  assert.equal(recovered.data.last, startOfMinute + 4 * step - 1)
  market.closed.set(startOfMinute + 4 * step, 75)
  now = startOfMinute + 5 * step + 1000
  const resumed = (await readWhen(client, state => state.run?.position?.direction === 'SHORT')).run
  assert.equal(resumed.data.count, 205)
  assert.equal(resumed.position.entry.signalAt, startOfMinute + 5 * step)
})
