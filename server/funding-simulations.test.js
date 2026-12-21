import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createFundingSimulations, fundingSimulationsPath } from './funding-simulations.js'
import { parseFundingBook } from './funding-simulation-book.js'
import { createSimulationLeverage } from './funding-simulation-leverage.js'
import { fundingSignal } from './funding-strategy.js'
import { compareExits, strategyResults } from '../src/funding-replay.ts'
import { backtestSummary, estimateSimulation, defaultSimulation, fundingLeverageLimit, settingsError, simulationHistory, simulationMarkets } from '../src/funding-arbitrage.ts'

const due = 1_800_000_000_000
const symbol = 'ABCUSDT'
const quote = { symbol, rate: -0.005, nextFundingTime: due, platform: 'binance' }
const plan = estimateSimulation(quote, defaultSimulation).plan
const level = (price, size) => [String(price), String(size)]
const depth = (time, fields = {}) => JSON.stringify({ e: 'depthUpdate', s: symbol, T: time, E: time + 1,
  b: [level(99, 30)], a: [level(100, 4), level(101, 10)], ...fields })
const liquid = { b: [level(99, 200)], a: [level(100, 200)] }
const tier = (bracketNotionalFloor, bracketNotionalCap, maxOpenPosLeverage) =>
  ({ bracketNotionalFloor, bracketNotionalCap, maxOpenPosLeverage })
const publicTiers = [tier(0, 5000, 25), tier(5000, 10000, 20), tier(10000, 20000, 10), tier(20000, 100000, 5)]

function setup(t, automatic = false, riskBrackets = publicTiers) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: due - 5000 })
  const db = createLocalOrderDb(':memory:')
  const sockets = []
  const lookups = []
  const markets = { ...quote }
  const deps = {
    store: () => db.fundingSimulations, currentClock: () => ({ offsetMs: 0, rttMs: 41 }),
    funding: { start() {}, binanceQuote: name => name === symbol ? { time: Date.now(), ...markets } : undefined,
      ...(automatic && { binanceCandidates: (scheduledAt, at) => scheduledAt === due ? [{ ...markets, time: at }] : [] }) },
    openSocket(address) {
      assert.equal(address, 'wss://fstream.binance.com/public/ws/abcusdt@depth20@100ms')
      const ws = { readyState: 1, close() { this.readyState = 3 } }
      sockets.push(ws)
      return ws
    },
    async fetchBinance(url, options) {
      if (url.pathname === '/bapi/futures/v1/public/future/common/brackets') {
        assert.equal(url.origin, 'https://www.binance.com')
        assert.equal(options.method, 'POST')
        assert.deepEqual(JSON.parse(options.body), { symbol })
        lookups.push(symbol)
        return Response.json({ code: '000000', data: { brackets: [{ symbol, riskBrackets }] } })
      }
      assert.equal(url.pathname, '/fapi/v1/exchangeInfo')
      assert.equal(options.method, 'GET')
      return Response.json({ symbols: [{ symbol, status: 'TRADING', quoteAsset: 'USDT', orderTypes: ['MARKET'],
        filters: ['LOT_SIZE', 'MARKET_LOT_SIZE'].map(filterType =>
          ({ filterType, stepSize: '0.01', minQty: '0.01', maxQty: '10000' }))
          .concat([{ filterType: 'MIN_NOTIONAL', notional: '5' }]) }] })
    },
  }
  let service = createFundingSimulations(deps)
  t.after(() => { service.close(); db.close() })
  async function request(method, action) {
    const url = 'http://localhost' + fundingSimulationsPath + (method === 'DELETE' ? '?id=' + action : method === 'GET' && action ? action : '?backtest=1')
    const response = await service.handle(new Request(url, { method, headers: { 'Content-Type': 'application/json' },
      body: ['POST', 'PUT'].includes(method) ? JSON.stringify(action) : undefined }))
    await setImmediate()
    return { status: response.status, ...await response.json() }
  }
  return {
    db, markets, sockets, lookups, read: async () => (await request('GET')).rows, request,
    add: (params = {}) => request('POST', { ...plan, ...params }), cancel: id => request('DELETE', id),
    async restart() { service.close(); service = createFundingSimulations(deps); t.mock.timers.tick(500); await setImmediate() },
    at(offset, fields) {
      const time = due + offset
      t.mock.timers.tick(time - Date.now())
      sockets.at(-1)?.onmessage?.({ data: depth(time, fields) })
    },
  }
}

