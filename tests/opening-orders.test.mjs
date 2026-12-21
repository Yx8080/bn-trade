import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { effectScope } from 'vue'

const vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
  optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false, watch: null } })
after(() => vite.close())
const { useOpeningOrders } = await vite.ssrLoadModule('/src/useOpeningOrders.ts')
const { pendingOrderKey, readPendingOpenings, restorePreviousPending, writePendingOpenings } =
  await vite.ssrLoadModule('/src/components/pendingOrder.ts')

const nextTurn = () => new Promise(resolve => setImmediate(resolve))
const marketLong = { symbol: 'XAUUSDT', clientOrderId: 'long', side: 'BUY', positionSide: 'LONG', type: 'MARKET',
  environment: 'live', quantity: '0.266' }
const marketShort = { ...marketLong, clientOrderId: 'short', side: 'SELL', positionSide: 'SHORT' }
const limitLong = { ...marketLong, clientOrderId: 'limit', type: 'LIMIT', price: '3750' }

function receipt(order, status = 'FILLED', executedQty = order.quantity) {
  return { symbol: order.symbol, clientOrderId: order.clientOrderId, side: order.side, type: order.type,
    orderId: order.type === 'LIMIT' ? '812345678901234567' : '812345678901234568', status, executedQty, avgPrice: '3756.32' }
}

function setup(t, key = t.name) {
  const scope = effectScope()
  const refresh = t.mock.fn()
  const tracking = scope.run(() => useOpeningOrders(key, () => 'test-token', refresh))
  t.after(() => { scope.stop(); writePendingOpenings(key, []) })
  return { ...tracking, refresh }
}

test('a filled opening reports margin from the actual fill and submitted leverage', async t => {
  const order = { ...marketShort, symbol: 'BTCUSDT', quantity: '0.003', leverage: 150 }
  const fill = { ...receipt(order), avgPrice: '49552.8' }
  const exchange = t.mock.method(globalThis, 'fetch', async () => Response.json(fill))
  const tracking = setup(t)
  await tracking.submit(order)
  const [{ openingMargin, ...actual }] = tracking.receipts.value
  assert.deepEqual(actual, fill)
  assert.equal(openingMargin.toFixed(8), '0.99105600')
  assert.equal(tracking.pending.value, undefined)
  assert.equal(tracking.refresh.mock.callCount(), 1)
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments[1].method), ['POST'])
})

test('a lost short acknowledgement is retried by customer order ID, with only one submission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let lookups = 0
  const exchange = t.mock.method(globalThis, 'fetch', async (path, init) => {
    if (init.method === 'POST') return new Response('Bad gateway', { status: 502 })
    lookups++
    if (lookups === 1) return Response.json({ code: '-2013' }, { status: 400 })
    if (lookups === 2) return Response.json({ ...receipt(marketShort), clientOrderId: 'different-order' })
    return Response.json(receipt(marketShort))
  })
  const tracking = setup(t)
  await tracking.submit(marketShort, { accountLeverage: 100 })
  await nextTurn()
  assert.equal(tracking.pending.value?.clientOrderId, marketShort.clientOrderId)
  assert.equal(tracking.pending.value?.leverage, 100)
  assert.equal(tracking.verificationDelayed.value, true)
  assert.deepEqual(tracking.receipts.value, [])
  t.mock.timers.tick(1000)
  await nextTurn()
  assert.deepEqual(tracking.receipts.value, [])
  t.mock.timers.tick(2000)
  await nextTurn()
  const [{ openingMargin, ...actual }] = tracking.receipts.value
  assert.deepEqual(actual, receipt(marketShort))
  assert.equal(openingMargin.toFixed(8), '9.99181120')
  assert.equal(tracking.pending.value, undefined)
  assert.equal(tracking.verificationDelayed.value, false)
  assert.equal(tracking.refresh.mock.callCount(), 1)
  assert.deepEqual(exchange.mock.calls.map(call => [call.arguments[1].method, call.arguments[0]]), [
    ['POST', '/api/futures/orders'],
    ...Array.from({ length: 3 }, () => ['GET', '/api/futures/orders?symbol=XAUUSDT&clientOrderId=short']),
  ])
  assert.deepEqual(JSON.parse(exchange.mock.calls[0].arguments[1].body), marketShort)
})

test('an accepted limit order can fill later without blocking the next opening order', async t => {
  const opening = { ...limitLong, positionSide: 'BOTH', price: '3800' }
  let lookups = 0
  const exchange = t.mock.method(globalThis, 'fetch', async (path, init) => {
    if (init.method === 'GET') return Response.json(++lookups === 1
      ? receipt(opening, 'PARTIALLY_FILLED', '0.1') : receipt(opening))
    const order = JSON.parse(init.body)
    return Response.json(order.type === 'LIMIT' ? receipt(order, 'NEW', '0') : receipt(order))
  })
  const tracking = setup(t)
  await tracking.submit(opening, { accountLeverage: 100, oppositeQuantity: 0.15 })
  await nextTurn()
  assert.equal(tracking.receipts.value[0]?.status, 'PARTIALLY_FILLED')
  assert.equal(tracking.receipts.value[0]?.openingMargin, 0)
  assert.equal(tracking.pending.value, undefined)
  assert.equal(readPendingOpenings(t.name)[0].receipt.executedQty, '0.1')
  await tracking.submit(marketShort)
  await nextTurn()
  const [{ openingMargin, ...actual }, other] = tracking.receipts.value
  assert.deepEqual([actual, other], [receipt(opening), receipt(marketShort)])
  assert.equal(openingMargin.toFixed(8), '4.35733120')
  assert.deepEqual(readPendingOpenings(t.name), [])
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments[1].method), ['POST', 'GET', 'POST', 'GET'])
  assert.equal(tracking.refresh.mock.callCount(), 4)
})

