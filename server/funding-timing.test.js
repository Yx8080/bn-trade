import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createFundingLatency, latencyReport } from './funding-latency.js'
import { coinTiming, medianPosition, openingReference, timingGroup, timingReference } from '../src/funding-timing.ts'

const hour = 3600000
const due = 1800000000000
const sample = (t, ms, symbol = 'ABCUSDT') => ({ symbol, scheduledAt: t, transactionAt: t + ms,
  receivedAt: t + ms + 200, eventAt: t + ms + 10, rttMs: null, offsetMs: null })
const execution = (t, channel, travel, options = {}) => ({
  plan: { symbol: 'ABCUSDT', scheduledAt: t, entry: { exchangeAt: t - 100, executedQty: '1' },
    exit: { status: 'FILLED', executedQty: '1.0' }, exitSentAt: t + 230, exitAckAt: t + 800,
    exitChannel: channel, attempts: 1, ...options },
  fills: [{ time: t + 230 + travel, quantity: '0.4' }, { time: t + 229 + travel, quantity: '0.6' }],
  checkedAt: t + 61000, entries: [{ time: t + 310, asset: 'USDT', income: '0.1' }],
})

test('account event, ledger and receipt are independent even when clocks are missing or details truncated', () => {
  const rows = Array.from({ length: 102 }, (_, i) => sample(due + i * hour, 200 + i))
  const r = latencyReport([...rows,
    { ...sample(due, 500, 'OLDUSDT'), receivedAt: null, eventAt: null, incomeAt: due + 499 },
    { ...sample(due, 300), scheduledAt: null }, sample(due, -1), sample(due, 60000),
    { ...sample(due, 300), eventAt: due + 290 },
  ])
  assert.equal(r.rows.length, 100)
  assert.equal(r.scheduled.count, 0)
  assert.deepEqual([r.timing.all.count, r.timing.all.p50, r.timing.all.p95], [102, 250.5, 296])
  assert.equal(r.timing.all.ledger.p50, 499)
  assert.equal(r.timing.symbols.OLDUSDT.all.p50, null)
  assert.equal(r.timing.fourHour.periods, 26)
  assert.equal(timingGroup(due).key, 'fourHour')
  assert.equal(timingGroup(due + hour).key, 'other')
})