test('simulation keeps the entire short-side depth history through restart, missing depth and pagination', async t => {
  const env = setup(t)
  env.markets.rate = .005
  const { rows: [row] } = await env.add({ side: 'SHORT', amount: 990, closeAfterMs: 60000 })
  env.at(-2000)
  env.at(-1900, { b: [level(96, 10)], a: [level(97, 5), level(98, 5)] })
  env.at(-1700, { a: [level(100, 1)] })
  await env.restart()
  for (let i = 0; i < 110; i++) env.at(i * 100, { a: [level(103, 30)] })
  const query = '?pnl=' + row.id
  await setImmediate()
  const page = await env.request('GET', query)
  assert.equal(page.status, 200)
  assert.deepEqual([page.high, page.low, page.samples, page.insufficient], [15, -40, 112, 1])
  assert.equal(page.points.length, 100)
  const tail = await env.request('GET', query + '&before=' + page.next)
  assert.deepEqual(page.settlement, tail.settlement)
  assert.equal(page.settlement.books.at(-1).time, due + 5000)
  assert.equal(tail.next, null)
  assert.equal(tail.points.at(-1).event, 'entry')
  assert.equal(tail.points.at(-2).floating, -16)
  assert.equal(tail.points.at(-4).floating, null)
  assert.equal(new Set([...page.points, ...tail.points].map(p => p.seq)).size, page.total)
  assert.equal((await env.request('GET', query + '&before=-2')).status, 400)
  assert.equal((await env.request('GET', '?pnl=99999')).status, 404)
})

for (const rate of [-0.005, 0.005, -0.00499999, 0.00499999]) {
  test('automatic simulation requires absolute funding at least 0.5% for rate ' + rate, async t => {
    const env = setup(t, true)
    env.markets.rate = rate
    const { automatic } = await env.request('GET')
    assert.equal(automatic.minimumPercent, 0.5)
    await env.request('PUT', { ...automatic, minimumPercent: 0 })
    assert.equal(env.db.fundingSimulations.auto().minimumPercent, 0.5)
    env.at(-2000, liquid)
    const { backtest } = await env.request('GET')
    const [run] = backtest
    if (Math.abs(rate) < 0.005) {
      assert.equal(run.state, 'skipped')
      assert.equal(run.entry, undefined)
      assert.equal(backtestSummary(backtest).count, 0)
    } else {
      assert.equal(run.state, 'open')
      assert.equal(run.side, rate < 0 ? 'LONG' : 'SHORT')
      assert.equal(run.entryRate, rate)
    }
  })
}

test('a higher decimal threshold includes an exact match at both selection and entry', async t => {
  const env = setup(t, true)
  env.markets.rate = -0.0055
  await env.request('PUT', { ...defaultSimulation, minimumPercent: 0.55, enabled: true })
  env.at(-2000, liquid)
  assert.equal((await env.request('GET')).backtest[0].state, 'open')
})

test('automatic leverage uses the highest affordable integer for the winning symbol and freezes it at entry', async t => {
  const env = setup(t, true)
  const { automatic, nextSignal: pending } = await env.request('GET')
  assert.equal(pending.loadingLeverage, true)
  assert.equal(automatic.leverageMode, 'max')
  assert.equal(automatic.leverage, undefined)
  const { nextSignal } = await env.request('GET')
  assert.deepEqual([nextSignal.leverage, nextSignal.notional], [10, 10000])
  // 16x fits the second bracket. 17x would cross into the 10x bracket.
  const updated = await env.request('PUT', { ...automatic, amount: 600, leverage: 1 })
  assert.deepEqual([updated.nextSignal.leverage, updated.nextSignal.notional], [16, 9600])
  env.at(-2000, liquid)
  const [opened] = await env.read()
  assert.deepEqual([opened.leverageMode, opened.leverage, opened.margin, opened.notional, opened.entry.quantity],
    ['max', 16, 600, 9600, '96'])
  assert.deepEqual(env.lookups, [symbol])
  await env.request('PUT', { ...automatic, amount: 20 })
  await env.restart()
  env.at(400, { b: [level(100, 200)], a: [level(101, 200)] })
  env.db.fundingLatency.rates(due, [{ symbol, fundingTime: due, fundingRate: '-0.005', markPrice: '100' }])
  const [closed] = await env.read()
  assert.deepEqual([closed.leverage, closed.result.entryMargin, closed.result.withFunding, closed.result.returnWithFunding],
    [16, 600, 28.8, 0.048])
})

