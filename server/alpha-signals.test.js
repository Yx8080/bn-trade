import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { alphaVolume, chainFlow, createIndicatorReader, currentDailyMoves, hour, hourlyIndicators, openInterest } from './alpha-indicators.js'
import { alphaMetrics, assessAlpha, primaryContract } from './alpha-signals.js'
import { createAlphaSignalStore } from './alpha-signal-store.js'
import { createAlphaMonitor } from './alpha-monitor.js'
import { replayAlpha, settleAlpha } from './alpha-replay.js'
import { readExtremes } from './alpha-extremes.js'
import { breakoutEntry } from './alpha-entry.js'
import { breakoutState, capBucket, opportunity, remainingCheck, reviewStats } from '../src/alpha.ts'

const t = Date.UTC(2026, 9, 15)
const minute = 60_000
const row = { alphaId: 'ALPHA_8', symbol: 'TEST', marketCap: 30_000_000, change24h: 7, price: 0.0001,
  multiplier: 1_000_000, alphaPair: 'ALPHA_8USDT', contracts: [
    { symbol: 'TESTUSDC', quoteAsset: 'USDC', price: 99 }, { symbol: 'TESTUSDT', quoteAsset: 'USDT', price: 100 },
  ] }
const metrics = { symbol: 'TESTUSDT', barAt: t, price: 100, high24: 110, change4h: 2, oiChange: 20, upDays: 7,
  change7d: 90, rate: -2, nextAt: t + hour, interval: 1, ratio: 2.4, buy4h: 52, buy1h: 44, position: 80 }
const low = { ...metrics, change7d: 5, rate: 0, position: 30, buy4h: 56 }
const hourly = (n, price = () => 100) => Array.from({ length: n }, (_, i) => {
  const time = t - (n - i) * hour, p = price(i)
  return [time, p, p + 1, p - 1, p, 1, time + hour - 1, 100]
})
const candles = (start, length) => Array.from({ length }, (_, i) => {
  const time = start + i * minute
  return [time, 100, 102, 97, 99, 0, time + minute - 1]
})
function database(ctx) {
  const db = new DatabaseSync(':memory:')
  ctx.after(() => db.close())
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'))
  return createAlphaSignalStore(db)
}

test('Alpha trend uses closed hours, consecutive 24h gains and no gap bridging', () => {
  const bars = hourly(169, i => 100 + i)
  bars.push([t, 100, 500, 30, 500, 0, t + hour - 1, 1])
  const m = hourlyIndicators(bars, t)
  assert.equal(m.upDays, 7)
  assert.equal(m.streak, 7)
  assert.ok(Math.abs(m.change7d - 168) < 1e-9)
  assert.equal(m.change4h, (268 / 264 - 1) * 100)
  assert.equal(m.change1h, (268 / 267 - 1) * 100)
  assert.equal(m.high24, 269)
  bars.splice(-4, 1)
  assert.equal(hourlyIndicators(bars, t).change4h, null)
  assert.equal(hourlyIndicators(bars, t).upDays, null)
  assert.throws(() => hourlyIndicators(bars.slice(0, -2), t))
})

test('Alpha breakout and breakdown require separate closes and a retest', () => {
  const bars = hourly(169)
  bars.at(-2).splice(1, 4, 100, 104, 99, 103)
  bars.at(-1).splice(1, 4, 103, 105, 101, 102)
  const breakout = hourlyIndicators(bars, t).breakout
  assert.deepEqual(breakout, { at: t - hour, level: 101 })
  const m = { ...low, price: 102, ratio: 3, breakout }
  assert.equal(assessAlpha(row, m, null, t).kind, 'breakout')
  assert.equal(assessAlpha(row, { ...m, price: 100 }, null, t).kind, 'base')
  bars.at(-1)[3] = 99
  bars.at(-1)[4] = 100
  assert.equal(hourlyIndicators(bars, t).breakout, null)
  bars.at(-2).splice(1, 4, 100, 101, 96, 97)
  bars.at(-1).splice(1, 4, 97, 99, 95, 98)
  assert.deepEqual(hourlyIndicators(bars, t).breakdown, { at: t - hour, level: 99 })
  bars.at(-1)[4] = 99
  assert.equal(hourlyIndicators(bars, t).breakdown, null)
})

test('突破要独立收盘和回踩，区分盘中刺穿、收回、跌破和三小时超时', () => {
  const bars = hourly(169)
  bars.at(-1)[2] = 105
  assert.equal(hourlyIndicators(bars, t).breakoutProof, null)
  bars.at(-1)[4] = 103
  const result = () => hourlyIndicators(bars, t)
  assert.equal(result().breakout, null)
  assert.equal(result().breakoutProof.phase, 'waiting')
  function append(bar) {
    bars.shift()
    bars.push(hourly(1)[0])
    bars.forEach((item, i) => { item[0] = t - (bars.length - i) * hour; item[6] = item[0] + hour - 1 })
    bars.at(-1).splice(1, 4, ...bar)
  }
  append([103, 104, 102.02, 103])
  assert.equal(result().breakoutProof.phase, 'waiting')
  append([103, 104, 99, 101])
  const tested = result()
  assert.equal(tested.breakoutProof.phase, 'held')
  assert.equal(tested.breakoutProof.level, 101)
  assert.equal(tested.breakoutProof.close, 103)
  assert.deepEqual(tested.breakoutProof.retest, { at: t, low: 99, close: 101 })
  assert.equal(breakoutState({ ...tested, barAt: t, price: 100.99 }), '现价低于前高')
  append([101, 104, 99, 100])
  assert.equal(result().breakoutProof.phase, 'failed')
  assert.equal(result().breakoutProof.lost.close, 100)
  assert.equal(result().breakout, null)
  for (const k of bars.slice(-3)) k.splice(1, 4, 103, 104, 102.02, 103)
  assert.equal(result().breakoutProof.phase, 'expired')
  bars.at(-1)[3] = 101 * 1.01
  assert.equal(result().breakoutProof.phase, 'held')
  append([103, 104, 100, 103])
  assert.equal(result().breakout, null)
})

