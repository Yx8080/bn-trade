import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createFundingMonitor } from './funding-monitor.js'

const path = 'http://localhost/api/monitor/funding-rates'
const start = 1_800_000_000_000
const nextFundingTime = start + 3_600_000
const contract = (symbol, contractType = 'PERPETUAL', status = 'TRADING') => ({ symbol, contractType, status })
const restMark = (symbol, lastFundingRate, markPrice = '1.00') =>
  ({ symbol, lastFundingRate, markPrice, nextFundingTime, time: Date.now() })
const tick = (s, r, p, st = 1, E = Date.now()) => ({ e: 'markPriceUpdate', s, r, p, T: nextFundingTime, st, E })

function exchangeSocket() {
  return {
    readyState: 1,
    sendBatch(...ticks) { this.onmessage?.({ data: JSON.stringify(ticks) }) },
    close() { this.readyState = 3; this.onclose?.() },
  }
}

const readSnapshot = async monitor => (await monitor.handle(new Request(path))).json()
async function readEvent(reader) {
  const chunk = new TextDecoder().decode((await reader.read()).value)
  return JSON.parse(chunk.split('\n').find(line => line.startsWith('data: ')).slice(6))
}

test('one Binance WebSocket merges market batches and pushes rates and prices to every tab', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: start })
  const socket = exchangeSocket()
  let connections = 0
  let snapshots = 0
  let intervalHours = 1
  const anomalySamples = []
  const anomalyIntervals = []
  const monitor = createFundingMonitor({ openMarkStream(url) {
    assert.equal(url, 'wss://fstream.binance.com/market/ws/!markPrice@arr@1s')
    connections++
    return socket
  }, fetchBinance(url, init) {
    assert.equal(url.hostname, 'fapi.binance.com')
    assert.equal(init.method, 'GET')
    assert.equal(init.headers.get('X-MBX-APIKEY'), null)
    assert.equal(url.search, '')
    if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({ symbols: [
      contract('HOURUSDT'), contract('STOCKUSDT', 'TRADIFI_PERPETUAL'),
      contract('DATEDUSDT', 'CURRENT_QUARTER'), contract('OLDUSDT', 'PERPETUAL', 'SETTLING'),
    ] })
    if (url.pathname === '/fapi/v1/fundingInfo') return Response.json([
      { symbol: 'HOURUSDT', fundingIntervalHours: intervalHours }, { symbol: 'STOCKUSDT', fundingIntervalHours: 8 },
    ])
    assert.equal(url.pathname, '/fapi/v1/premiumIndex')
    snapshots++
    return Response.json([
      restMark('HOURUSDT', '-0.0025'), restMark('STOCKUSDT', '0.0014'),
      restMark('OLDUSDT', '-0.02'), restMark('DATEDUSDT', '-0.02'),
    ])
  } }, {
    observeQuote(quote, interval) { anomalySamples.push([quote.symbol, quote.rate, interval]) },
    observeIntervals(intervals) { anomalyIntervals.push(intervals.get('HOURUSDT')) },
  })
  t.after(() => monitor.close())
  const initial = await readSnapshot(monitor)
  assert.deepEqual([initial.source, initial.updatedAt, initial.stale], ['rest', start, false])
  assert.deepEqual(anomalySamples, [])
  const readers = Array.from({ length: 2 }, () => monitor.stream(new Request(path + '/stream')).body.getReader())
  assert.deepEqual(await Promise.all(readers.map(readEvent)), [initial, initial])

  t.mock.timers.tick(1000)
  socket.sendBatch(tick('HOURUSDT', '-0.0035', '0.911'), tick('HOURUSDT', '0.05', '2.0', 2))
  socket.sendBatch(tick('STOCKUSDT', '0.0015', '42.07'))
  socket.sendBatch(tick('HOURUSDT', '-0.027', '12', 1, start), tick('DATEDUSDT', '-0.01', '2'))
  t.mock.timers.tick(200)
  const [live, otherTab] = await Promise.all(readers.map(readEvent))
  assert.deepEqual(otherTab, live)
  assert.deepEqual([live.source, live.updatedAt, live.stale], ['websocket', start + 1000, false])
  assert.deepEqual(live.rows, [
    { symbol: 'HOURUSDT', rate: -0.0035, markPrice: '0.911', intervalHours: 1, nextFundingTime },
    { symbol: 'STOCKUSDT', rate: 0.0015, markPrice: '42.07', intervalHours: 8, nextFundingTime },
  ])
  assert.deepEqual(anomalySamples, [['HOURUSDT', -0.0035, 1], ['STOCKUSDT', 0.0015, 8]])
  assert.deepEqual(monitor.binanceCandidates(nextFundingTime, Date.now()).map(q => q.symbol), ['HOURUSDT', 'STOCKUSDT'])
  assert.deepEqual(monitor.binanceCandidates(nextFundingTime + 3600000, Date.now()), [])
  assert.deepEqual(monitor.binanceCandidates(nextFundingTime, start + 999), [])
  assert.deepEqual(monitor.binanceCandidates(nextFundingTime, start + 5001), [])

  intervalHours = 4
  t.mock.timers.tick(3800)
  await setImmediate()
  t.mock.timers.tick(200)
  assert.equal((await readEvent(readers[0])).rows[0].intervalHours, 4)
  assert.deepEqual(anomalyIntervals, [1, 4])
  assert.equal(connections, 1)
  assert.equal(snapshots, 1)
  await Promise.all(readers.map(reader => reader.cancel()))
  await monitor.close()
  assert.equal(socket.readyState, 3)
})