test('a resting Maker order retains its price and is removed only after the verified cancellation', async t => {
  const order = { ...limitLong, postOnly: true }
  const opening = receipt(order, 'NEW', '0')
  let canceled = false
  const exchange = t.mock.method(globalThis, 'fetch', async (path, init) => {
    if (path === '/api/futures/cancel-order') {
      canceled = true
      return new Response(null, { status: 504 })
    }
    if (canceled) return Response.json(receipt(order, 'CANCELED', '0.1'))
    return Response.json(opening)
  })
  const tracking = setup(t)
  await tracking.submit(order, { accountLeverage: 100 })
  assert.equal(tracking.pending.value, undefined)
  assert.equal(tracking.working.value.length, 1)
  tracking.clearReceipts()
  assert.equal(tracking.receipts.value[0].price, order.price)
  assert.equal(tracking.receipts.value[0].postOnly, true)
  await tracking.cancel(order.clientOrderId, order.environment)
  assert.deepEqual(tracking.working.value, [])
  assert.equal(tracking.receipts.value[0].status, 'CANCELED')
  assert.equal(tracking.receipts.value[0].executedQty, '0.1')
  assert.deepEqual(readPendingOpenings(t.name), [])
  assert.deepEqual(exchange.mock.calls.filter(call => call.arguments[1].method === 'POST')
    .map(call => [call.arguments[0], JSON.parse(call.arguments[1].body).clientOrderId]),
    [['/api/futures/orders', order.clientOrderId], ['/api/futures/cancel-order', order.clientOrderId]])
})

test('a market order with an initial non-terminal receipt still blocks another submission until verified', async t => {
  const exchange = t.mock.method(globalThis, 'fetch', async () => Response.json(receipt(marketShort, 'NEW', '0')))
  const tracking = setup(t)
  await tracking.submit(marketShort)
  assert.equal(tracking.pending.value?.clientOrderId, marketShort.clientOrderId)
  await tracking.submit(marketLong)
  assert.equal(exchange.mock.calls.filter(call => call.arguments[1].method === 'POST').length, 1)
})

test('a restored partial fill calculates margin when the execution price becomes available', async t => {
  const key = t.name
  const fill = receipt(limitLong, 'PARTIALLY_FILLED', '0.1')
  writePendingOpenings(key, [{ symbol: limitLong.symbol, clientOrderId: limitLong.clientOrderId,
    leverage: 100, receipt: { ...fill, avgPrice: '0' } }])
  const exchange = t.mock.method(globalThis, 'fetch', async () => Response.json(fill))
  const tracking = setup(t, key)
  assert.equal(tracking.receipts.value[0]?.openingMargin, undefined)
  await nextTurn()
  assert.equal(tracking.receipts.value[0]?.openingMargin?.toFixed(8), '3.75632000')
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments[1].method), ['GET'])
})

test('a restored legacy order is checked automatically and a canceled order stops tracking', async t => {
  const key = pendingOrderKey('uid:4312', 'live', 'futures')
  const previous = pendingOrderKey('legacy-owner', 'live', 'futures')
  const records = new Map([[previous, JSON.stringify({ symbol: marketLong.symbol, clientOrderId: marketLong.clientOrderId })]])
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key),
  } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else delete globalThis.sessionStorage
  })
  restorePreviousPending({ id: 'uid:4312', previousWorkspaceId: 'legacy-owner', environment: 'live', markets: ['futures'] })
  const exchange = t.mock.method(globalThis, 'fetch', async () => Response.json(receipt(marketLong, 'CANCELED', '0')))
  const tracking = setup(t, key)
  await nextTurn()
  assert.equal(tracking.receipts.value[0]?.status, 'CANCELED')
  assert.deepEqual(readPendingOpenings(previous), [])
  assert.deepEqual(readPendingOpenings(key), [])
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments[1].method), ['GET'])
})

test('a definitive order error clears the pending order and returns the rejection', async t => {
  const exchange = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'LEVERAGE_NOT_CONFIRMED', message: '未能确认杠杆' }, { status: 502 }))
  const tracking = setup(t)
  await assert.rejects(tracking.submit(marketLong), { code: 'LEVERAGE_NOT_CONFIRMED' })
  await nextTurn()
  assert.equal(tracking.pending.value, undefined)
  assert.deepEqual(tracking.receipts.value, [])
  assert.equal(tracking.refresh.mock.callCount(), 0)
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments[1].method), ['POST'])
})