test('机会只列必要条件达标且仅差一项的候选，同一币种优先显示已触发信号或风险', () => {
  const make = (m, target = row, warning = null) => ({ ...m, checks: assessAlpha(target, m, warning, t).checks })
  const near = make({ ...low, oiChange: 10 })
  assert.equal(opportunity(near).kind, 'base')
  assert.equal(opportunity(near).status, 'pending')
  assert.equal(opportunity({ ...near, fresh: false }), undefined)
  assert.equal(opportunity(make({ ...low, position: 60, ratio: 3 })), undefined)
  assert.equal(opportunity(make({ ...low, buy4h: null })), undefined)
  assert.equal(opportunity(make({ ...low, ratio: 3 }, { ...row, marketCap: 80_000_000 })), undefined)
  const both = make({ ...low, oiChange: 10, breakout: { at: t - hour, level: 98 } })
  assert.equal(opportunity(both).kind, 'breakout')
  assert.equal(opportunity({ ...both, active: { kind: 'base', price: 100 } }).kind, 'base')
  const risk = { ...make(metrics), active: { kind: 'risk' } }
  assert.equal(opportunity(risk).status, 'warning')
  const warning = { at: t - 2 * hour, peak: 110, lowRate: -2 }
  const following = make({ ...metrics, rate: -0.6 }, row, warning)
  assert.equal(opportunity(following).kind, 'short')
  assert.equal(opportunity(following).status, 'pending')
  assert.equal(opportunity(make({ ...metrics, rate: -0.6, ratio: 0.6 }, row, warning)).status, 'warning')
  assert.equal(opportunity(make({ ...metrics, rate: -0.6 }, row, { ...warning, invalid: true })), undefined)
})

test('突破复盘冻结触发时的前高、回踩明细和流通市值，历史缺失单独归类', ctx => {
  const db = database(ctx)
  const bars = hourly(169)
  bars.at(-2).splice(1, 4, 100, 104, 99, 103)
  bars.at(-1).splice(1, 4, 103, 105, 101, 102)
  const m = { ...low, ...hourlyIndicators(bars, t), price: 102, ratio: 3 }
  const state = {}
  db.batch(() => db.observe(row, m, state, t))
  db.batch(() => db.observe({ ...row, marketCap: 55_000_000 }, { ...m, ratio: 2, position: 45 }, state, t + minute))
  const event = db.list()[0]
  assert.equal(event.kind, 'breakout')
  assert.equal(event.marketCap, row.marketCap)
  assert.deepEqual(event.breakoutProof, m.breakoutProof)
  assert.equal(event.endedAt, null)
  assert.match(state.active.weakReason, /量比/)
  assert.deepEqual([undefined, null, 500_000, 10_000_000, 50_000_000, 100_000_000].map(capBucket),
    ['unknown', 'unknown', 'micro', 'small', 'mid', 'large'])
})

test('Alpha 4h relative volume, chain flows and OI use different sources and reject missing values', () => {
  const bars = hourly(172)
  for (const bar of bars.slice(-4)) bar[7] = 300
  bars[0][7] = 200_000
  assert.deepEqual(alphaVolume(bars, t), { at: t, ratio: 3, volume4h: 1200, dailyMoves: null })
  assert.equal(alphaVolume(bars.slice(1), t).ratio, null)
  for (const bar of bars.slice(0, -4)) bar[7] = 0
  assert.equal(alphaVolume(bars, t).ratio, null)
  bars.at(-1)[7] = null
  assert.throws(() => alphaVolume(bars, t))
  const flow = chainFlow({ volume4hBuy: '60', volume4hSell: '40', volume1hBuy: 0, volume1hSell: 0 }, t)
  assert.deepEqual(flow, { at: t, buy1h: null, buy4h: 60 })
  assert.equal(chainFlow({ volume1hBuy: 10 }, t).buy1h, null)
  const oi = [{ timestamp: t - 4 * hour, sumOpenInterest: 100, sumOpenInterestValue: 300 },
    { timestamp: t, sumOpenInterest: 125, sumOpenInterestValue: 200 }]
  assert.equal(openInterest(oi, t).change, 25)
  assert.equal(openInterest(oi.slice(1), t).change, null)
  assert.throws(() => openInterest(oi, t + hour))
})

