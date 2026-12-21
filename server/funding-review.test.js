import assert from 'node:assert/strict'
import test from 'node:test'
import { createTradeArchive, entryWindow, exitWindow } from './funding-review.js'
import { entrySummary, exitSummary, pricePosition, roundTotals } from '../src/funding-review.ts'
import { settlementChart } from '../src/funding-pnl.ts'
import { formatTradeTime, formatTradeTimeMs } from '../src/trades.ts'

const at = 1_800_000_000_000
const round = { id: 'test', symbol: 'TESTUSDT', scheduledAt: at, openBeforeMs: 3000, closeAfterMs: 220,
  channel: 'rest', side: 'LONG', entryLag: 80, exitMs: 316, entryPrice: 100, notional: 1000,
  gross: -4, fee: 1, funding: 6, net: 1 }
const tick = (ms, price, m = false) => ({ T: at + ms, p: String(price), m })

test('entry comparisons respect side, fill lag, the 250 ms limit and settlement', () => {
  const trades = [tick(-5000, 99), tick(-4921, 95), tick(-4920, 101, true), tick(-4919, 100),
    tick(-3670, 97), tick(-2669, 92), tick(-1, 110)]
  const buy = entryWindow(round, trades)
  assert.deepEqual(buy, { low: 92, high: 110, prices: { 5000: 100, 4000: 97 } })
  const sell = entryWindow({ ...round, side: 'SHORT' }, trades)
  assert.deepEqual(sell.prices, { 5000: 101 })
  assert.equal(pricePosition({ ...round, archive: buy }), 8 / 18)
  assert.equal(pricePosition({ ...round, archive: buy, entryPrice: 111 }), null)
  assert.equal(pricePosition({ ...round, archive: buy, openBeforeMs: 6000 }), null)
  assert.equal(pricePosition({ ...round, archive: { low: 100, high: 100 } }), null)
  assert.throws(() => entryWindow(round, [...trades, tick(0, 99)]))
  assert.throws(() => entryWindow(round, [tick(-1, 10), tick(-2, 20)]))
  assert.throws(() => entryWindow(round, [tick(-1000, 'NaN')]))
})

test('only the same complete cohorts can win, and the short side benefits from a higher sale', () => {
  const prices = { 5000: 100, 4000: 99, 3000: 100, 2000: 100, 1000: 102, 500: 101 }
  const long = { ...round, archive: { low: 97, high: 101, prices } }
  const short = { ...round, side: 'SHORT', archive: { low: 99, high: 103, prices: { ...prices, 4000: 102 } } }
  const incomplete = { ...round, archive: { prices: { 1000: 1 } } }
  assert.equal(entrySummary([long, short, incomplete]).best, undefined)
  const paired = entrySummary([long, long, short, incomplete])
  assert.deepEqual([paired.highBuys, paired.lowSells, paired.located], [2, 1, 3])
  assert.equal(paired.count, 3)
  assert.deepEqual(paired.best, { ms: 4000, better: 3, delta: 4 / 3 })
  assert.equal(entrySummary([short, short, short]).best, undefined)
  assert.equal(entrySummary([round]).best, undefined)
})

test('exit rankings require two eligible groups and match routes, notional, profit and positive bills separately', () => {
  const other = { ...round, closeAfterMs: 250, net: 2, notional: 4000, funding: 0 }
  const ws = { ...other, channel: 'ws', net: 100 }
  assert.equal(exitSummary([round, round, round, other, other, ws]).best, undefined)
  assert.equal(exitSummary([round, round, round, { ...round, channel: 'ws' },
    { ...round, channel: 'ws' }, { ...round, channel: 'ws' }]).best, undefined)
  const report = exitSummary([round, round, { ...round, exitMs: 700 }, other, other, other, ws])
  assert.equal(report.comparisons.length, 3)
  assert.equal(report.best.ms, 220)
  assert.equal(report.best.median, 316)
  assert.equal(report.best.netPercent, .1)
  const totals = roundTotals([{ ...round, net: -2 }, other, other])
  assert.deepEqual([totals.paid, totals.wins, totals.losses, totals.net], [1, 2, 1, 2])
})

