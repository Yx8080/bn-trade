import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultLeadPortfolios } from '../shared/lead-portfolios.js'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createPortfolioMonitor } from './portfolio-monitor.js'

test('Binance releases a paginated paper batch in trade order using cumulative fill deltas', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const db = createLocalOrderDb(':memory:')
  const portfolioId = defaultLeadPortfolios[0].id
  const at = Date.now() + 1_000
  let currentTime = at
  const trade = (orderId, time, side, executedQty, avgPrice, symbol = 'BTCUSDT') => ({
    orderId, orderTime: time - 1, orderUpdateTime: time, executedQty, avgPrice, symbol, side, positionSide: 'LONG',
  })
  db.observedTrades.record(portfolioId, { startTime: at - 10_000, endTime: at, observedAt: at, deferPaperCopy: true,
    rows: [trade('2', at - 5, 'BUY', 1, 100), trade('1', at - 10_000, 'BUY', 2, 90, 'ETHUSDT')] })
  const sampler = createPortfolioMonitor({ now: () => currentTime, getPortfolioIds: () => [portfolioId],
    getStore: () => db.observedTrades, fetchBinance(_url, { body }) {
      const next = Boolean(JSON.parse(body).indexValue)
      const list = next
        ? [trade('2', at - 4, 'BUY', 2, 120), trade('5', at - 3, 'BUY', 1, 110, 'ETHUSDT')]
        : [trade('4', at - 1, 'SELL', 1, 150), trade('3', at - 2, 'SELL', 1, 130)]
      return Response.json({ code: '000000', data: { list, total: 4, indexValue: next ? '-1' : 'next' } })
    },
  })
  t.after(async () => { await sampler.close(); db.close() })
  await sampler.poll()
  assert.equal(db.paperCopy.pending().length, 0)
  currentTime += 5_000
  await sampler.poll()
  db.observedTrades.recordPaperRange(portfolioId, at - 10_000, at)
  t.mock.timers.setTime(currentTime)
  const actions = db.paperCopy.dashboard().events.reverse().map(({ symbol, action, sourcePrice }) =>
    [symbol, action, sourcePrice])
  assert.deepEqual(actions, [
    ['BTCUSDT', 'increase', 100], ['BTCUSDT', 'add', 140], ['ETHUSDT', 'add', 110],
    ['BTCUSDT', 'reduce', 130], ['BTCUSDT', 'close', 150],
  ])
})

test('Hyperliquid orders same-time fills by source balance and records reversals once', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const address = '0x' + 'a'.repeat(40)
  db.monitorWatchlists.replace(undefined, ['hyperliquid:' + address])
  const at = Date.now() + 1_000
  db.hyperliquid.claim('collector', at, at + 30_000)
  const fill = (id, start, side, quantity) => ({ id, tradeId: id, symbol: 'BTC', start, side, quantity,
    price: 100, notional: quantity * 100, time: at - 1 })
  const fills = [fill('1', 2, 'A', 3), fill('2', 0, 'B', 3), fill('3', 3, 'A', 1)]
  db.hyperliquid.record('collector', address, {}, fills, at)
  db.hyperliquid.record('collector', address, {}, fills, at + 1)
  t.mock.timers.setTime(at + 1)
  const actions = db.paperCopy.dashboard().events.reverse().map(({ direction, action }) => [direction, action])
  assert.deepEqual(actions, [['long', 'open'], ['long', 'reduce'], ['long', 'close'], ['short', 'open']])
})

test('OKX follows observed reductions and waits for the disclosed closing row', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const portfolioId = 'okx:Ab0123456789cDeF'
  db.monitorWatchlists.replace(undefined, [portfolioId])
  const at = Date.now() + 1_000
  const position = { positionId: '1', symbol: 'BTC-USDT-SWAP', direction: 'long',
    quantity: 2, openPrice: 100, otherPrice: 100, openedAt: at, closedAt: null }
  const save = (kind, time, row) => db.okxLeads.record({ portfolioId, [kind]: { lastSuccessAt: time } }, kind,
    new Map(row ? [[row.positionId, { ...row, observedAt: time }]] : []))
  save('current', at, position)
  save('current', at + 1, { ...position, quantity: 1, otherPrice: 110 })
  save('current', at + 2)
  assert.equal(db.paperCopy.pending().length, 2)
  save('closed', at + 3, { ...position, openPrice: 100, otherPrice: 120, closedAt: at + 2 })
  t.mock.timers.setTime(at + 3)
  const actions = db.paperCopy.dashboard().events.reverse().map(({ action, sourcePrice }) => [action, sourcePrice])
  assert.deepEqual(actions, [['open', 100], ['reduce', 110], ['close', 120]])
})
