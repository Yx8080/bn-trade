import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultSimulation, estimateFundingProfit, profitSettingsError, rankFundingProfits } from '../src/funding-arbitrage.ts'
import { expectedFundingProfit, fundingProfiles, profitHistoryMs } from '../shared/funding-expectation.js'

const settings = { ...defaultSimulation, amount: 10, leverageMode: 'max', leverage: null }
const o = { symbol: 'OUSDT', rate: -0.01318775, markPrice: '0.76600936', intervalHours: 4, nextFundingTime: 4 }
const egld = { symbol: 'EGLDUSDT', rate: -0.00913649, markPrice: '2.44963854', intervalHours: 8, nextFundingTime: 8 }
const makeLimit = (row, leverage, step) => ({ symbol: row.symbol, step, minNotional: '5',
  lots: [{ min: step, max: '10000' }], brackets: [{ cap: '10000', leverage }] })
const first = makeLimit(o, 10, '1')
const second = makeLimit(egld, 75, '0.1')
const limits = new Map([[o.symbol, first], [egld.symbol, second]])
const now = 2 * profitHistoryMs
const paid = { symbol: o.symbol, side: 'LONG', scheduledAt: now - 100000, checkedAt: now - 40000,
  exitMs: 300, notional: 100, gross: -1.5, funding: 1, slippagePercent: 0.05 }

test('forecasts cannot look ahead, mix directions, or include a stale, unchecked or partial bill', () => {
  const history = [paid, { ...paid, funding: 0, checkedAt: now },
    { ...paid, checkedAt: paid.checkedAt - 1 }, { ...paid, exitMs: 100000 },
    { ...paid, scheduledAt: now - profitHistoryMs - 1 }, { ...paid, gross: NaN }]
  const profiles = fundingProfiles(history, now)
  assert.equal(profiles.LONG.pool.peerSamples, 1)
  assert.equal(profiles.LONG.symbols[o.symbol].probability, 1)
  assert.equal(expectedFundingProfit(profiles, { ...o, rate: .02 }, 100, settings), null)
  assert.match(estimateFundingProfit(egld, settings, second, {}).reason, /同方向/)
  assert.equal(fundingProfiles(Array.from({ length: 105 }, () => paid), now).LONG.pool.peerSamples, 100)
})

test('historical execution loss includes slippage once and ignores favourable moves as future income', () => {
  const profiles = fundingProfiles([paid], now)
  const quote = { ...o, rate: -.02 }
  const e = expectedFundingProfit(profiles, quote, 100, settings)
  assert.equal(e.funding, 2)
  assert.equal(e.priceLoss, 1.4)
  assert.equal(e.fees, .1)
  assert.equal(e.slippage, .1)
  assert.equal(e.net, .4)
  const favourable = fundingProfiles([{ ...paid, gross: 10 }], now)
  assert.equal(expectedFundingProfit(favourable, quote, 100, settings).net, 1.8)
})

test('small samples blend only with other same-side contracts and stop borrowing at five fills', () => {
  const missed = { ...paid, symbol: egld.symbol, funding: 0, gross: 0 }
  const profiles = fundingProfiles([paid, missed, { ...paid, side: 'SHORT' }], now)
  const own = profiles.LONG.symbols[o.symbol]
  assert.deepEqual([own.samples, own.hits, own.peerSamples, own.probability], [1, 1, 1, .2])
  assert.equal(profiles.LONG.pool.probability, .5)
  assert.equal(profiles.SHORT.pool.probability, 1)
  const mature = fundingProfiles([...Array(5).fill(paid), missed], now)
  assert.equal(mature.LONG.symbols[o.symbol].probability, 1)
  assert.equal(mature.LONG.symbols[o.symbol].peerSamples, 0)
})

test('a highly leveraged high-income contract loses its lead when its historical fills missed funding', () => {
  const history = [...Array(5).fill({ ...paid, gross: 0 }), ...Array(5).fill({ ...paid, symbol: egld.symbol, funding: 0 })]
  const ranked = rankFundingProfits([o, egld], settings, limits, new Set(), 'net', fundingProfiles(history, now))
  assert.equal(ranked[0].row.symbol, o.symbol)
  assert.equal(ranked[0].estimate.net, 1.11408976)
  assert.ok(ranked[1].estimate.net < 0)
})

test('single-settlement profit uses executable lots and both fees and slippage on both legs', () => {
  const original = [o, egld]
  const result = rankFundingProfits(original, settings, limits, new Set(), 'net')
  assert.deepEqual(result.map(r => [r.row.symbol, r.estimate.leverage, r.estimate.quantity, r.estimate.net.toFixed(8)]),
    [['EGLDUSDT', 75, '306.1', '5.35118539'], ['OUSDT', 10, '130', '1.11408976']])
  assert.equal(result[0].estimate.hourly, result[0].estimate.net / 8)
  assert.equal(result[1].estimate.hourly, result[1].estimate.net / 4)
  assert.equal(result[1].estimate.costs, 0.1991624336)
  assert.equal(original[0].symbol, 'OUSDT')
})

test('fixed notional never multiplies by leverage, signed rates have the same magnitude, and a negative estimate stays negative', () => {
  const flat = { ...settings, sizingMode: 'notional', amount: 100 }
  const input = { ...egld, markPrice: '2', rate: 0.001 }
  const result = estimateFundingProfit(input, flat, second)
  assert.equal(result.notional, 100)
  assert.equal(result.net, -0.1)
  assert.equal(estimateFundingProfit({ ...input, rate: -0.001 }, flat, second).net, -0.1)
  assert.equal(estimateFundingProfit(input, { ...settings, leverageMode: 'fixed', leverage: 5 }, second).notional, 50)
  assert.match(estimateFundingProfit(o, { ...settings, leverageMode: 'fixed', leverage: 15 }, first).reason, /档位/)
})

test('hourly comparison can reorder candidates, keeping missing data, non-Binance and occupied symbols out of the lead', () => {
  const rows = [{ ...o, rate: .010 }, { ...egld, rate: .013 }, { ...o, platform: 'okx', rate: .3 }]
  const flat = { ...settings, sizingMode: 'notional', amount: 100 }
  assert.equal(rankFundingProfits(rows, flat, limits, new Set(), 'net')[0].row.symbol, 'EGLDUSDT')
  const ranked = rankFundingProfits(rows, flat, limits, new Set(), 'hourly')
  assert.equal(ranked[0].row.symbol, 'OUSDT')
  assert.equal(ranked.length, 2)
  assert.equal(rankFundingProfits(rows, flat, limits, new Set(['OUSDT']), 'hourly')[1].estimate.reason, '已有仓位')
  assert.equal(estimateFundingProfit({ ...o, intervalHours: null }, settings, first).hourly, null)
  assert.match(estimateFundingProfit(o, settings).reason, /缺少/)
  assert.match(estimateFundingProfit({ ...o, markPrice: null }, settings, first).reason, /行情/)
})

test('account tiers, quantity caps and minimum notional bound estimates', () => {
  const brackets = [{ cap: '52', leverage: 10 }, { cap: '250', leverage: 2 }]
  assert.equal(estimateFundingProfit(o, settings, { ...first, brackets }).leverage, 5)
  assert.match(estimateFundingProfit(o, settings, { ...first, minNotional: '100' }).reason, /最小/)
  assert.match(estimateFundingProfit(o, settings, { ...first, lots: [{ min: '1', max: '129' }] }).reason, /数量/)
  assert.equal(profitSettingsError(settings), '')
  assert.ok(profitSettingsError({ ...settings, amount: 0 }))
})