test('Alpha 单日极值只比较北京时间前七天各自的开盘和收盘，忽略盘中波动和今天', () => {
  const bars = hourly(192)
  const through = t - 8 * hour
  const from = through - 168 * hour
  const candle = (time, ...values) => bars.find(bar => bar[0] === time).splice(1, 4, ...values)
  candle(from - hour, 100, 500, 50, 500)
  candle(from, 80, 100, 80, 100)
  candle(from + 32 * hour, 100, 999, 1, 100)
  candle(through - hour, 100, 100, 75, 75)
  candle(through, 25, 100, 25, 100)
  candle(t - hour, 100, 101, 5, 5)
  const result = alphaVolume(bars, t)
  assert.deepEqual(result.dailyMoves, { from, through,
    rise: { time: from, open: 80, close: 100, change: 25 },
    fall: { time: through - 24 * hour, open: 100, close: 75, change: -25 } })
  assert.equal(result.ratio, 1)
  assert.equal(alphaVolume(bars.slice(17), t).dailyMoves, null)
  bars.splice(26, 1)
  assert.equal(alphaVolume(bars, t).dailyMoves, null)
})

test('Alpha 单日涨跌区分全涨、全跌和全平，幅度相同时展示最近日期', () => {
  const through = t - 8 * hour
  for (const close of [100, 125, 75]) {
    const bars = hourly(176).slice(0, 168)
    for (let i = 23; i < bars.length; i += 24) bars[i].splice(1, 4, 100, 125, 75, close)
    const { rise, fall } = alphaVolume(bars, through).dailyMoves
    const last = { time: through - 24 * hour, open: 100, close, change: close - 100 }
    assert.deepEqual(rise, close > 100 ? last : null)
    assert.deepEqual(fall, close < 100 ? last : null)
  }
})

test('Alpha 复用主交易对小时线更新旧缓存，跨日或交易对不符时隐藏日统计', async () => {
  const calls = []
  const reader = createIndicatorReader({ fetchBinance: async url => {
    if (url.pathname.endsWith('/openInterestHist')) {
      return Response.json([{ timestamp: t, sumOpenInterest: 100 }])
    }
    calls.push(url)
    return Response.json({ code: '000000', data: hourly(Number(url.searchParams.get('limit'))) })
  } }, new AbortController().signal, () => t)
  const cached = { daily: { at: t }, hourly: { at: t, low24: 99 }, volume: { at: t, pair: row.alphaPair } }
  const first = await reader.collect(row, 'TESTUSDT', cached)
  const second = await reader.collect(row, 'TESTUSDT', first)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].pathname, '/bapi/defi/v1/public/alpha-trade/klines')
  assert.equal(calls[0].searchParams.get('symbol'), row.alphaPair)
  assert.equal(calls[0].searchParams.get('limit'), '176')
  assert.equal(second.volume.ratio, 1)
  assert.equal(currentDailyMoves(row, second, t + 16 * hour - 1).through, t - 8 * hour)
  assert.equal(currentDailyMoves(row, second, t + 16 * hour), null)
  assert.equal(currentDailyMoves({ ...row, alphaPair: 'OTHER' }, second, t), null)
  assert.equal(currentDailyMoves(row, cached, t), null)
})

test('Alpha single-unit spread and rate trends require current data in matching periods', () => {
  const pair = primaryContract(row)
  assert.equal(pair.symbol, 'TESTUSDT')
  const quote = { time: t, rate: -0.02, nextFundingTime: t + hour }
  const state = { rates: [{ at: t - hour, interval: 4, rate: -1.5 }], sample: {
    daily: { at: t, low30: 90, high30: 140, high: 200 }, hourly: { at: t, high24: 120 },
    oi: { at: t, change: 20 }, flow: { at: t, buy4h: 65 }, volume: { at: t, pair: row.alphaPair, ratio: 2 } } }
  const m = alphaMetrics(row, pair, state, quote, 4, t)
  assert.equal(m.position, 20)
  assert.equal(m.fromHigh, -50)
  assert.equal(m.spread, 0)
  assert.equal(m.rate, -2)
  assert.equal(m.trend, -0.5)
  assert.equal(alphaMetrics(row, pair, state, quote, 1, t).trend, null)
  const stale = alphaMetrics(row, pair, state, quote, 4, t + hour)
  for (const key of ['buy4h', 'oiChange', 'ratio', 'rate', 'trend', 'barAt']) assert.equal(stale[key], null)
})

test('Alpha base needs all six checks, with unknown conditions distinguished from failures', () => {
  assert.equal(assessAlpha(row, low, null, t).kind, 'base')
  assert.equal(assessAlpha(row, { ...low, oiChange: 15 }, null, t).kind, null)
  assert.equal(assessAlpha({ ...row, marketCap: 50_000_000 }, low, null, t).kind, null)
  const missing = assessAlpha(row, { ...low, buy4h: null }, null, t)
  assert.equal(missing.kind, null)
  assert.equal(missing.checks.base.at(-1).met, null)
  assert.equal(remainingCheck({ ...low, ...missing }, 'base'), undefined)
  const near = assessAlpha(row, { ...low, oiChange: 14 }, null, t)
  assert.equal(remainingCheck({ ...low, ...near }, 'base'), '4h 持仓量增长 > 15%')
  assert.equal(assessAlpha(row, { ...low, price: null }, null, t).kind, null)
})