test('the background sampler warms public leverage without an open analysis page', async t => {
  const env = setup(t, true)
  t.mock.timers.tick(500)
  await setImmediate()
  assert.deepEqual(env.lookups, [symbol])
  env.at(-2000, liquid)
  const [row] = await env.read()
  assert.deepEqual([row.state, row.leverage, row.notional, row.entry.quantity], ['open', 10, 10000, '100'])
})

test('public leverage is isolated by symbol, refreshed before expiry and never used after expiry', async () => {
  let now = due, failed = false
  const other = 'OTHERUSDT'
  const lookups = []
  const leverage = createSimulationLeverage({
    async fetchBinance(url, options) {
      const { symbol: requested } = JSON.parse(options.body)
      lookups.push(requested)
      if (failed) return new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
      const riskBrackets = requested === other ? [tier(0, 100000, 50)] : publicTiers
      return Response.json({ code: '000000', data: { brackets: [{ symbol: requested, riskBrackets }] } })
    },
  }, () => now)
  const size = name => leverage.size(defaultSimulation, name, now)
  for (const name of [symbol, other, symbol]) leverage.warm(name, now)
  await setImmediate()
  assert.deepEqual(lookups, [symbol, other])
  assert.deepEqual([size(symbol).leverage, size(other).leverage], [10, 50])
  now += 55_000
  failed = true
  leverage.warm(other, now)
  assert.equal(size(other).leverage, 50)
  await setImmediate()
  now += 10_000
  leverage.warm(other, now)
  assert.deepEqual(lookups, [symbol, other, other])
  assert.ok(size(other).reason)
  now += 21_000
  failed = false
  leverage.warm(other, now)
  await setImmediate()
  assert.equal(size(other).leverage, 50)
})

test('fixed notional preserves its size at inclusive caps, changes only margin and rejects excessive size', async t => {
  const env = setup(t, true)
  const { automatic } = await env.request('GET')
  const change = amount => env.request('PUT', { ...automatic, sizingMode: 'notional', amount })
  assert.equal((await change(0.5)).status, 400)
  assert.equal((await change(5000)).nextSignal.leverage, 25)
  assert.equal((await change(5000.01)).nextSignal.leverage, 20)
  assert.match((await change(100001)).nextSignal.reason, /超过.*档位/)
  await change(10000)
  env.at(-2000, liquid)
  const [row] = await env.read()
  assert.deepEqual([row.leverage, row.notional, row.margin, row.entry.quantity], [20, 10000, 500, '100'])
})

test('automatic sizing respects the existing notional ceiling', async t => {
  const env = setup(t, true, [tier(0, 100_000_000, 50)])
  const { automatic } = await env.request('GET')
  const { nextSignal } = await env.request('PUT', { ...automatic, amount: 1_000_000 })
  assert.deepEqual([nextSignal.leverage, nextSignal.notional], [10, 10_000_000])
})

test('missing or inconsistent public tiers skip the sample without inventing 1x or a fill', async t => {
  const env = setup(t, true, [tier(0, 1000, 25), tier(1100, 2000, 10)])
  await env.request('GET')
  const { nextSignal } = await env.request('GET')
  assert.equal(nextSignal.action, 'skip')
  assert.match(nextSignal.reason, /公开杠杆档位/)
  env.at(-2000, liquid)
  await env.restart()
  const [row] = await env.read()
  assert.deepEqual([row.state, row.leverage, row.notional, row.margin, row.entry], ['skipped', null, null, null, undefined])
  assert.match(row.reason, /公开杠杆档位/)
})

