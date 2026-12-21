import assert from 'node:assert/strict'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createFundingAnomalyApi } from './funding-anomaly-api.js'
import { createFundingAnomalyDetector, defaultFundingRules } from './funding-anomalies.js'

const start = 1_800_000_000_000
const symbol = 'EULUSDT'
const settlement = start + 3_600_000
const url = 'http://localhost/api/monitor/funding-anomalies'
const at = (second, rate, nextFundingTime = settlement) =>
  ({ symbol, time: start + second * 1000, rate, nextFundingTime })

function observe(detector, startSecond, endSecond, rate, interval = 1, nextFundingTime = settlement) {
  for (let second = startSecond; second <= endSecond; second++) {
    const quote = at(second, rate, nextFundingTime)
    detector.observeQuote(quote, interval, quote.time)
  }
}

test('a surge matches the exact thresholds, waits 15 seconds, and fires once per settlement', () => {
  const alerts = []
  const detector = createFundingAnomalyDetector(event => alerts.push(event))
  observe(detector, 0, 299, -0.0005)
  observe(detector, 300, 314, -0.001)
  assert.deepEqual(alerts, [])
  observe(detector, 315, 321, -0.001)
  assert.deepEqual(alerts, [{ kind: 'surge', symbol, rate: -0.001, baselineRate: -0.0005,
    intervalHours: 1, previousIntervalHours: null, nextFundingTime: settlement, detectedAt: start + 315_000 }])
  observe(detector, 322, 400, -0.0015)
  assert.equal(alerts.length, 1)

  const stable = []
  const stableDetector = createFundingAnomalyDetector(event => stable.push(event))
  observe(stableDetector, 0, 299, -0.005)
  observe(stableDetector, 300, 329, -0.0051)
  assert.deepEqual(stable, [])
})

test('a direction flip resets confirmation after a gap and rebuilds its baseline for a new settlement', () => {
  const alerts = []
  const detector = createFundingAnomalyDetector(event => alerts.push(event))
  observe(detector, 0, 299, 0.0008)
  observe(detector, 300, 309, -0.0012)
  const cached = at(315, -0.0012)
  detector.observeQuote(cached, 1, cached.time + 5_000)
  observe(detector, 314, 328, -0.0012)
  assert.deepEqual(alerts, [])
  observe(detector, 329, 333, -0.0012)
  assert.deepEqual(alerts.map(event => [event.kind, event.baselineRate, event.detectedAt]),
    [['flip', 0.0008, start + 329_000]])

  const next = settlement + 3_600_000
  observe(detector, 334, 350, 0.0035, 1, next)
  observe(detector, 348, 350, -0.004, 1, settlement)
  observe(detector, 351, 380, 0.0035, 1, next)
  assert.equal(alerts.length, 1)
})

test('4h and 8h switches use confirmed metadata and the upcoming hourly settlement even at small rates', () => {
  const alerts = []
  const detector = createFundingAnomalyDetector(event => alerts.push(event))
  const active = new Set([symbol, 'NEWUSDT'])
  const quotes = new Map()
  detector.observeIntervals(new Map([[symbol, 4]]), active, quotes, start)
  quotes.set(symbol, at(1, 0.00002, start + 14_400_000))
  detector.observeIntervals(new Map([[symbol, 1], ['NEWUSDT', 1]]), active, quotes, start + 1000)
  assert.equal(alerts.length, 0)
  observe(detector, 2, 3, 0.00002)
  assert.deepEqual(alerts.map(event => [event.kind, event.previousIntervalHours, event.nextFundingTime]),
    [['interval', 4, settlement]])
  detector.observeIntervals(new Map([[symbol, 8], ['NEWUSDT', 1]]), active, quotes, start + 4000)
  const next = at(5, 0.00002, settlement)
  quotes.set(symbol, next)
  detector.observeIntervals(new Map([[symbol, 1], ['NEWUSDT', 1]]), active, quotes, next.time)
  assert.deepEqual(alerts.map(event => event.previousIntervalHours), [4, 8])
})

test('the default focuses on hourly contracts and the all-period thresholds are configurable', () => {
  const alerts = []
  const detector = createFundingAnomalyDetector(event => alerts.push(event))
  observe(detector, 0, 299, -0.0003, 4)
  observe(detector, 300, 329, -0.002, 4)
  assert.deepEqual(alerts, [])
  detector.configure({ ...defaultFundingRules, scope: 'all', minimumPercent: 0.025, increasePoints: 0.02 })
  observe(detector, 330, 629, -0.0001, 4)
  observe(detector, 630, 645, -0.0003, 4)
  assert.deepEqual(alerts.map(event => [event.kind, event.intervalHours, event.rate]), [['surge', 4, -0.0003]])
})