test('Alpha scan resumes cached indicators and shares the first trigger across concurrent readers', async ctx => {
  const db = database(ctx)
  const sample = {
    sampledAt: t, daily: { at: t, low30: 90, high30: 140, high: 200 },
    hourly: hourlyIndicators(hourly(169), t), volume: { at: t, ratio: 2.3, pair: row.alphaPair },
    oi: { at: t, amount: 900, change: 18 }, flow: { at: t, buy4h: 59 },
  }
  db.batch(() => db.observe(row, { ...low, price: null }, { alphaId: row.alphaId, sample }, t, true))
  let time = t
  const market = { snapshot: async () => ({ rows: [row], fetchedAt: time }) }
  const funding = { start() {}, binanceQuote: () => ({ time, rate: 0.0001, nextFundingTime: t + hour }), binanceInterval: () => 4 }
  const monitor = createAlphaMonitor({ market, funding, store: () => db, now: () => time })
  ctx.after(() => monitor.close())
  const read = () => monitor.handle({ method: 'GET' }).then(response => response.json())
  assert.equal((await monitor.handle({ method: 'POST' })).status, 405)
  const results = await Promise.all([read(), read()])
  for (const snapshot of results) {
    assert.equal(snapshot.ready, 1)
    assert.equal(snapshot.supported, 1)
    assert.equal(snapshot.rows[0].analysis.active.kind, 'base')
  }
  time += minute
  assert.equal((await read()).rows[0].analysis.active.at, t)
  const report = await monitor.review({ method: 'GET' }).json()
  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0].symbol, 'TESTUSDT')
  assert.equal(report.failed, false)
})

test('Alpha WS refreshes the displayed quotes and signal record together without polling the exchange', async ctx => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'Date'], now: t })
  const db = database(ctx)
  const sample = {
    sampledAt: t, daily: { at: t, low30: 90, high30: 140, high: 200 },
    hourly: hourlyIndicators(hourly(169), t), volume: { at: t, ratio: 2.3, pair: row.alphaPair },
    oi: { at: t, amount: 900, change: 18 }, flow: { at: t, buy4h: 59 },
  }
  db.batch(() => db.observe(row, { ...low, price: null }, { alphaId: row.alphaId, sample }, t, true))
  let calls = 0
  const market = { async snapshot() {
    calls++
    return { rows: [{ ...row, address: '0xabc', chainId: '56', marketCap: 70_000_000 }], fetchedAt: t }
  } }
  const funding = { start() {}, binanceQuote: () => ({ time: Date.now(), rate: -0.0001, nextFundingTime: t + hour }),
    binanceStreaming: () => true, binanceInterval: () => 4 }
  const sockets = []
  function openSocket() {
    const socket = { readyState: 1, send() {}, close() {} }
    sockets.push(socket)
    return socket
  }
  const monitor = createAlphaMonitor({ market, funding, store: () => db, openSocket })
  ctx.after(() => monitor.close())
  assert.equal(monitor.stream({ method: 'POST' }).status, 405)
  const stream = monitor.stream({ method: 'GET' }).body.getReader()
  await stream.read()
  const read = async () => JSON.parse(new TextDecoder().decode((await stream.read()).value).slice(6))
  assert.equal((await read()).rows[0].analysis.active, null)
  sockets[0].onmessage({ data: JSON.stringify({ e: 'tickerList', d: [
    { ca: '0xabc@56', t, mc: '40000000', p: '0.0001' },
  ] }) })
  sockets[1].onmessage({ data: JSON.stringify({ e: 'aggTrade', s: 'TESTUSDT', p: '102', T: t, a: 22 }) })
  ctx.mock.timers.tick(1000)
  const update = await read()
  assert.deepEqual(update.sources, { alpha: true, futures: true, funding: true })
  const patch = update.changes[0]
  assert.equal(patch.marketCap, 40_000_000)
  assert.equal(patch.analysis.price, 102)
  assert.equal(patch.analysis.active.kind, 'base')
  assert.equal(db.list()[0].price, 102)
  assert.equal(db.list()[0].at, t + 1000)
  await stream.cancel()
  sockets[1].onmessage({ data: JSON.stringify({ e: 'aggTrade', s: 'TESTUSDT', p: '130', T: t + 1000, a: 23 }) })
  sockets[1].onmessage({ data: JSON.stringify({ e: 'aggTrade', s: 'TESTUSDT', p: '92', T: t + 1150, a: 24 }) })
  sockets[1].onmessage({ data: JSON.stringify({ e: 'aggTrade', s: 'TESTUSDT', p: '128', T: t + 1500, a: 25 }) })
  ctx.mock.timers.tick(1000)
  const [event] = db.list()
  assert.equal(event.endedAt, null)
  assert.equal(event.range.high, 130)
  assert.equal(event.range.low, 92)
  assert.match(db.load().get(metrics.symbol).active.weakReason, /30 日/)
  assert.equal(calls, 1)
})

