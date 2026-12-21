import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createFundingSettlements } from './funding-settlements.js'

const due = 1_800_000_000_000
const endpoint = 'http://localhost/api/monitor/funding-settlements'
const rate = symbol => ({ symbol, fundingTime: due, fundingRate: '-0.00200000', rateType: 'Regular', markPrice: '1.25' })

function setup(t, now, fetchBinance, { offset = 0, running = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now - offset })
  const store = createLocalOrderDb(':memory:')
  let synced = true
  const monitor = createFundingSettlements({
    orderStore: store, fetchBinance,
    readBinanceWs() { throw Error('unexpected WS request') },
    clocks: { binance: { now: () => Date.now() + offset } },
  }, {
    running: () => running,
    start() { running = true },
  }, () => synced ? { offsetMs: offset, rttMs: 12 } : null)
  t.after(() => { monitor.close(); store.close() })
  return {
    monitor, store,
    unsync() { synced = false },
    report: async (query = '') => monitor.handle(new Request(endpoint + query)).json(),
    async advance(ms) { t.mock.timers.tick(ms); await setImmediate() },
  }
}

test('active REST measurement starts at the calibrated hour without a WS or an open tab, recording each symbol once', async t => {
  const requests = []
  const { monitor, store, report, advance } = setup(t, due - 4000, (url, init) => {
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: init.method,
      key: init.headers.get('X-MBX-APIKEY'), at: Date.now() + 150 })
    const rows = [rate('AAAUSDT'), rate('BBBUSDT')].slice(0, requests.length - 1)
    if (requests.length === 2) delete rows[0].markPrice
    rows.push({ ...rate('OTHERUSDT'), fundingTime: due - 1 }, { ...rate('LATEUSDT'), fundingTime: due + 60_000 },
      { ...rate('STOCKUSDT'), rateType: 'Special' }, { ...rate('BADUSDT'), fundingRate: '' })
    return new Promise(resolve => setTimeout(() => resolve(Response.json(rows)), 28))
  }, { offset: 150, running: true })

  await advance(3000)
  await advance(999)
  assert.equal(requests.length, 0)
  await advance(1)
  assert.deepEqual(requests, [{ path: '/fapi/v1/fundingRate', method: 'GET', key: null, at: due,
    query: { startTime: String(due), endTime: String(due + 59_999), limit: '1000' } }])
  await advance(28)
  assert.deepEqual((await report()).rows, [])
  store.fundingLatency.record('user-private', { symbol: 'PRIVATEUSDT', transactionAt: due + 1, period: due })
  await advance(22)
  await advance(28)
  const first = (await report()).rows[0]
  assert.deepEqual(first, { scheduledAt: due, symbol: 'AAAUSDT', fundingAt: due, fundingRate: '-0.00200000',
    previousMissAt: due + 28, pollSentAt: due + 50, pollReceivedAt: due + 78, firstSeenMs: 78 })
  await advance(22)
  await advance(28)
  const history = await report()
  assert.equal(history.checkedPeriod, due)
  assert.deepEqual(history.rows[0], first)
  assert.deepEqual(history.rows[1], { ...first, symbol: 'BBBUSDT', previousMissAt: due + 78,
    pollSentAt: due + 100, pollReceivedAt: due + 128, firstSeenMs: 128 })
  assert.doesNotMatch(JSON.stringify(history), /user-private|PRIVATEUSDT|transactionAt/)
  assert.deepEqual((await report('?symbol=aaausdt')).rows, [first])
  assert.deepEqual((await report('?symbol=PRIVATEUSDT')).rows, [])
  assert.equal(monitor.handle(new Request(endpoint + '?symbol=abc*')).status, 400)
  assert.equal(monitor.handle(new Request(endpoint, { method: 'POST' })).status, 405)
  assert.equal(requests.length, 3)
})

test('cold starts and interruptions of clock calibration retain rates without inventing first detection times', async t => {
  const { report, advance, unsync } = setup(t, due + 90_000, () => Response.json([
    { ...rate('AAAUSDT'), fundingTime: Math.floor(Date.now() / 3_600_000) * 3_600_000 },
  ]))
  await report()
  await setImmediate()
  const cold = (await report()).rows[0]
  assert.equal(cold.fundingRate, '-0.00200000')
  assert.equal(cold.pollReceivedAt, null)
  assert.equal(cold.firstSeenMs, null)
  unsync()
  await advance(3_600_000 - 90_000)
  const unsynced = (await report()).rows[0]
  assert.equal(unsynced.scheduledAt, due + 3_600_000)
  assert.equal(unsynced.firstSeenMs, null)
  assert.equal(unsynced.pollSentAt, null)
})