test('automatic history uses entry rates, keeps skip reasons and leaves older records accessible', () => {
  const sample = { id: 1, automatic: true, state: 'closed', scheduledAt: due, rate: 0.006, entryRate: 0.005,
    result: { withFunding: 3, withoutFunding: -2 } }
  const rows = [sample, { ...sample, id: 2, entryRate: -0.00499 }, { ...sample, id: 3, automatic: false },
    { ...sample, id: 4, scheduledAt: due - 2 * 86400000, entryRate: -0.005 },
    { id: 5, automatic: true, state: 'skipped', rate: -0.004, scheduledAt: due, reason: '最高绝对费率低于门槛' }]
  const report = { rows, backtest: rows.filter(row => row.automatic) }
  const day = simulationHistory(report, 1, due)
  assert.deepEqual(day.map(row => row.id), [1, 5])
  assert.equal(backtestSummary(day).count, 1)
  assert.equal(backtestSummary(simulationHistory(report, 7, due)).count, 2)
  assert.deepEqual(simulationHistory(report, 0, due), rows)
})

test('old fixed leverage settings migrate without changing pauses, timing, amounts or higher thresholds', async t => {
  const env = setup(t, true)
  const old = { ...defaultSimulation, enabled: false, amount: 333, minimumPercent: 0, closeAfterMs: 220, leverage: 7 }
  env.db.fundingSimulations.setAuto(old)
  await env.restart()
  const { leverage, ...rest } = old
  const migrated = { ...rest, leverageMode: 'max', minimumPercent: 0.5 }
  assert.deepEqual((await env.request('GET')).automatic, migrated)
  assert.deepEqual(env.db.fundingSimulations.auto(), migrated)
  await env.request('PUT', { ...old, minimumPercent: 0.75 })
  await env.restart()
  assert.equal((await env.request('GET')).automatic.minimumPercent, 0.75)
})

test('the automatic floor also applies if the rate drops between selection and first fill', async t => {
  const env = setup(t, true)
  await env.request('GET')
  t.mock.timers.tick(3000)
  await setImmediate()
  env.markets.rate = -0.00499
  env.at(-1965)
  const [run] = (await env.request('GET')).backtest
  assert.equal(run.state, 'skipped')
  assert.match(run.reason, /费率低于设定门槛/)
  assert.equal(run.entry, undefined)
})

test('automatic paper plan is selected once at entry and only settled automatic samples count in backtesting', async t => {
  const env = setup(t, true)
  await env.request('PUT', { ...defaultSimulation, enabled: true, amount: 40 })
  await env.add({ amount: 300 })
  env.at(-3200)
  const before = await env.request('GET')
  assert.equal(before.automatic.enabled, true)
  assert.equal(before.backtest.length, 0)
  env.markets.rate = -0.008
  env.at(-2000, { a: [level(100, 30)] })
  const [open] = (await env.request('GET')).backtest
  assert.deepEqual([open.symbol, open.state, open.side, open.rate, open.candidateCount], [symbol, 'open', 'LONG', -0.008, 1])
  await env.restart()
  env.at(400, { b: [level(100, 20)], a: [level(101, 10)] })
  const pending = await env.request('GET')
  assert.equal(pending.rows.length, 2)
  assert.equal(pending.backtest.length, 1)
  assert.equal(pending.backtest[0].state, 'closed')
  assert.equal(backtestSummary(pending.backtest).count, 0)
  env.db.fundingLatency.rates(due, [{ symbol, fundingTime: due, fundingRate: '-0.007', markPrice: '100' }])
  const { backtest } = await env.request('GET')
  assert.deepEqual(backtestSummary(backtest), { count: 1, wins: 1, incomplete: 0, withFunding: 5, withoutFunding: -2 })
})

test('automatic pause, parameter changes, threshold misses and restart persist independently of single plans', async t => {
  const env = setup(t, true)
  const { automatic } = await env.request('GET')
  assert.equal((await env.request('PUT', { ...automatic, enabled: 'no' })).status, 400)
  await env.request('PUT', { ...automatic, enabled: false })
  await env.restart()
  assert.equal((await env.request('GET')).automatic.enabled, false)
  assert.equal(env.sockets.length, 0)
  await env.request('PUT', { ...automatic, amount: 25, leverage: 3, minimumPercent: 0.9 })
  assert.match((await env.request('GET')).nextSignal.reason, /0.9% 门槛/)
  env.at(-2000)
  await env.restart()
  const { backtest } = await env.request('GET')
  assert.equal(backtest.length, 1)
  assert.deepEqual([backtest[0].state, backtest[0].amount, backtest[0].leverage, backtest[0].notional], ['skipped', 25, null, null])
  assert.match(backtest[0].reason, /门槛/)
  assert.equal(backtestSummary(backtest).incomplete, 1)
})

