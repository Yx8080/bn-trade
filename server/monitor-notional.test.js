import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createMonitorApi } from './monitor-api.js'

test('open exposure totals cover all matching pages and value each venue in USDT', async t => {
  const at = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at })
  const db = createLocalOrderDb(':memory:')
  const address = '0x' + 'b'.repeat(40)
  const wallet = 'hyperliquid:' + address
  const binance = '1042'
  const okx = 'okx:ABCDEFGHIJKLMNOP'
  const totalRate = { symbol: 'USDTUSD', time: at, index: '1' }
  const stableRate = { symbol: 'USDCUSD', time: at, index: '0.95' }
  const calls = []
  const api = createMonitorApi({
    orderStore: db,
    async fetchBinance(url) {
      calls.push(url.pathname)
      assert.equal(url.pathname, '/fapi/v1/assetIndex')
      return Response.json([totalRate, stableRate])
    },
    async fetchHyperliquid(_url, init) {
      const { type } = JSON.parse(init.body)
      calls.push(type)
      if (type === 'allPerpMetas') return Response.json([
        { universe: [{ name: 'xyz:NVDA' }, { name: 'io:NVDA' }], collateralToken: 0 },
        { universe: [{ name: 'flx:NVDA' }], collateralToken: 360 },
      ])
      assert.equal(type, 'spotMetaAndAssetCtxs')
      return Response.json([{ universe: [{ tokens: [360, 0], name: '@21' }], tokens: [{ index: 360, name: 'USDH' }] },
        [{ coin: '@21', midPx: '0.8' }]])
    },
    async fetchOkx(url) {
      calls.push(url.pathname)
      if (url.pathname === '/api/v5/public/mark-price') {
        return Response.json({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', markPx: '5000', ts: String(at) }] })
      }
      assert.equal(url.pathname, '/api/v5/public/instruments')
      return Response.json({ code: '0', data: [
        { instId: 'BTC-USDT-SWAP', uly: 'BTC-USDT', ctVal: '0.01', ctValCcy: 'BTC', ctType: 'linear' },
        { instId: 'BTC-USD-SWAP', uly: 'BTC-USD', ctVal: '100', ctValCcy: 'USD', ctType: 'inverse' },
      ] })
    },
    async readBinanceMarkPrices() { return new Map([['NVDAUSDT', 150]]) },
  })
  t.after(async () => { await api.close(); db.close() })
  const hlRow = (symbol, side, notional, observedAt) => ({ symbol, side, notional, observedAt, size: 1 })
  db.hyperliquid.claim('fixture', at, at + 1000)
  db.hyperliquid.record('fixture', address, { positionsAt: at, positions: [
    hlRow('xyz:NVDA', 'SHORT', 1000, at - 10), hlRow('io:NVDA', 'LONG', 400, at - 20),
    hlRow('flx:NVDA', 'SHORT', 200, at - 30), hlRow('unknown:NVDA', 'SHORT', 120, at - 50),
    hlRow('BTC', 'LONG', 50, at - 5), hlRow('NVDAX', 'LONG', 16, at - 40),
  ] }, [
    { id: '1', tradeId: '1', symbol: 'flx:NVDA', side: 'B', start: -2, quantity: 1, price: 200, time: at - 30, notional: 200, pnl: -5 },
    { id: '2', tradeId: '2', symbol: 'unknown:NVDA', side: 'B', start: -2, quantity: 1, price: 120, time: at - 50, notional: 120, pnl: 100 },
    { id: '3', tradeId: '3', symbol: 'flx:NVDA', side: 'B', start: -1, quantity: 1, price: 200, time: at - 80, notional: 200, pnl: 4 },
  ], at, at + 30_000)
  const binanceTrade = (side, executedQty, orderUpdateTime) => ({
    symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', positionSide: 'LONG', side, executedQty,
    avgPrice: 100, orderUpdateTime, totalPnl: null,
  })
  db.observedTrades.record(binance, { startTime: at - 90, endTime: at, rows: [
    binanceTrade('BUY', 2, at - 80), binanceTrade('SELL', 0.5, at - 10),
  ] })
  const okxRow = (positionId, symbol, quantity, direction) => ({
    positionId, symbol, quantity, direction, otherPrice: null, openedAt: at - 90, observedAt: at - 20,
  })
  db.okxLeads.record({ portfolioId: okx }, 'current', new Map([
    ['1', okxRow('1', 'BTC-USDT-SWAP', 20, 'long')], ['2', okxRow('2', 'BTC-USD-SWAP', 2, 'short')],
  ]))

  const groups = (portfolioId, filters = {}) => api.handle(new Request('http://localhost/api/monitor/position-groups?' +
    new URLSearchParams({ portfolioId, startTime: '0', endTime: String(at), notional: '1', status: 'open', pageSize: '1', ...filters })))
  const hl = await (await groups(wallet, { underlying: 'NVDA' })).json()
  assert.equal(hl.total, 4)
  assert.deepEqual(hl.notional, { long: 380, short: 1102, unknown: 0, valued: 3, missing: 1 })
  assert.deepEqual(hl.assets, [{ underlying: 'NVDA', ...hl.notional }])
  assert.deepEqual([hl.list[0].symbol, hl.list[0].notionalUsdt], ['xyz:NVDA', 950])
  const next = await (await groups(wallet, { underlying: 'NVDA', cursor: hl.cursor })).json()
  assert.deepEqual(next.notional, hl.notional)
  assert.deepEqual([next.list[0].symbol, next.list[0].notionalUsdt], ['io:NVDA', 380])
  const full = await (await groups(wallet, { underlying: 'NVDA', all: '1' })).json()
  assert.deepEqual(full.list.map(row => row.notionalUsdt), [950, 380, 152, null])
  assert.deepEqual(full.list.map(row => row.asset), ['USDC', 'USDC', 'USDH', ''])
  const reduced = full.list.find(row => row.symbol === 'flx:NVDA')
  assert.deepEqual([reduced.closedVolume, reduced.closedVolumePartial, reduced.closingPnl], [1, true, -5])
  assert.equal(full.cursor, undefined)
  assert.equal((await groups(wallet, { underlying: 'NVDA', all: '1', cursor: hl.cursor })).status, 400)
  assert.equal((await groups(wallet, { underlying: 'NVDAX', cursor: hl.cursor })).status, 400)
  const hit = await (await groups(wallet, { symbol: 'io:NVDA' })).json()
  assert.deepEqual(hit.assets, [{ underlying: 'NVDA', long: 380, short: 0, unknown: 0, valued: 1, missing: 0 }])
  const bn = await (await groups(binance, { underlying: 'NVDA' })).json()
  assert.deepEqual([bn.list[0].remaining, bn.list[0].notionalUsdt, bn.assets[0].underlying], [1.5, 225, 'NVDA'])
  const swap = await (await groups(okx, { underlying: 'BTC', pageSize: '5' })).json()
  assert.deepEqual(swap.assets, [{ underlying: 'BTC', long: 1000, short: 200, unknown: 0, valued: 2, missing: 0 }])
  assert.deepEqual(calls.filter(path => path === '/fapi/v1/assetIndex'), ['/fapi/v1/assetIndex'])
  const pnl = await (await api.handle(new Request('http://localhost/api/monitor/position-pnl', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds: [wallet] }),
  }))).json()
  assert.deepEqual(pnl, { assets: [{ asset: 'USDH', total: -1, closed: 4, partial: -5 }], excludedCloses: 1, closedPositions: [] })
  const archive = await (await api.handle(new Request('http://localhost/api/monitor/positions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds: [wallet], all: true }),
  }))).json()
  assert.deepEqual(archive.rows.map(row => [row.symbol, row.asset, row.disclosedPnl]), [['flx:NVDA', 'USDH', 4]])
})