test('Alpha −2% alone cannot trigger a short, only a previous warning and a later failed retest can', ctx => {
  const db = database(ctx)
  const save = (m, at) => {
    const state = db.load().get(m.symbol) ?? { alphaId: row.alphaId }
    db.batch(() => db.observe(row, m, state, at, false))
    return state.active
  }
  assert.equal(save({ ...metrics, oiChange: 0 }, t - hour), undefined)
  const first = save(metrics, t)
  assert.equal(first.kind, 'risk')
  assert.deepEqual(save({ ...metrics, price: 102 }, t + minute), first)
  assert.deepEqual(save({ ...metrics, rate: null }, t + 2 * minute), first)
  assert.equal(db.list().length, 1)
  const weak = { ...metrics, price: 90, rate: -0.7, breakdown: { at: t + hour, level: 95 } }
  assert.equal(assessAlpha(row, weak, null, t + 2 * hour).kind, null)
  const warning = db.load().get(metrics.symbol).warning
  assert.equal(assessAlpha(row, weak, warning, t + 49 * hour).kind, null)
  assert.equal(assessAlpha(row, { ...weak, breakdown: { at: t, level: 95 } }, warning, t + 2 * hour).kind, null)
  assert.equal(save({ ...weak, rate: -2 }, t + 2 * hour).kind, 'risk')
  assert.equal(save(weak, t + 2 * hour + minute).kind, 'short')
  assert.equal(save({ ...weak, price: 111 }, t + 3 * hour), undefined)
  assert.equal(save(weak, t + 4 * hour), undefined)
  const [short, risk] = db.list()
  assert.equal(short.endReason, '突破预警高点')
  assert.equal(short.reasons.length, 5)
  assert.equal(risk.endedAt, short.at)
  assert.equal(risk.at, t)
  assert.equal(risk.price, 100)
})

test('Alpha event, snapshot and follow-up schedule persist atomically, with delayed retries', ctx => {
  const db = database(ctx)
  assert.throws(() => db.batch(() => {
    db.observe(row, low, {}, t)
    throw new Error('rollback')
  }), /rollback/)
  assert.equal(db.list().length, 0)
  assert.equal(db.load().size, 0)
  db.batch(() => db.observe(row, low, {}, t))
  const dueTime = t + hour + 2 * minute
  assert.equal(db.due(dueTime - 1), undefined)
  const entry = db.due(dueTime)
  assert.equal(entry.kind, 'base')
  db.retry(entry.id, dueTime)
  assert.equal(db.due(dueTime + minute), undefined)
  assert.equal(db.list()[0].delayed, 1)
  db.complete(entry, { 1: { net: 1 } })
  assert.equal(db.list()[0].delayed, 0)
  assert.equal(db.due(t + 4 * hour), undefined)
  assert.equal(db.due(t + 4 * hour + 2 * minute).id, entry.id)
  db.batch(() => db.unlist(metrics.symbol, db.load().get(metrics.symbol), t + 2 * hour))
  assert.ok(db.list()[0].endedAt)
  assert.equal(db.load().size, 0)
  db.complete(entry, { 1: {}, 4: {}, 24: {}, 72: {} })
  assert.equal(db.due(t + 90 * hour), undefined)
})

test('Alpha replay includes signed funding and fees, and excludes risk and pending events from win rates', () => {
  const bars = candles(t, 60)
  const payments = [{ fundingRate: '-0.02', markPrice: '100', fundingTime: t + 30 * minute }]
  const event = { at: t, price: 100, nextAt: t + 30 * minute }
  const events = ['short', 'base', 'risk'].map(kind => ({
    kind, outcomes: replayAlpha({ ...event, kind }, bars, payments, [1]),
  }))
  const [short, long, risk] = events.map(e => e.outcomes[1])
  assert.ok(Math.abs(short.net + 1.0995) < 1e-8)
  assert.ok(Math.abs(long.net - 0.9005) < 1e-8)
  assert.equal(short.funding, -2)
  assert.equal(long.funding, 2)
  assert.ok(Math.abs(short.adverse - 2) < 1e-8)
  assert.ok(Math.abs(long.adverse - 3) < 1e-8)
  assert.ok(Math.abs(short.favorable - 3) < 1e-8)
  assert.ok(Math.abs(long.favorable - 2) < 1e-8)
  assert.ok(short.drawdown > 1.9)
  assert.equal(risk.net, null)
  assert.equal(risk.funding, null)
  const stats = reviewStats([...events, { kind: 'base', outcomes: {} }], 1)
  assert.equal(stats.find(s => s.kind === 'risk').win, null)
  assert.equal(stats.find(s => s.kind === 'base').win, 100)
  assert.equal(stats.find(s => s.kind === 'base').total, 2)
  assert.equal(stats.find(s => s.kind === 'base').settled, 1)
  assert.equal(stats.find(s => s.kind === 'short').win, 0)
  assert.throws(() => replayAlpha({ ...event, kind: 'short' }, bars, [], [1]))
  bars[7] = bars[6]
  assert.throws(() => replayAlpha({ ...event, kind: 'short' }, bars, payments, [1]))
})

test('Alpha replay backfills all due horizons, using complete minutes with pagination', async () => {
  const event = { at: t + 12_345, price: 100, kind: 'risk', symbol: metrics.symbol, outcomes: {} }
  const pages = []
  const read = async (_, path, params) => {
    assert.equal(path, '/fapi/v1/klines')
    pages.push(params.limit)
    return candles(params.startTime, params.limit)
  }
  const results = await settleAlpha(event, t + 73 * hour, read)
  assert.deepEqual(pages, [1000, 1000, 1000, 1000, 319])
  for (const h of [1, 4, 24, 72]) assert.equal(results[h].at, t + h * hour)
  await assert.rejects(settleAlpha(event, t + 2 * hour, async () => []))
})

