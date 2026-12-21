import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createAccountUpdates } from './account-updates.js'
import { createFundingLatencyStore } from './funding-latency-store.js'
import { createFundingClock, createFundingLatency, fundingLatencyPath, latencyReport } from './funding-latency.js'

const hour = 3_600_000
const due = 1_800_000_000_000

test('clock uses the lowest recent RTT, rejects slow samples, expires on clock jumps and after 120s', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: due })
  let mono = 0
  let rtt = 24
  let skew = 110
  const clock = createFundingClock(async () => {
    const serverTime = Date.now() + skew + rtt / 2
    t.mock.timers.tick(rtt)
    mono += rtt
    return { serverTime }
  }, () => mono)
  assert.equal(clock.current(), null)
  await clock.sync()
  assert.deepEqual(clock.current(), { at: due + 24, offsetMs: 110, rttMs: 24 })
  rtt = 120
  skew = -20
  await clock.sync()
  assert.equal(clock.current().offsetMs, 110)
  rtt = 12
  await clock.sync()
  assert.equal(clock.current().offsetMs, -20)
  t.mock.timers.tick(1000)
  assert.equal(clock.current(), null)
  rtt = 230
  await clock.sync()
  assert.equal(clock.current(), null)
  rtt = 10
  await clock.sync()
  mono += 120_001
  t.mock.timers.tick(120_001)
  assert.equal(clock.current(), null)
})

test('schedule, booking and event deltas stay distinct, with inclusive threshold and missing times excluded', () => {
  const sample = (ms, fields) => ({ symbol: 'XYZUSDT', scheduledAt: due, transactionAt: due + 50,
    eventAt: due + 65, receivedAt: due + ms - 150, offsetMs: 150, rttMs: 20, ...fields })
  const report = latencyReport([
    sample(250), sample(251), sample(500), sample(170), sample(100, { scheduledAt: null }),
    sample(150, { offsetMs: null, rttMs: null }), sample(40), sample(200, { eventAt: due + 400 }),
    sample(180, { receivedAt: null, eventAt: null }),
  ])
  assert.deepEqual(report.scheduled, { count: 4, within: 2, p50: 250.5, p95: 500, max: 500 })
  assert.deepEqual(report.booked, { count: 5, within: 4, p50: 200, p95: 450, max: 450 })
  assert.deepEqual([report.missing, report.unmeasured, report.borderline], [1, 4, 2])
  assert.equal(report.clearWithin, 1)
  const first = report.rows[0]
  assert.deepEqual([first.arrival, first.fromSchedule, first.fromTransaction, first.fromEvent],
    [due + 250, 250, 200, 185])
  assert.equal(report.rows[1].nearTarget, true)
  assert.equal(report.rows[2].nearTarget, false)
  assert.equal(report.rows[4].fromSchedule, null)
  assert.equal(report.rows[5].arrival, null)
  const boundary = latencyReport([sample(240), sample(251, { eventAt: due + 251 }), sample(249, { eventAt: due + 250 })])
  assert.equal(boundary.clearWithin, 1)
  assert.equal(boundary.borderline, 0)
  assert.equal(boundary.rows[2].fromEvent, null)
  assert.equal(boundary.unmeasured, 1)
  const large = latencyReport(Array.from({ length: 120 }, (_, i) => sample(i + 100)))
  assert.equal(large.rows.length, 100)
  assert.equal(large.scheduled.count, 120)
})

