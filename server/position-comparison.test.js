import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createMonitorApi, currentPositionsPath, positionComparisonPath, positionGroupsPath } from './monitor-api.js'
import { positionComparison } from './position-comparison.js'

const now = 2_000_000_000
const binance = '1001'
const okx = 'okx:ABCDEFGHIJKLMNOP'
const wallet = '0x' + 'a'.repeat(40)
const hyperliquid = 'hyperliquid:' + wallet

function order(id, time, side, positionSide, executedQty, avgPrice = 100, symbol = 'BTCUSDT') {
  return { orderId: String(id), orderUpdateTime: time, symbol, side, positionSide, executedQty, avgPrice }
}

function okxPositions(db, rows) {
  const status = { portfolioId: okx, current: { lastSuccessAt: now, error: '' }, closed: { lastSuccessAt: now, error: '' } }
  const records = rows.map((row, index) => {
    const positionId = String(index + 1)
    return [positionId, { positionId, observedAt: now, openedAt: now - 86_400_000, ...row }]
  })
  db.okxLeads.record(status, 'current', new Map(records))
}

test('only current positions in matching perpetuals are shown, with the P&L of both sides', async t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  db.observedTrades.record(binance, { startTime: 0, endTime: now, observedAt: now, rows: [
    order(1, now - 86_400_000, 'BUY', 'LONG', 4),
    order(2, now - 50_000, 'SELL', 'LONG', 1),
    order(3, now - 30_000, 'SELL', 'SHORT', 2, 125),
    order(4, now - 20_000, 'BUY', 'LONG', 1, 130, 'BTCUSDC'),
    order(5, now - 18_000, 'SELL', 'LONG', 1, 130, 'BTCUSDC'),
    order(6, now - 16_000, 'BUY', 'LONG', 1, 100, 'BTCUSDT_261225'),
    order(7, now - 15_000, 'BUY', 'LONG', 1, 100, 'BTCDOMUSDT'),
  ] })
  db.monitorSampler.save({ portfolioId: binance, lastSuccessAt: now })
  okxPositions(db, [
    { symbol: 'BTC-USD-SWAP', direction: 'short', quantity: 20, openPrice: 102, pnl: -0.0002, asset: 'BTC' },
    { symbol: 'BTC-USDT-SWAP', direction: 'long', quantity: 0, openPrice: 100, pnl: 0, asset: 'USDT' },
    { symbol: 'ETH-USDT-SWAP', direction: 'short', quantity: 4, openPrice: 101, pnl: 2, asset: 'USDT' },
  ])
  assert.ok(db.hyperliquid.claim('test', now - 1_000, now + 20_000))
  db.hyperliquid.record('test', wallet, { positionsAt: now, positions: [
    { symbol: 'BTC', side: 'LONG', size: 1, entryPrice: 108, pnl: 2 },
    { symbol: 'xyz:BTC', side: 'SHORT', size: 2, entryPrice: 112, pnl: 4 },
    { symbol: 'ETH', side: 'LONG', size: 1, entryPrice: 100, pnl: 9 },
  ] }, [], now, now)

  const result = await positionComparison(db, [binance, okx, hyperliquid, binance], 'BTCUSDT', symbols => {
    assert.deepEqual(symbols, ['BTCUSDT'])
    return new Map([['BTCUSDT', 110]])
  }, now)
  assert.equal(result.unavailableCount, 0)
  assert.deepEqual(result.rows.map(({ symbol, side, entryPrice, priceAsset, pnl, pnlAsset }) =>
    [symbol, side, entryPrice, priceAsset, pnl, pnlAsset]), [
    ['BTCUSDT', 'LONG', 100, 'USDT', 30, 'USDT'],
    ['BTCUSDT', 'SHORT', 125, 'USDT', 30, 'USDT'],
    ['BTC-USD-SWAP', 'SHORT', 102, 'USD', -0.0002, 'BTC'],
    ['BTC', 'LONG', 108, 'USD', 2, 'USDC'],
    ['xyz:BTC', 'SHORT', 112, '', 4, ''],
  ])
  assert.ok(result.rows.every(row => !Object.hasOwn(row, 'action')))
})