test('announced deadlines survive the public stream rolling forward while settlement messages are in flight', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: nextFundingTime - 2_000 })
  const socket = exchangeSocket()
  const monitor = createFundingMonitor({ openMarkStream: () => socket, fetchBinance(url) {
    if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({ symbols: [contract('BTCUSDT'), contract('ETHUSDT')] })
    if (url.pathname === '/fapi/v1/fundingInfo') return Response.json([])
    return Response.json([restMark('ETHUSDT', '0.001')])
  } })
  t.after(() => monitor.close())
  await readSnapshot(monitor)
  socket.sendBatch(tick('BTCUSDT', '0.002', '100'))
  assert.equal(monitor.settlementTime('ETHUSDT', nextFundingTime + 50), nextFundingTime)
  t.mock.timers.tick(2_100)
  const rolled = { ...tick('BTCUSDT', '0.004', '120'), T: nextFundingTime + 3_600_000 }
  socket.sendBatch(rolled, { ...rolled, s: 'ETHUSDT' })
  socket.sendBatch(rolled)
  assert.equal(monitor.settlementTime('BTCUSDT', nextFundingTime + 250), nextFundingTime)
  assert.equal(monitor.settlementTime('BTCUSDT', nextFundingTime + 60_000), null)
  assert.equal(monitor.settlementTime('BTCUSDT', nextFundingTime - 60_000), null)
  assert.equal(monitor.settlementTime('UNKNOWN', nextFundingTime), null)
})

test('a revised deadline and stale batch do not override the current schedule after reconnect', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: nextFundingTime - 3_000 })
  const sockets = []
  const monitor = createFundingMonitor({ openMarkStream() {
    const socket = exchangeSocket()
    sockets.push(socket)
    return socket
  }, fetchBinance(url) {
    if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({ symbols: [contract('BTCUSDT'), contract('ETHUSDT')] })
    if (url.pathname === '/fapi/v1/fundingInfo') return Response.json([])
    return Response.json([restMark('ETHUSDT', '0.001')])
  } })
  t.after(() => monitor.close())
  await readSnapshot(monitor)
  const old = tick('BTCUSDT', '0.002', '100')
  sockets[0].sendBatch(old, tick('ETHUSDT', '0.001', '100'))
  t.mock.timers.tick(1000)
  const revised = { ...old, E: Date.now(), T: nextFundingTime + 3_600_000 }
  sockets[0].sendBatch(revised)
  sockets[0].sendBatch(old)
  t.mock.timers.tick(2000)
  sockets[0].sendBatch({ ...revised, E: Date.now() })
  sockets[0].close()
  t.mock.timers.tick(1500)
  await setImmediate()
  sockets[1].sendBatch({ ...revised, s: 'ETHUSDT', E: Date.now() })
  assert.equal(monitor.settlementTime('BTCUSDT', nextFundingTime + 2000), null)
  assert.equal(monitor.settlementTime('ETHUSDT', nextFundingTime + 2000), nextFundingTime)
})

test('the funding stream reconnects and keeps the latest price available through the REST fallback', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start })
  const sockets = []
  let snapshots = 0
  const monitor = createFundingMonitor({ openMarkStream() {
    const socket = exchangeSocket()
    sockets.push(socket)
    return socket
  }, fetchBinance(url) {
    if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({ symbols: [contract('BTCUSDT')] })
    if (url.pathname === '/fapi/v1/fundingInfo') return Response.json([])
    snapshots++
    return Response.json([restMark('BTCUSDT', '0.001', snapshots === 1 ? '100' : '120')])
  } })
  t.after(() => monitor.close())
  assert.equal((await readSnapshot(monitor)).rows[0].markPrice, '100')
  t.mock.timers.tick(1000)
  sockets[0].sendBatch(tick('BTCUSDT', '0.002', '110'))
  assert.equal((await readSnapshot(monitor)).rows[0].markPrice, '110')
  sockets[0].close()
  t.mock.timers.tick(4000)
  await setImmediate()
  assert.equal(sockets.length, 2)
  const backup = await readSnapshot(monitor)
  assert.deepEqual([backup.source, backup.rows[0].markPrice, backup.stale], ['rest', '120', false])
  t.mock.timers.tick(1000)
  sockets[1].sendBatch(tick('BTCUSDT', '0.003', '130'))
  const recovered = await readSnapshot(monitor)
  assert.deepEqual([recovered.source, recovered.rows[0].markPrice], ['websocket', '130'])
})

test('funding metadata honors a Binance retry deadline and resumes without discarding the last snapshot', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start })
  let limited = false
  let settingsRequests = 0
  const monitor = createFundingMonitor({ openMarkStream: exchangeSocket, fetchBinance(url) {
    if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({ symbols: [contract('BTCUSDT')] })
    if (url.pathname === '/fapi/v1/fundingInfo') {
      settingsRequests++
      return Response.json(limited ? { code: -1003 } : [{ symbol: 'BTCUSDT', fundingIntervalHours: 1 }], {
        status: limited ? 429 : 200, headers: limited ? { 'Retry-After': '65' } : undefined,
      })
    }
    return Response.json([restMark('BTCUSDT', '0.0002')])
  } })
  t.after(() => monitor.close())
  await readSnapshot(monitor)
  limited = true
  t.mock.timers.tick(5_000)
  await setImmediate()
  const stale = await readSnapshot(monitor)
  assert.equal(stale.rows[0].intervalHours, 1)
  assert.equal(stale.stale, true)
  limited = false
  t.mock.timers.tick(60_000)
  assert.equal(settingsRequests, 2)
  t.mock.timers.tick(5_000)
  await setImmediate()
  const recovered = await readSnapshot(monitor)
  assert.equal(settingsRequests, 3)
  assert.equal(recovered.updatedAt, start + 70_000)
  assert.equal(recovered.stale, false)
})