test('rate limiting pauses all callers and a successful retry cannot manufacture a fast measurement', async t => {
  let calls = 0
  const { report, advance } = setup(t, due, () => {
    calls++
    if (calls === 1) return Response.json({ code: -1003 }, { status: 429, headers: { 'Retry-After': '75' } })
    return Response.json([rate('AAAUSDT')])
  })
  await report()
  await setImmediate()
  assert.equal((await report()).historyError, true)
  await advance(74_999)
  assert.deepEqual((await report()).rows, [])
  assert.equal(calls, 1)
  await advance(1)
  const result = await report()
  assert.equal(calls, 2)
  assert.equal(result.historyError, false)
  assert.equal(result.rows[0].fundingRate, '-0.00200000')
  assert.equal(result.rows[0].firstSeenMs, null)
})

test('a slow request is shared between tabs, with no queued burst or writes after shutdown', async t => {
  const requests = []
  const { monitor, report, store, advance } = setup(t, due, (_, init) =>
    new Promise(resolve => requests.push({ resolve, signal: init.signal })))
  await report()
  await advance(235)
  await report('?symbol=AAAUSDT')
  assert.equal(requests.length, 1)
  requests[0].resolve(Response.json([rate('AAAUSDT')]))
  await setImmediate()
  assert.equal((await report()).rows[0].firstSeenMs, 235)
  await advance(15)
  assert.equal(requests.length, 2)
  monitor.close()
  assert.equal(requests[1].signal.aborted, true)
  requests[1].resolve(Response.json([rate('BBBUSDT')]))
  await setImmediate()
  assert.equal(store.fundingLatency.period(due).length, 1)
  assert.equal(monitor.handle(new Request(endpoint)).status, 503)
})

test('even empty responses and repeated page refreshes stay within the bulk endpoint budget', async t => {
  const calls = []
  const { report, advance } = setup(t, due, () => {
    calls.push(Date.now() - due)
    return Response.json([])
  })
  await report()
  await setImmediate()
  for (let i = 0; i < 200; i++) {
    await advance(50)
    await report()
  }
  for (let i = 0; i < 290; i++) await advance(1000)
  assert.deepEqual(calls.slice(0, 5), [0, 50, 100, 150, 200])
  assert.equal(calls.at(-1), 180_000)
  assert.equal(calls.length, new Set(calls).size)
  assert.ok(calls.length < 100)
})

test('historical WS receipts survive a schema upgrade but cannot supply REST measurements', t => {
  const file = join(tmpdir(), 'bn-funding-polls-' + randomUUID() + '.sqlite')
  t.after(() => unlinkSync(file))
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE funding_market_settlements (
    scheduled_at INTEGER, symbol TEXT, received_at INTEGER, offset_ms INTEGER, funding_at INTEGER, funding_rate TEXT,
    PRIMARY KEY (scheduled_at, symbol))`)
  db.prepare('INSERT INTO funding_market_settlements VALUES (?, ?, ?, 10, ?, ?)').run(due, 'OLDUSDT', due + 20, due, '0.005')
  db.close()

  const store = createLocalOrderDb(file)
  const observed = { sentAt: due + 100, receivedAt: due + 132 }
  store.fundingLatency.rates(due, [rate('OLDUSDT'), rate('NEWUSDT')], observed)
  store.close()
  const reopened = createLocalOrderDb(file)
  try {
    const [fresh, old] = reopened.fundingLatency.period(due)
    assert.equal(fresh.pollReceivedAt, due + 132)
    assert.equal(old.symbol, 'OLDUSDT')
    assert.equal(old.pollReceivedAt, null)
    assert.equal(old.pollSentAt, null)
  } finally { reopened.close() }
  const check = new DatabaseSync(file, { readOnly: true })
  try {
    const old = check.prepare("SELECT received_at FROM funding_market_settlements WHERE symbol='OLDUSDT'").get()
    assert.equal(old.received_at, due + 20)
  } finally { check.close() }
})