test('sparse WS observations confirm real changes independently for the same symbol and settlement', t => {
  const db = createLocalOrderDb(':memory:')
  const api = createFundingAnomalyApi(() => db.fundingAnomalies)
  t.after(() => { api.close(); db.close() })
  const push = (platform, second, rate, delivery = second) => {
    const quote = { ...at(second, rate), intervalHours: 1 }
    api.observeMarkets(platform, new Map([[symbol, quote]]), start + delivery * 1000)
  }
  for (let second = 0; second <= 300; second += 5) {
    if (second % 60 === 0) push('okx', second, -0.0005)
    push('hyperliquid', second, 0.0005)
  }
  for (let second = 305; second <= 320; second += 5) push('hyperliquid', second, 0.001)
  push('okx', 360, -0.001)
  push('okx', 360, -0.001, 388)
  assert.deepEqual(db.fundingAnomalies.recent().map(e => e.platform), ['hyperliquid'])
  push('okx', 420, -0.001)
  push('okx', 480, -0.0015)
  const [ok, hl] = db.fundingAnomalies.recent()
  assert.deepEqual([ok.platform, ok.kind, ok.baselineRate, hl.platform, hl.baselineRate],
    ['okx', 'surge', -0.0005, 'hyperliquid', 0.0005])
  assert.equal(db.fundingAnomalies.record({ ...ok, platform: 'okx' }), false)
  const { platform, ...legacy } = ok
  assert.equal(db.fundingAnomalies.record(legacy), true)
  assert.equal(db.fundingAnomalies.record({ ...legacy, platform: 'binance' }), false)
  assert.deepEqual(db.fundingAnomalies.recent().map(e => e.platform), ['binance', 'okx', 'hyperliquid'])
})

test('an OKX stream gap or reconnect cannot complete a pending direction flip', () => {
  const alerts = []
  const detector = createFundingAnomalyDetector(event => alerts.push(event), 'okx')
  const push = (sec, rate) => detector.observeQuote(at(sec, rate), 1, start + sec * 1000)
  for (let t = 0; t <= 300; t += 60) push(t, 0.0007)
  push(360, -0.0007)
  push(480, -0.0007)
  for (let t = 540; t <= 780; t += 60) push(t, -0.0007)
  push(840, 0.0007)
  detector.resetHistory()
  push(900, 0.0007)
  assert.deepEqual(alerts, [])
  for (let t = 960; t <= 1200; t += 60) push(t, 0.0007)
  push(1260, -0.0007)
  push(1320, -0.0007)
  assert.deepEqual(alerts.map(event => event.kind), ['flip'])
})

test('saved rules and per-kind settlement deduplication survive reopening the SQLite database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-funding-alerts-'))
  const file = join(directory, 'orders.sqlite')
  let database = createLocalOrderDb(file)
  const api = createFundingAnomalyApi(() => database.fundingAnomalies)
  const body = { ...defaultFundingRules, scope: 'all', increasePoints: 0.08 }
  const readEvent = async reader => {
    const text = new TextDecoder().decode((await reader.read()).value)
    return JSON.parse(text.split('\n').find(line => line.startsWith('data: ')).slice(6))
  }
  try {
    assert.equal((await api.handle(new Request(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, flipPercent: -1 }),
    }))).status, 400)
    const saved = await api.handle(new Request(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    assert.deepEqual((await saved.json()).rules, body)
    const reader = api.stream(new Request(url + '/stream')).body.getReader()
    assert.deepEqual(await readEvent(reader), { rules: body, events: [] })

    const markets = new Set([symbol])
    api.observeIntervals(new Map([[symbol, 4]]), markets, new Map(), start)
    api.observeIntervals(new Map([[symbol, 1]]), markets, new Map([[symbol, at(1, 0.00002)]]), start + 1000)
    const { events: [first] } = await readEvent(reader)
    assert.equal(first.kind, 'interval')
    assert.equal(first.id, 1)
    await reader.cancel()
    api.close()
    database.close()
    database = createLocalOrderDb(file)
    assert.equal(database.fundingAnomalies.record({ ...first, detectedAt: start + 2000 }), false)
    assert.equal(database.fundingAnomalies.record({ ...first, kind: 'surge' }), true)
    assert.deepEqual(database.fundingAnomalies.recent().map(event => event.kind), ['surge', 'interval'])
    assert.deepEqual(database.fundingAnomalies.rules(), body)
  } finally {
    api.close()
    database.close()
    await rm(file, { force: true })
    await rmdir(directory)
  }
})