const setup = { ...low, position: 57, price: 103, ratio: 4, series: [101, 102],
  breakout: { level: 101, at: t - hour },
  breakoutProof: { level: 101, at: t - hour, phase: 'held', close: 103, retest: { at: t, low: 101, close: 102 } } }

test('突破确认后还要过滤追高，距离上限允许相等，涨幅触线即拦截，数据缺失不放行', () => {
  const proof = { ...setup.breakoutProof, level: 100, retest: { low: 100.7, close: 101 } }
  const price = 103
  const m = { ...setup, price, position: 15, breakout: { at: proof.at, level: proof.level }, breakoutProof: proof }
  const evaluate = (patch, alpha = 7) => assessAlpha({ ...row, change24h: alpha }, { ...m, ...patch }, null, t)
  assert.equal(evaluate({}).kind, 'breakout')
  assert.equal(evaluate({ price: 103.0001 }).kind, 'extended')
  assert.equal(evaluate({ change4h: 10 }).kind, 'extended')
  assert.equal(evaluate({}, 15).kind, 'extended')
  assert.equal(evaluate({ change4h: 9.99 }, 14.99).kind, 'breakout')
  assert.equal(evaluate({ change4h: null }).kind, null)
  assert.equal(evaluate({}, null).kind, null)
  const wick = evaluate({ price: 100, breakoutProof: { ...proof, retest: { low: 90 } } })
  assert.equal(wick.entry.reference, 90)
  assert.equal(wick.kind, 'extended')
  assert.match(wick.entry.reasons[0], /回踩低点/)
  assert.equal(evaluate({ price: 104, ratio: 1, position: 65 }).kind, null)
})

test('ARX、ESPORTS、BR 的原触发距离过大，原信号只保留跟踪，观察不会在价格回落时升级或计入胜率', ctx => {
  const db = database(ctx)
  for (const [price, level, low, expected] of [[0.1726,0.1471,0.148,17.34],[0.007795,0.007206,0.007274,8.17],[0.3787,0.3645,0.3649,3.90]]) {
    const entry = breakoutEntry(price, { level, retest: { low } })
    assert.equal(entry.blocked, true)
    assert.equal(Number(entry.distance.toFixed(2)), expected)
    assert.ok(entry.toLevel < 0)
    assert.equal(opportunity({ ...setup, active: { kind: 'breakout', entry, price } }).status, 'extended')
  }
  const at = t + minute
  const source = { ...setup, price: 118.5, change4h: 20.4 }
  db.batch(() => db.observe(row, source, { alphaId: row.alphaId }, at))
  const state = db.load().get(setup.symbol)
  assert.equal(state.active.kind, 'extended')
  const cooled = { ...setup, price: 102, change4h: 2 }
  db.batch(() => db.observe(row, cooled, state, at + minute))
  const [event] = db.list()
  assert.equal(event.entry.contract4h, 20.4)
  assert.equal(event.entry.alpha24h, 7)
  assert.equal(event.price, 118.5)
  assert.equal(event.kind, 'extended')
  assert.equal(event.endedAt, null)
  assert.equal(opportunity({ ...cooled, active: state.active, fresh: true }).status, 'extended')
  event.outcomes = replayAlpha(event, candles(at, 60), [], [1])
  assert.equal(event.outcomes[1].net, null)
  const stats = reviewStats([event], 1)
  assert.equal(stats.find(e => e.kind === 'breakout').total, 0)
  assert.equal(stats.find(e => e.kind === 'extended').win, null)
  db.batch(() => db.observe(row, { ...cooled, series: [99], barAt: t + hour }, state, t + hour + 1))
  db.batch(() => db.observe(row, { ...cooled, barAt: t + 2 * hour }, state, t + 2 * hour + 1))
  assert.equal(db.list().length, 1)
  assert.equal(state.active, undefined)
})

test('同一轮突破穿越前高 27 次、重载、数据断档和放量窗口滚动都沿用第一次触发', ctx => {
  const db = database(ctx)
  const save = (at, patch) => {
    const state = db.load().get(setup.symbol) ?? { alphaId: row.alphaId }
    db.batch(() => db.observe(row, { ...setup, ...patch }, state, at))
    return state
  }
  const wait = save(t, { ratio: 2.4, price: 102 })
  assert.equal(wait.candidate.at, t)
  assert.equal(db.list().length, 0)
  const a = save(t + 1000, {}).active
  assert.equal(a.detectedAt, t)
  assert.equal(a.detectedPrice, 102)
  assert.equal(a.price, 103)
  for (let i = 1; i <= 27; i++) {
    const weak = save(t + 2000 * i, { price: 100.99 }).active
    assert.match(weak.weakReason, /盘中跌破/)
    assert.equal(opportunity({ ...setup, active: weak }).status, 'weak')
    const back = save(t + 2000 * i + 1000, { price: 101 }).active
    assert.equal(back.weakReason, undefined)
    assert.equal(back.at, a.at)
    assert.equal(back.id, a.id)
  }
  assert.equal(save(t + hour, { price: null, barAt: null, oiChange: null }).active.id, a.id)
  assert.equal(opportunity({ ...setup, active: a, fresh: false }).status, 'syncing')
  const rolled = save(t + 4 * hour, { barAt: t + 4 * hour, breakout: null, breakoutProof: null, series: [102,101,103,104] })
  assert.equal(rolled.active.id, a.id)
  assert.equal(rolled.active.level, 101)
  const end = save(t + 6 * hour, { price: 105, barAt: t + 6 * hour, series: [104,100,103] })
  assert.equal(end.active, undefined)
  const [event] = db.list()
  assert.equal(event.endedAt, t + 5 * hour)
  assert.match(event.endReason, /1h 收盘 100.*101/)
  assert.equal(event.price, 103)
  assert.equal(save(t + 7 * hour, { barAt: t + 7 * hour }).active, undefined)
  assert.equal(db.list().length, 1)
  const second = { at: t + 6 * hour, level: 102 }
  const next = save(t + 7 * hour + 1, { barAt: t + 7 * hour, breakout: second, breakoutProof: second })
  assert.notEqual(next.active.id, a.id)
  assert.equal(db.list().length, 2)
})