test('entry assessment remains frozen after a restart, post-exit depth stays out of realized P&L', async t => {
  const env = setup(t, true)
  const { automatic, nextSignal } = await env.request('GET')
  assert.equal(nextSignal.action, 'watch')
  await env.request('PUT', { ...automatic, sizingMode: 'notional', closeAfterMs: 100 })
  env.at(-2000, { a: [level(100, 20)] })
  env.at(100)
  for (const ms of [200, 250, 300, 350, 400]) env.at(ms, { b: [level(120, 20)], a: [level(121, 10)] })
  await setImmediate()
  env.db.fundingLatency.rates(due, [{ symbol, fundingTime: due, fundingRate: '-0.005', markPrice: '100' }])
  await env.restart()
  const report = await env.request('GET')
  const [row] = simulationHistory(report, 30, due)
  assert.equal(row.signal.action, 'skip')
  assert.match(row.signal.reason, /盘口价差/)
  assert.equal(row.result.pricePnl, -10)
  assert.equal(row.pnl.last.remaining, '0')
  assert.equal(row.pnl.high, -10)
  assert.deepEqual(row.books.map(b => b.time - due), [100, 200, 250, 300, 350, 400])
  assert.equal(strategyResults([row]).skippedNet, row.result.withFunding)
  const r = compareExits([row], () => 301)
  assert.equal(r.atMedian.median, 350)
  assert.equal(r.atMedian.withFunding, 202.8)
  assert.equal(r.atMedian.without, 197.8)
  assert.equal(r.atMedian.breakEven, 0)
  assert.deepEqual(r.results.map(item => item.early), [1, 1, 1, 0, 0, 0])
  assert.equal((await env.request('GET', '?pnl=' + row.id)).points[0].event, 'exit')
})

test('shared depth feed follows each closed simulation for five seconds from settlement', async t => {
  const env = setup(t)
  await env.add({ closeAfterMs: 100 })
  await env.add({ closeAfterMs: 500 })
  for (const ms of [-2000, 100, 500, 990, 2000, 5000, 5001]) env.at(ms, liquid)
  await setImmediate()
  for (const row of await env.read()) {
    const { settlement, points, last } = await env.request('GET', '?pnl=' + row.id)
    assert.equal(last.remaining, '0')
    assert.equal(points[0].time, due + row.closeAfterMs)
    assert.equal(settlement.exit.time, points[0].time)
    assert.deepEqual(settlement.continuation.map(b => b.time - due),
      row.closeAfterMs === 100 ? [500, 990, 2000, 5000] : [990, 2000, 5000])
  }
  t.mock.timers.tick(1000)
  assert.equal(env.sockets[0].readyState, 3)
})

test('exit replay pairs only complete observations, respects short turnover, gaps and the first depth failure', () => {
  const row = { side: 'SHORT', scheduledAt: due, feePercent: 0.05, slippagePercent: 0.05, entry: { value: '1000' },
    result: { withFunding: -1, funding: 9 }, books: [200, 280, 340, 430].map(ms => ({ time: due + ms, floating: -10 })) }
  const missing = { ...row, books: row.books.slice(0, 3) }
  const insufficient = { ...row, books: [row.books[0], { time: due + 250, floating: null }, ...row.books.slice(1)] }
  const delayed = { ...row, books: [{ time: due + 401, floating: 100 }] }
  const result = compareExits([row, missing, insufficient, delayed], () => 325)
  assert.deepEqual([result.count, result.excluded, result.atMedian.median], [1, 3, 340])
  assert.equal(result.atMedian.withFunding, -3.01)
  assert.equal(result.atMedian.without, -12.01)
  assert.ok(result.atMedian.breakEven > 1)
  assert.equal(compareExits([row], () => null).results.length, 5)
  assert.equal(compareExits([row], () => 450).results.length, 0)
})