test('remaining position basis accounts for partial closes and later fills of a cumulative order', async t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  db.observedTrades.record(binance, { startTime: 0, endTime: now, observedAt: now - 3_600_000, rows: [
    order(1, now - 3_600_000, 'BUY', 'LONG', 4, 100),
  ] })
  db.observedTrades.record(binance, { startTime: 0, endTime: now, observedAt: now, rows: [
    order(2, now - 10_000, 'SELL', 'LONG', 3, 115),
    order(1, now - 8_000, 'BUY', 'LONG', 5, 104),
  ] })
  const { rows } = await positionComparison(db, [binance], 'BTCUSDT', () => new Map([['BTCUSDT', 130]]), now)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].entryPrice, 110)
  assert.equal(rows[0].pnl, 40)
})

test('an unavailable mark leaves Binance P&L blank and preserves disclosed P&L from current snapshots', async t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  db.observedTrades.record(binance, { startTime: 0, endTime: now, observedAt: now, rows: [
    order(1, now - 10_000, 'BUY', 'LONG', 1),
  ] })
  okxPositions(db, [{ symbol: 'BTC-USDT-SWAP', direction: 'short', quantity: 1, openPrice: 100, pnl: 0, asset: 'USDT' }])
  const result = await positionComparison(db, [binance, okx], 'BTCUSDT', () => { throw Error('quote offline') }, now)
  assert.deepEqual(result.rows.map(row => row.pnl), [null, 0])
  assert.equal(result.unavailableCount, 1)

  okxPositions(db, [])
  const afterClose = await positionComparison(db, [okx], 'BTCUSDT', undefined, now)
  assert.deepEqual(afterClose.rows, [])
})

test('the comparison API reads only the bound watchlist and held assets constrain pagination', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  const api = createMonitorApi({ orderStore: db })
  t.after(async () => { await api.close(); db.close() })
  const at = Date.now()
  const account = db.accounts.bind('live', { uid: '106', issuer: 'live', markets: ['futures'],
    apiKey: 'comparison-fixture-key', apiSecret: 'comparison-fixture-secret' })
  db.monitorWatchlists.replace(account.id, [binance])
  db.monitorWatchlists.replace('uid:107', ['1002'])
  db.observedTrades.record(binance, { startTime: 0, endTime: at, rows: [
    order(1, at - 1, 'BUY', 'LONG', 1),
    order(2, at - 2, 'BUY', 'LONG', 1, 100, 'BTCDOMUSDT'),
    order(3, at - 3, 'SELL', 'SHORT', 1, 100, 'BTCUSDC'),
    order(4, at - 4, 'BUY', 'LONG', 1, 100, 'ETHUSDT'),
  ] })
  db.observedTrades.record('1002', { startTime: 0, endTime: at, rows: [order(5, at, 'BUY', 'LONG', 1)] })

  const call = (path, token) => api.handle(new Request('http://localhost' + path,
    token ? { headers: { Authorization: 'Bearer ' + token } } : {}))
  assert.equal((await call(positionComparisonPath + '?symbol=BTCUSDT')).status, 401)
  assert.equal((await call(positionComparisonPath + '?symbol=BTCUSDT_261225', account.token)).status, 400)
  const compared = await (await call(positionComparisonPath + '?symbol=BTCUSDT', account.token)).json()
  assert.deepEqual(compared.rows.map(row => row.portfolioId), [binance, binance])
  assert.deepEqual(compared.rows.map(row => row.symbol).sort(), ['BTCUSDC', 'BTCUSDT'])
  const current = await (await call(currentPositionsPath, account.token)).json()
  assert.deepEqual(current.portfolios.map(({ portfolioId, fresh }) => [portfolioId, fresh]), [[binance, false]])
  assert.deepEqual(current.portfolios[0].positions.map(({ symbol }) => symbol).sort(), ['BTCDOMUSDT', 'BTCUSDC', 'BTCUSDT', 'ETHUSDT'])

  const base = positionGroupsPath + '?portfolioId=' + binance + '&startTime=0&endTime=' + at + '&status=open&pageSize=1'
  const filtered = await (await call(base + '&heldAssets=BTC,ETH')).json()
  assert.equal(filtered.total, 3)
  assert.equal(filtered.list[0].symbol, 'BTCUSDT')
  const next = '&cursor=' + filtered.cursor
  const second = await (await call(base + '&heldAssets=ETH,BTC' + next)).json()
  assert.equal(second.list[0].symbol, 'BTCUSDC')
  assert.equal((await call(base + '&heldAssets=ETH' + next)).status, 400)
  const unmatched = await call(base + '&heldAssets=BTC&symbol=ETH')
  assert.equal(unmatched.status, 200)
  assert.equal((await unmatched.json()).total, 0)
})