test('候选一旦过热，本小时不追涨或抄回落，下一根收盘重新评估；已触发后过热不改首价和收益', ctx => {
  const db = database(ctx)
  const save = (patch, elapsed) => {
    const state = db.load().get(setup.symbol) ?? { alphaId: row.alphaId }
    const m = { ...setup, ...patch }
    db.batch(() => db.observe(row,m,state,t + elapsed))
    const data = { ...m, ...assessAlpha(row,m,null,t + elapsed), fresh: true, active: state.active, candidate: state.candidate }
    return opportunity(data)
  }
  assert.equal(save({ ratio: 2.8 },0).status, 'pending')
  assert.equal(save({ ratio: 2.8, price: 104.04 },1000).status, 'extended')
  assert.equal(save({ ratio: 2.8, price: 104.02 },2000).status, 'extended')
  assert.equal(save({ price: 104.02 },3000).status, 'extended')
  assert.equal(db.list().length, 0)
  assert.equal(save({ barAt: t + hour },hour).status, 'triggered')
  assert.equal(save({ barAt: t + hour, price: 105 },hour + 1000).status, 'extended')
  assert.equal(save({ barAt: t + hour, price: 102 },hour + 2000).status, 'extended')
  assert.equal(db.list().length, 1)
  assert.equal(db.list()[0].kind, 'breakout')
  assert.equal(db.list()[0].price, 103)
  assert.equal(db.list()[0].entry.blocked, false)
})

test('低位埋伏转弱后恢复、突破后升级原记录，失效不丢失原始触发价', ctx => {
  const db = database(ctx)
  const state = { alphaId: row.alphaId }
  const save = (m, at) => db.batch(() => db.observe(row, m, state, at))
  save({ ...low, low24: 97 }, t)
  save({ ...low, oiChange: 3 }, t + minute)
  assert.match(state.active.weakReason, /持仓量/)
  save(low, t + 2 * minute)
  assert.equal(state.active.recoveredAt, t + 2 * minute)
  save(setup, t + 3 * minute)
  assert.equal(state.active.level, 101)
  assert.equal(state.active.promotedAt, t + 3 * minute)
  save({ ...low, series: [100], barAt: t + hour }, t + hour + 1000)
  assert.equal(state.active, undefined)
  assert.equal(db.list().length, 1)
  assert.equal(db.list()[0].price, 100)
  assert.ok(db.list()[0].endedAt)
})

test('低位条件转弱满一小时才失效，整点数据缺失只暂停计时，原小时不重复触发', ctx => {
  const db = database(ctx)
  const state = { alphaId: row.alphaId }
  const save = (at, patch = {}) => db.batch(() => db.observe(row,
    { ...low, barAt: Math.floor(at / hour) * hour, oiChange: 9, ...patch }, state, at))
  save(t, { oiChange: 16 })
  save(t + minute)
  save(t + hour, { barAt: null, ratio: null })
  save(t + hour + 3 * minute, { barAt: null, ratio: null })
  save(t + hour + 4 * minute)
  assert.equal(state.active.at, t)
  save(t + hour + 5 * minute)
  assert.equal(state.active, undefined)
  save(t + hour + 6 * minute, { oiChange: 18 })
  assert.equal(db.list().length, 1)
  assert.match(db.list()[0].endReason, /连续 1 小时/)
  save(t + 2 * hour, { oiChange: 18 })
  assert.equal(db.list().length, 2)
})

test('空头在压力位附近保持同一个信号，涨跌幅仍按价格变化方向记录', ctx => {
  const db = database(ctx)
  const state = { alphaId: row.alphaId }
  const broken = { ...metrics, barAt: t + 2 * hour, price: 90, rate: -0.7, breakdown: { at: t + hour, level: 95 } }
  const save = (m, at) => db.batch(() => db.observe(row,m,state,at))
  save(metrics,t)
  save(broken,t + 2 * hour)
  const first = state.active.id
  save({ ...broken, price: 96 },t + 2 * hour + minute)
  assert.match(state.active.weakReason,/盘中/)
  const trades = [{ price: 96, time: t + 2 * hour + minute }, { price: 81, time: t + 2 * hour + minute + 1 }]
  db.rounds.track(new Map([[metrics.symbol, { alphaId: row.alphaId, trades }]]), t + 2 * hour + 2 * minute)
  save(broken,t + 2 * hour + 2 * minute)
  assert.equal(state.active.id,first)
  assert.ok(db.list()[0].range.rise > 6)
  assert.ok(Math.abs(db.list()[0].range.fall + 10) < 1e-8)
  save({ ...broken, series: [90,95], barAt: t + 3 * hour },t + 3 * hour + 1)
  assert.equal(state.active,undefined)
  assert.match(db.list()[0].endReason,/收回压力位/)
  assert.equal(db.list().length,2)
})