test('strategy candidates require earlier matching observations, positive mean and median and sufficient fee coverage', () => {
  const current = { ...plan, notional: 1000, openAt: due - 2000, rate: -0.005, minimumPercent: 0.5 }
  const earlier = Array.from({ length: 5 }, (_, i) => ({ ...current, state: 'closed', automatic: true, entryRate: -0.007,
    scheduledAt: due - (i + 1) * 3600000, entry: { value: '1000' }, exit: { time: due - 3000 },
    result: { withFunding: 3, withoutFunding: -4, fundingAt: due - 3400 } }))
  const mismatch = [{ side: 'SHORT' }, { notional: 250 }, { openBeforeMs: 50 }, { automatic: false },
    { entryRate: 0.004 }, { scheduledAt: due }, { exit: { time: due } }, { state: 'open' }, { symbol: 'OTHERUSDT' }]
  const insufficient = [...earlier.slice(0, 4), ...mismatch.map(p => ({ ...earlier[0], ...p }))]
  assert.equal(fundingSignal(current, insufficient).action, 'watch')
  assert.equal(fundingSignal(current, earlier).action, 'candidate')
  assert.equal(fundingSignal({ ...current, rate: -0.003 }, earlier).action, 'skip')
  earlier[0].result.withFunding = -20
  assert.equal(fundingSignal(current, earlier).action, 'skip')
  earlier.forEach((row, i) => { row.result.withFunding = i < 3 ? -1 : 15 })
  assert.equal(fundingSignal(current, earlier).action, 'skip')
})

test('a suspended timer crossing the hour leaves a missed automatic sample instead of inventing an entry', async t => {
  const env = setup(t, true)
  const { automatic } = await env.request('GET')
  await env.request('PUT', { ...automatic, openBeforeMs: 1 })
  env.at(5)
  const { backtest } = await env.request('GET')
  assert.equal(backtest.length, 1)
  assert.equal(backtest[0].state, 'skipped')
  assert.match(backtest[0].reason, /错过/)
  assert.ok(!backtest[0].entry)
})

test('simulation scanner only considers fresh Binance USDT markets and shows signed net after both sides', () => {
  const data = { rows: [quote, { ...quote, platform: 'okx' }, { ...quote, platform: 'hyperliquid' },
    { ...quote, symbol: 'ABCUSDC' }], feeds: { binance: { stale: false, updatedAt: due - 1000 } } }
  assert.deepEqual(simulationMarkets(data, due - 500), [quote])
  assert.deepEqual(simulationMarkets(data, due), [])
  data.feeds.binance.stale = true
  assert.deepEqual(simulationMarkets(data, due - 500), [])
  const e = estimateSimulation(quote, defaultSimulation)
  assert.deepEqual([e.openAt, e.closeAt, e.funding, e.costs, e.net], [due - 2000, due + 400, 5, 2, 3])
  assert.equal(estimateSimulation({ ...quote, rate: .001 }, defaultSimulation).plan.side, 'SHORT')
  assert.equal(settingsError({ ...defaultSimulation, closeAfterMs: 0 }), '')
  assert.ok(settingsError({ ...defaultSimulation, openBeforeMs: 0.1 }))
})

test('funding leverage slider follows contract, account and order brackets independently of the current multiple', () => {
  const info = { leverage: 7, symbolMaxLeverage: 50, maxLeverage: 50, exposure: '0',
    brackets: [{ cap: '1000', leverage: 50 }, { cap: '20000', leverage: 10 }] }
  const limit = (amount, sizingMode = 'margin', overrides = {}) =>
    fundingLeverageLimit({ ...info, ...overrides }, { ...defaultSimulation, amount, sizingMode })
  assert.equal(limit(0), 50)
  assert.equal(limit(20), 50)
  assert.equal(limit(25), 40)
  assert.equal(limit(110), 10)
  assert.equal(limit(1000, 'notional'), 50)
  assert.equal(limit(1000.01, 'notional'), 10)
  assert.equal(limit(20001, 'notional'), 0)
  assert.equal(limit(0, 'margin', { maxLeverage: 10, exposure: '2000' }), 10)
  assert.equal(limit(20, 'margin', { exposure: '0.01' }), 49)
  assert.equal(limit(500, 'notional', { maxLeverage: null, exposure: null, symbolMaxLeverage: 25 }), 25)
})