test('ledger gaps accept a later WS receipt but neither ledger nor replay replaces the first push', t => {
  const store = createLocalOrderDb(':memory:')
  t.after(() => store.close())
  const table = store.fundingLatency
  const gap = { period: due, symbol: 'AAAUSDT', scheduledAt: due, transactionAt: due + 10 }
  const push = { ...gap, scheduledAt: null, transactionAt: due + 14,
    eventAt: due + 35, receivedAt: due + 120, rttMs: 40, offsetMs: -10 }
  table.record('a', gap)
  table.record('a', push)
  table.record('a', { ...push, receivedAt: due + 990 })
  table.record('a', gap)
  table.record('b', gap)
  table.record('a', { ...gap, period: due - hour, scheduledAt: due - hour, transactionAt: due - hour + 20 })
  const [first] = table.since('a', due)
  assert.equal(table.since('a', due).length, 1)
  assert.equal(first.incomeAt, due + 10)
  assert.deepEqual([first.scheduledAt, first.transactionAt, first.receivedAt, first.offsetMs],
    [due, due + 14, due + 120, -10])
  assert.equal(table.since('a', due - hour).length, 2)
  assert.equal(table.since('b', due)[0].receivedAt, null)
  assert.deepEqual(table.since('c', due), [])
})

test('new measurement window excludes old executions and late backfills without deleting real bills', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'))
  const store = createFundingLatencyStore(db)
  const symbol = 'AAAUSDT'
  const periods = [due - hour, due]
  for (const at of periods) {
    const id = String(at)
    db.prepare("INSERT INTO funding_live_plans(id,owner,scheduled_at,state,payload) VALUES(?, 'a', ?, 'closed', ?)")
      .run(id, at, JSON.stringify({ symbol, scheduledAt: at }))
    db.prepare("INSERT INTO funding_live_income VALUES(?, ?, '[]')").run(id, at + 65000)
  }
  assert.equal(store.executions('a', 0).length, 2)
  db.prepare('INSERT INTO funding_measurement_window VALUES(1, ?)').run(due)
  for (const at of periods) {
    store.record('a', { symbol, period: at, scheduledAt: at, transactionAt: at + 10 })
    store.rates(at, [{ symbol, fundingTime: at + 1, fundingRate: '0.003' }],
      { sentAt: at, receivedAt: at + 30 })
  }
  const reopened = createFundingLatencyStore(db)
  assert.equal(reopened.measurementStart(), due)
  assert.deepEqual(reopened.executions('a', 0).map(x => x.plan.scheduledAt), [due])
  assert.equal(reopened.executions('a', due + 1).length, 0)
  assert.deepEqual(reopened.since('a', 0).map(x => x.scheduledAt), [due])
  assert.equal(reopened.period(due - hour).length, 0)
  assert.deepEqual(reopened.contract(symbol, 0).map(x => x.pollReceivedAt), [due + 30])
  assert.equal(db.prepare('SELECT count(*) n FROM funding_market_settlements').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM funding_latency').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM funding_live_income').get().n, 2)
})