test('历史去重在分组之后分页，保留首笔价格与收益，沿用末笔状态，重复启动幂等', ctx => {
  const sql = new DatabaseSync(':memory:')
  ctx.after(() => sql.close())
  sql.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'))
  const write = sql.prepare('INSERT INTO alpha_signal_events(symbol, started_at, ended_at, next_at, payload, outcomes) VALUES(?,?,?,?,?,?)')
  for (let i = 0; i < 1002; i++) {
    const event = { symbol: setup.symbol, alphaId: row.alphaId, kind: 'breakout', price: 103 + i, at: t + i,
      breakoutProof: { at: t - hour, level: 101 } }
    write.run(event.symbol,event.at,i === 1001 ? null : event.at,t + hour,JSON.stringify(event),JSON.stringify({ 1: { net: i ? -1 : 3 } }))
  }
  createAlphaSignalStore(sql)
  const db = createAlphaSignalStore(sql)
  const list = db.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].price, 103)
  assert.equal(list[0].members, 1002)
  assert.equal(list[0].endedAt, null)
  assert.equal(reviewStats(list, 1).find(e => e.kind === 'breakout').average, 3)
  assert.equal(sql.prepare('SELECT count(*) n FROM alpha_signal_events').get().n, 1002)
  const state = db.load().get(setup.symbol)
  assert.equal(state.active.at, t)
  db.batch(() => db.observe(row, { ...setup, series: [99], barAt: t + hour },state,t + hour))
  assert.equal(db.list()[0].endedAt, t + hour)
  assert.equal(db.due(t + hour).id, 1)
  db.complete(list[0], { 1: {}, 4: {}, 24: {}, 72: {} })
  assert.equal(db.due(t + 80 * hour), undefined)
})

test('涨跌幅以触发价为锚，失效后更新至 72h，忽略触发前和窗口外成交，回补不会覆盖实时极值', ctx => {
  const db = database(ctx)
  const state = { alphaId: row.alphaId }
  db.batch(() => db.observe(row,low,state,t))
  db.batch(() => db.unlist(low.symbol,state,t + 5000))
  const price = (time, price) => ({ time, price })
  const update = (time, trades) => db.rounds.track(new Map([[low.symbol,{alphaId:row.alphaId,trades}]]),time)
  update(t + minute,[price(t - 1,500),price(t + 7000,130),price(t + 8100,90)])
  const entry = db.rounds.due(t + hour)
  db.rounds.save(entry,{ high:110,low:86,highAt:t + 20000,lowAt:t + 30000,to:t + hour,partial:false },t + hour)
  update(t + 73 * hour,[price(t + 73 * hour, 1)])
  const [e] = db.list()
  assert.deepEqual([e.range.high,e.range.low,e.range.highAt,e.range.lowAt],[130,86,t+7000,t+30000])
  assert.ok(Math.abs(e.range.rise - 30) < 1e-8 && Math.abs(e.range.fall + 14) < 1e-8)
  assert.equal(e.endedAt, t + 5000)
})

test('分钟线回补只用完整区间，触发首分钟和末分钟均裁到实际边界，密集成交拆分查询', async () => {
  const at = t + 10000
  const calls = []
  const read = async (_,path,params) => {
    calls.push(params)
    if (path.endsWith('klines')) return candles(params.startTime,params.limit)
    if (params.endTime - params.startTime >= 49000) return Array(1000).fill({})
    return [{ T:at-1,p:999 },{ T:params.startTime,p:110 },{ T:params.endTime,p:80 },{ T:params.endTime+1,p:1 }]
  }
  const e = { at, start:at, symbol:setup.symbol }
  const result = await readExtremes(e,t + 4 * minute + 3000,read)
  assert.equal(result.high,110)
  assert.equal(result.low,80)
  assert.equal(result.to,t + 4*minute)
  assert.equal(result.partial,false)
  assert.equal(calls[0].startTime,t + minute)
  assert.equal(calls[0].limit,3)
  assert.equal(calls.length,4)
  const final = await readExtremes({ ...e,start:t + 72*hour },at + 72*hour + 3000,read)
  assert.equal(final.to,at + 72*hour)
  assert.equal(calls.at(-1).endTime,final.to - 1)
  assert.equal(final.high,110)
  assert.equal(final.low,80)
})

test('首分钟的范围被已验证价格覆盖时可确认极值，超出时不能把触发前的高价计入', async () => {
  const e = { at: t + 30000, start: t + minute, symbol: setup.symbol, partial: 1, high: 120, low: 85 }
  const k = candles(t, 1)[0]
  let calls = 0
  const read = async (_, path) => {
    if (path.endsWith('klines')) return [k]
    calls++
    throw Error('trade history offline')
  }
  const ok = await readExtremes(e,t + minute + 5000,read)
  assert.equal(ok.partial,false)
  assert.equal(calls,0)
  k[2] = 130
  const limited = await readExtremes(e,t + minute + 5000,read)
  assert.equal(limited.partial,true)
  assert.equal(limited.high,null)
  assert.equal(calls,1)
})