test('channel estimates use matched fills only and sparse symbols fall back within the same settlement window', () => {
  const rows = [sample(due, 390), sample(due + 4 * hour, 375), sample(due + 8 * hour, 395),
    sample(due, 430, 'XYZUSDT'), sample(due + hour, 100)]
  const plans = [execution(due, 'ws', 70), execution(due + hour, 'ws', 73),
    { ...execution(due + 2 * hour, 'ws', 74), entries: [] },
    { ...execution(due + 3 * hour, 'ws', 80), checkedAt: null, entries: null },
    execution(due + 4 * hour, 'rest', 115), execution(due + 5 * hour, undefined, 400),
    execution(due + 6 * hour, 'ws', 700, { attempts: 2 }), execution(due + 7 * hour, 'rest', 400, { retries: 1 }),
    { ...execution(due + 8 * hour, 'ws', 800), fills: [{ time: due + 8 * hour + 800, quantity: '0.5' }] },
    execution(due + 9 * hour, 'ws', 900, { exitSentAt: undefined }),
    execution(due + 10 * hour, 'ws', 300, { entry: { exchangeAt: due + 11 * hour, executedQty: '1' } })]
  const report = latencyReport(rows, plans)
  const t = report.timing
  assert.equal(report.rows[0].incomeAt, due + 310)
  assert.deepEqual(t.ws, { count: 4, p50: 73.5, p95: 80 })
  assert.deepEqual(t.all.bills, { count: 5, received: 4, earliestPaid: 300, latestEmpty: 304 })
  assert.equal(t.rest.count, 1)
  const local = timingReference(t, 'fourHour', 'ABCUSDT')
  assert.deepEqual([local.source, local.target, local.local, local.ws, local.rest], ['资金费流水', 310, true, 237, null])
  const fallback = timingReference(t, 'fourHour', 'XYZUSDT')
  assert.deepEqual([fallback.target, fallback.local, fallback.ws], [310, false, 237])
  const events = latencyReport(rows, plans.map(p => ({ ...p, entries: null }))).timing
  const thin = timingReference(events, 'fourHour', 'XYZUSDT')
  assert.deepEqual([thin.source, thin.target, thin.local, thin.ws], ['账户事件 T', 392.5, false, 319])
  assert.equal(timingReference(t, 'other', 'ABCUSDT').ws, null)
  assert.doesNotMatch(JSON.stringify(t), /exitSentAt|executedQty|0\.1"/)
})

test('coin medians compare scheduled sends and matched final fills by symbol, window and actual channel', () => {
  const rows = [], plans = []
  for (const [i, delay, lag, travel] of [[0, 220, 6, 80], [1, 185, 2, 73], [2, 250, 5, 90]]) {
    const at = due + i * 4 * hour
    rows.push({ ...sample(at, 333), receivedAt: at - 50, offsetMs: 654, rttMs: 130 })
    const record = execution(at, 'rest', travel, { openAt: at - 3000, entrySentAt: at - 2996, entryChannel: 'ws',
      entry: { executedQty: '1', status: 'FILLED', exchangeAt: at - 2800 },
      closeAt: at + delay, exitSentAt: at + delay + lag })
    record.fills = [{ time: at + delay + lag + travel, quantity: '0.8' }, { time: at + delay + lag + 3, quantity: '0.2' }]
    record.entryFills = [{ time: at - 2920, quantity: '1' }]
    plans.push(record)
  }
  rows.push({ ...sample(due + hour, 100), incomeAt: due + hour + 91 })
  rows.push({ ...sample(due, 602, 'THINUSDT'), incomeAt: due + 601 })
  const { timing } = latencyReport(rows, plans)
  const local = timing.symbols.ABCUSDT.fourHour
  assert.deepEqual(local.orders.ws, { entry: { count: 3, sent: 4, filled: 80 } })
  assert.deepEqual(local.orders.rest, { exit: { count: 3, sent: 5, filled: 86 } })
  assert.equal(openingReference(timing, 'fourHour', 'ws', 'ABCUSDT'), 81)
  assert.equal(openingReference(timing, 'fourHour', 'ws', 'THINUSDT'), 81)
  assert.equal(openingReference(timing, 'fourHour', 'rest', 'ABCUSDT'), null)
  assert.equal(openingReference(timing, 'other', 'ws', 'ABCUSDT'), null)
  assert.deepEqual(local.arrival, { count: 3, p50: 604, p95: 604 })
  const current = coinTiming(local, 'rest', 220)
  assert.deepEqual([current.median, current.estimated], [310, 306])
  assert.deepEqual(current.points.map(p => p.value), [220, 306, 310, 333, 604])
  assert.deepEqual([medianPosition(306, 310), medianPosition(310, 310), medianPosition(332, 310.5)],
    ['早 4 ms', '与中位数相同', '晚 21.5 ms'])
  assert.equal(coinTiming(local, 'ws', 220).estimated, null)
  const thin = coinTiming(timing.symbols.THINUSDT.fourHour, 'rest', 220)
  assert.deepEqual([thin.median, thin.estimated], [601, null])
  const missing = coinTiming(undefined, 'rest', 220)
  assert.equal(missing.median, undefined)
  assert.equal(missing.points.length, 1)
  plans[0].entryFills[0].quantity = '0.99'
  plans[1].fills.pop()
  const partialTiming = latencyReport([], plans).timing
  assert.equal(openingReference(partialTiming, 'fourHour', 'ws'), null)
  const partial = partialTiming.symbols.ABCUSDT.fourHour
  assert.equal(partial.orders.ws.entry.count, 1)
  assert.equal(partial.orders.rest.exit.count, 2)
  assert.equal(coinTiming(partial, 'rest', 220).estimated, null)
})

test('old private pushes acquire ledger times without inventing new rows or crossing owners', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: due + 300000 })
  const store = createLocalOrderDb(':memory:')
  const user = store.accounts.bind('live', { uid: '101', issuer: 'live', apiKey: 'a', apiSecret: 'b', markets: ['futures'] })
  const id = store.accounts.connectedOwners('live', 'futures')[0]
  const item = { ...sample(due, 390), period: due }
  for (const owner of [id, 'other']) store.fundingLatency.record(owner, item)
  const calls = []
  const service = createFundingLatency({
    orderStore: store, clocks: { binance: { now: () => Date.now(), current: () => ({ offsetMs: 0 }) } },
    fetchBinance(url, init) {
      calls.push([init.method, url.pathname, url.searchParams.get('incomeType')])
      return Response.json(['ABCUSDT', 'XYZUSDT'].map(symbol => ({ time: due + 328, incomeType: 'FUNDING_FEE', symbol })))
    },
  }, { subscribe: () => () => {} }, { start() {} })
  t.after(() => { service.close(); store.close() })
  t.mock.timers.tick(3000)
  t.mock.timers.tick(18000)
  await setImmediate()
  const res = await service.handle(new Request('http://localhost/api/futures/funding-latency',
    { headers: { Authorization: 'Bearer ' + user.token } }))
  assert.equal(res.status, 200)
  const { timing } = await res.json()
  assert.deepEqual([timing.all.ledger.p50, timing.all.p50], [328, 390])
  assert.equal(store.fundingLatency.since(id, due).length, 1)
  assert.equal(store.fundingLatency.since('other', due)[0].incomeAt, null)
  t.mock.timers.tick(72000)
  await setImmediate()
  assert.deepEqual(calls, [['GET', '/fapi/v1/income', 'FUNDING_FEE']])
})