test('background observation shares the private WS, filters account events and checks only funding income', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: due - 3100 })
  t.mock.method(performance, 'now', () => Date.now() - due + 3100)
  const store = createLocalOrderDb(':memory:')
  const bind = (uid, markets) => store.accounts.bind('live', {
    uid, issuer: 'live', apiKey: 'key-' + uid, apiSecret: 'secret-' + uid, markets,
  })
  const first = bind('10', ['futures'])
  const spot = bind('11', ['spot'])
  const calls = []
  const sockets = new Map()
  const incomes = Promise.withResolvers()
  const env = {
    orderStore: store,
    openMarkStream(address) {
      const socket = { readyState: 1, close() { this.readyState = 3 },
        emit(body) { this.onmessage({ data: JSON.stringify(body) }) } }
      sockets.set(address.split('/').at(-1), socket)
      return socket
    },
    fetchBinance(url, init) {
      calls.push(init.method + ' ' + url.pathname)
      if (url.pathname === '/fapi/v1/time') return Response.json({ serverTime: Date.now() + 150 })
      if (url.pathname !== '/fapi/v1/income') throw new Error('unexpected private request')
      incomes.resolve({ url, key: init.headers.get('X-MBX-APIKEY') })
      return Response.json([
        { incomeType: 'FUNDING_FEE', time: due + 1, symbol: 'BTCUSDT' },
        { incomeType: 'FUNDING_FEE', time: due + 3, symbol: 'ETHUSDT' },
        { incomeType: 'FUNDING_FEE', time: due + 4, symbol: 'BNBUSDT' },
        { incomeType: 'COMMISSION', time: due + 7, symbol: 'ADAUSDT' },
        { incomeType: 'FUNDING_FEE', time: due - hour, symbol: 'OLDUSDT' },
      ])
    },
  }
  const accounts = createAccountUpdates(env, { request(method, params) {
    calls.push(method)
    return { listenKey: params.apiKey }
  } })
  const service = createFundingLatency(env, accounts, { start() {}, settlementTime: () => due })
  t.after(() => { service.close(); accounts.close(); store.close() })
  const request = ({ token }) => new Request('http://localhost' + fundingLatencyPath,
    { headers: { Authorization: 'Bearer ' + token } })
  const report = async session => (await service.handle(request(session))).json()
  t.mock.timers.tick(3000)
  await setImmediate()
  assert.deepEqual([...sockets.keys()], ['key-10'])
  assert.equal((await service.handle(new Request('http://localhost' + fundingLatencyPath))).status, 401)
  assert.equal((await service.handle(request(spot))).status, 403)
  const socket = sockets.get('key-10')
  const reader = (await accounts.handle(request(first))).body.getReader()
  const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))
  assert.deepEqual(await read(), { state: 'live' })
  t.mock.timers.tick(200)
  const base = { e: 'ACCOUNT_UPDATE', T: due + 1, E: due + 100 }
  const cross = { ...base, a: { m: 'FUNDING_FEE', S: 'BTCUSDT', B: [{ a: 'USDT', bc: '123.45' }] } }
  socket.emit(cross)
  assert.deepEqual(await read(), { state: 'live', update: 'funding' })
  await reader.cancel()
  assert.equal(socket.readyState, 1)
  t.mock.timers.tick(70)
  socket.emit(cross)
  socket.emit({ ...base, a: { m: 'ORDER', S: 'ADAUSDT' } })
  socket.emit({ ...cross, T: undefined })
  socket.emit({ data: { ...base, a: { m: 'FUNDING_FEE', P: [{ s: 'ETHUSDT' }] } } })
  await setImmediate()
  const received = await report(first)
  assert.equal(received.state, 'live')
  assert.deepEqual(received.rows.map(r => [r.symbol, r.receivedAt, r.fromSchedule]),
    [['ETHUSDT', due + 170, 320], ['BTCUSDT', due + 100, 250]])
  assert.equal(received.scheduled.within, 1)
  assert.doesNotMatch(JSON.stringify(received), /123\.45|secret-|key-10/)
  assert.equal(calls.filter(m => m === 'userDataStream.start').length, 1)
  assert.equal(calls.includes('GET /fapi/v1/income'), false)
  t.mock.timers.tick(63_000)
  const { url, key } = await incomes.promise
  await setImmediate()
  await setImmediate()
  assert.equal(key, 'key-10')
  assert.equal(url.searchParams.get('incomeType'), 'FUNDING_FEE')
  assert.equal(url.searchParams.get('startTime'), String(due))
  assert.equal(url.searchParams.get('endTime'), String(due + 59_999))
  assert.ok(url.searchParams.has('signature'))
  const checked = await report(first)
  assert.equal(checked.missing, 1)
  assert.deepEqual(checked.timing.all.ledger, { count: 3, periods: 1, p50: 3, p95: 4 })
  assert.equal(checked.timing.all.count, 2)
  assert.equal(checked.timing.symbols.ETHUSDT.all.p50, 1)
  assert.equal(checked.timing.symbols.ETHUSDT.all.ledger.p50, 3)
  assert.equal(checked.lastChecked, due)
  assert.deepEqual(checked.rows.map(r => r.fromSchedule), [320, 250, null])
  const other = bind('20', ['futures'])
  assert.deepEqual((await report(other)).rows, [])
  assert.ok(calls.every(call => ['GET /fapi/v1/time', 'GET /fapi/v1/income', 'userDataStream.start'].includes(call)))
  service.close()
  assert.equal(socket.readyState, 3)
})