test('rotating live estimates use account tiers, respect the size cap and never use the previous multiple', () => {
  const account = { symbolMaxLeverage: 75, maxLeverage: 75, exposure: '0',
    brackets: [{ cap: '1000', leverage: 75 }, { cap: '30000000', leverage: 10 }] }
  const settings = { ...defaultSimulation, amount: 25, leverage: 20 }
  assert.equal(fundingLeverageLimit(account, settings, true), 40)
  assert.equal(fundingLeverageLimit(account, { ...settings, amount: 2000000 }, true), 5)
  assert.equal(fundingLeverageLimit(account, { ...settings, sizingMode: 'notional', amount: 1200 }, true), 10)
  assert.equal(fundingLeverageLimit({ ...account, exposure: '20' }, settings, true), 0)
  assert.equal(fundingLeverageLimit({ ...account, exposure: null, maxLeverage: null }, settings, true), null)
})

test('leverage sizes the full position once, with fixed notional affecting only margin and ROI', async t => {
  const sized = { ...defaultSimulation, amount: 100, leverage: 10 }
  const estimate = estimateSimulation(quote, sized)
  assert.deepEqual([estimate.notional, estimate.margin, estimate.funding, estimate.costs, estimate.net, estimate.marginReturn],
    [1000, 100, 5, 2, 3, 0.03])
  const fixed = estimateSimulation(quote, { ...sized, sizingMode: 'notional', amount: 1000, leverage: 20 })
  assert.deepEqual([fixed.notional, fixed.margin, fixed.net, fixed.marginReturn], [1000, 50, 3, 0.06])
  const env = setup(t)
  const { rows } = await env.add({ ...sized, notional: 9_999_999, margin: 1 })
  assert.deepEqual([rows[0].notional, rows[0].margin], [1000, 100])
  await env.add(fixed.plan)
  await env.restart()
  env.at(-2000, { a: [level(100, 30)] })
  env.at(400, { b: [level(100, 20)], a: [level(101, 10)] })
  env.db.fundingLatency.rates(due, [{ symbol, fundingTime: due, fundingRate: '-0.005', markPrice: '100' }])
  const history = await env.read()
  assert.deepEqual(history.map(run => [run.sizingMode, run.leverage, run.result.entryMargin, run.entry.quantity,
    run.result.withFunding, run.result.returnWithFunding, run.result.returnWithoutFunding]),
  [['notional', 20, 50, '10', 3, 0.06, -0.04], ['margin', 10, 100, '10', 3, 0.03, -0.02]])
})

test('long simulation waits for each exchange timestamp, consumes multiple levels, joins only the matching published rate', async t => {
  const env = setup(t)
  assert.equal((await env.add()).status, 200)
  env.at(-2001)
  assert.equal((await env.read())[0].state, 'waiting')
  env.at(-1950)
  let [row] = await env.read()
  assert.equal(row.state, 'open', row.reason)
  assert.equal(row.entry.price, '100.6')
  assert.equal(row.entry.quantity, '10')
  assert.equal(row.entry.delayMs, 50)
  assert.equal((await env.cancel(row.id)).status, 409)
  env.at(399)
  assert.equal((await env.read())[0].state, 'open')
  env.at(425, { b: [level(102, 10)], a: [level(103, 20)] })
  ;[row] = await env.read()
  assert.equal(row.exit.price, '102')
  assert.equal(row.exit.delayMs, 25)
  assert.equal(row.result.pricePnl, 14)
  const detail = await env.request('GET', '?pnl=' + row.id)
  assert.deepEqual(detail.points.map(p => p.event), ['exit', 'book', 'book', 'book', 'entry'])
  assert.deepEqual([detail.low, detail.high, detail.last.realized], [-16, 14, 14])
  assert.equal(row.result.withoutFunding, 11.974)
  assert.equal(row.result.withFunding, null)
  const rate = { symbol, fundingTime: due + 1, fundingRate: '-0.004', markPrice: '101' }
  env.db.fundingLatency.rates(due, [{ ...rate, symbol: 'XYZUSDT' }, { ...rate, markPrice: undefined }])
  assert.equal((await env.read())[0].result.withFunding, null)
  const { settlement } = await env.request('GET', '?pnl=' + row.id)
  assert.equal(settlement.fundingAt, due + 1)
  assert.equal(settlement.incomeTimes, null)
  env.db.fundingLatency.rates(due, [rate])
  ;[row] = await env.read()
  assert.equal(row.result.funding, 4.04)
  assert.equal(row.result.withFunding, 16.014)
  assert.equal(row.result.withoutFunding, 11.974)
})