test('old round estimate uses opposing taker prints strictly after the exit and through second five', () => {
  const trades = [tick(317, 101), tick(318, 105, true), tick(318, 103, true), tick(5000, 94, true)]
  assert.deepEqual(exitWindow(round, trades).map(b => [b.time - at, b.floating]), [[318, 30], [5000, -60]])
  assert.deepEqual(exitWindow({ ...round, side: 'SHORT' }, trades).map(b => b.floating), [-10])
  for (const ms of [316, 5001]) assert.throws(() => exitWindow(round, [tick(ms, 100)]))
})

test('archive deduplicates public reads, stops during execution, and rejects incomplete ranges', async () => {
  let calls = 0, busy = true
  const service = createTradeArchive({ fetchBinance: async (url, options) => {
    calls++
    assert.equal(url.pathname, '/fapi/v1/aggTrades')
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.has('X-MBX-APIKEY'), false)
    return Response.json([tick(-410, 105)])
  } }, () => busy)
  await assert.rejects(service.load(round), { status: 429 })
  assert.equal(calls, 0)
  busy = false
  await Promise.all([service.load(round), service.load(round)])
  await service.load(round)
  assert.equal(calls, 1)
  assert.equal(service.cached(round.id).prices[500], 105)
  const dense = createTradeArchive({ fetchBinance: async () => Response.json(Array(1000).fill(tick(-3000, 100))) }, () => false)
  await assert.rejects(dense.load(round), { status: 409 })
  assert.equal(dense.cached(round.id), undefined)
})

test('settlement plot separates the actual close, breaks missing depth, and groups only later seconds', () => {
  const book = (ms, floating, realized = 0) => ({ time: at + ms, floating, realized })
  const chart = settlementChart(at, { books: [book(-200, 1), book(50, null), book(150, -2, 1)],
    exit: { time: at + 316, realized: -7 },
    continuation: [book(390, 2), book(491, 5), book(1000, 1), book(1100, -3), book(1950, -1), book(5000, 2)] })
  assert.deepEqual([chart.high, chart.low], [5, -7])
  assert.equal(chart.lines[0].dots[1].value, -1)
  assert.equal(chart.lines[0].dots[1].move, true)
  assert.ok(chart.marker.x > chart.lines[0].dots[1].x && chart.marker.x < chart.lines[1].dots[0].x)
  assert.deepEqual(chart.lines[1].dots.map(d => d.ms), [390, 491, 1000, 1950, 5000])
  const range = chart.lines[1].dots[3].range
  assert.deepEqual([range.min, range.max], [-3, -1])
  assert.equal(chart.ticks.at(-1).label, '5 秒')
  assert.equal(chart.lines[1].dots.at(-1).move, true)
})

test('settlement timestamps stay relative to the schedule, including across Shanghai midnight', () => {
  const start = Date.parse('2026-12-17T16:00:00Z')
  assert.equal(formatTradeTime(start), '2026-12-18 00:00:00')
  assert.equal(formatTradeTimeMs(start), '2026-12-18 00:00:00.000')
  assert.equal(formatTradeTimeMs(start + 2), '2026-12-18 00:00:00.002')
  assert.equal(formatTradeTimeMs(start - 1), '2026-12-17 23:59:59.999')
  const data = { books: [], continuation: [], exit: { time: start + 396, realized: -1 },
    fundingAt: start + 2, incomeTimes: [start + 306, start + 5000, start + 5001] }
  for (const width of [320, 900]) {
    const chart = settlementChart(start, data, width)
    const x = ms => chart.start + ms * (chart.one - chart.start) / 1000
    const zero = chart.ticks.find(t => !t.ms)
    assert.equal(zero.x, chart.start)
    assert.match(zero.label, /0 ms/)
    assert.equal(chart.fundingX, x(2))
    assert.deepEqual(chart.incomeXs, [x(306), chart.right])
    assert.equal(chart.marker.x, x(396))
    const missing = settlementChart(start, { ...data, fundingAt: null, incomeTimes: null }, width)
    assert.equal(missing.fundingX, undefined)
    assert.deepEqual(missing.incomeXs, [])
  }
})