test('short plans share a stream, support zero delay, and never assume the final funding direction', async t => {
  const env = setup(t)
  env.markets.rate = 0.005
  const params = { side: 'SHORT', openBeforeMs: 500, closeAfterMs: 0, amount: 990 }
  await env.add(params)
  assert.equal((await env.add(params)).status, 409)
  await env.add({ ...params, closeAfterMs: 250 })
  assert.equal(env.sockets.length, 1)
  env.at(-500)
  env.at(0)
  assert.deepEqual((await env.read()).map(r => r.state), ['open', 'closed'])
  env.at(250)
  env.db.fundingLatency.rates(due, [{ symbol, fundingTime: due, fundingRate: '-0.001', markPrice: '100' }])
  for (const row of await env.read()) {
    assert.equal(row.entry.price, '99')
    assert.equal(row.exit.price, '100.6')
    assert.equal(row.result.funding, -1)
    assert.equal(row.result.pricePnl, -16)
  }
})

test('late or invalid plans cannot trigger, pending plans can be cancelled, restart restores armed times', async t => {
  const env = setup(t)
  for (const invalid of [{ side: 'SHORT' }, { openBeforeMs: 5001 }, { closeAfterMs: -1 }, { amount: 0 },
    { leverage: 0 }, { leverage: 151 }, { leverage: 1.5 }, { sizingMode: 'shares' }, { amount: 1000000, leverage: 20 },
    { feePercent: -1 }, { minimumPercent: 0.6 }, { scheduledAt: due + 3600000 }, { symbol: 'ABC-USDT-SWAP' }]) {
    assert.ok((await env.add(invalid)).status >= 400)
  }
  const { rows } = await env.add()
  assert.equal((await env.cancel(rows[0].id)).rows[0].state, 'cancelled')
  await env.add()
  await env.restart()
  env.at(-2000)
  assert.equal((await env.read())[0].state, 'open')
  await env.restart()
  env.at(400)
  assert.equal((await env.read())[0].state, 'closed')
})

test('direction changes, insufficient depth, missing quotes or missed deadlines cannot generate artificial wins', async t => {
  const env = setup(t)
  for (const ms of [3000, 2500, 2000, 1500, 500]) await env.add({ openBeforeMs: ms })
  env.markets.rate = 0.01
  env.at(-3000)
  env.markets.rate = -0.002
  env.at(-2500, { a: [level(100, 1)] })
  env.markets.time = due - 12000
  env.at(-2000)
  delete env.markets.time
  env.at(-1500)
  env.at(1)
  env.at(425, { b: [level(99, 1)] })
  const rows = await env.read()
  assert.equal(rows.filter(r => r.state === 'skipped').length, 4)
  assert.equal(rows.find(r => r.state === 'incomplete').entry.price, '100.6')
  assert.ok(rows.every(r => r.reason && !r.result))
})

test('stale, crossed, wrong-market and unsorted depth cannot be used, timeout expires without a fill', async t => {
  const env = setup(t)
  assert.ok(!parseFundingBook(depth(due - 3000), symbol, due))
  for (const invalid of [{ s: 'BTCUSDT' }, { a: [level(99, 1)] }, { b: [level(91, 2), level(92, 3)] }]) {
    assert.ok(!parseFundingBook(depth(due, invalid), symbol, due))
  }
  await env.add()
  t.mock.timers.tick(8000)
  assert.equal((await env.read())[0].state, 'skipped')
  assert.equal(env.sockets[0].readyState, 3)
})
