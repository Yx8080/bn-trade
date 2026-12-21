import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createL1ActionHash } from '@nktkas/hyperliquid/signing'
import { recoverTypedDataAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createApiMiddleware } from './api.js'
import { previewPerpOrder } from './hyperliquid-trade-data.js'

const address = '0x' + 'ab'.repeat(20)
const key = '0x' + '01'.repeat(32)
const agent = privateKeyToAccount(key).address
const target = { network: 'testnet', address }
const fixtureId = '9007199254740995'

const market = { coin: 'BTC', sizeDecimals: 5 }
const intent = { ...target, coin: 'BTC', type: 'market', side: 'sell', size: '0.00600', reduceOnly: true }
const openOrder = { coin: 'BTC', oid: JSON.rawJSON(fixtureId), side: 'B', limitPx: '39000.0',
  sz: '0.001', origSz: '0.001', reduceOnly: false }

async function start(t) {
  const localFetch = globalThis.fetch.bind(globalThis)
  const fixture = { exchangeCalls: [], infoCalls: [], owner: address, position: '0.01', orderStatus: { status: 'unknownOid' } }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.origin, 'https://api.hyperliquid-testnet.xyz')
    assert.equal(init.method, 'POST')
    if (url.pathname === '/exchange') {
      const request = JSON.parse(init.body, (field, value, context) =>
        field === 'o' && typeof value === 'number' && !Number.isSafeInteger(value) ? BigInt(context.source) : value)
      fixture.exchangeCalls.push(request)
      if (fixture.timeout) throw new Error('Connection ended before receiving the receipt')
      const { action } = request
      if (action.type === 'order') {
        return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{
          filled: { oid: JSON.rawJSON(fixtureId), totalSz: '0.002', avgPx: '50000.0' },
        }] } } })
      }
      if (action.type === 'cancel') {
        return Response.json({ status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } })
      }
      assert.equal(action.type, 'updateLeverage')
      return Response.json({ status: 'ok', response: { type: 'default' } })
    }
    assert.equal(url.pathname, '/info')
    const query = JSON.parse(init.body)
    fixture.infoCalls.push(query)
    if (query.type === 'metaAndAssetCtxs') {
      return Response.json([{ universe: [
        { name: 'DELISTED', szDecimals: 2, maxLeverage: 3, isDelisted: true },
        { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
      ] }, [{}, { markPx: '50000.0', midPx: '50000.5', funding: '0.00001' }]])
    }
    if (query.type === 'l2Book') {
      assert.equal(query.coin, 'BTC')
      return Response.json({ coin: 'BTC', time: Date.now(), levels: [[{ px: '50000.0' }], [{ px: '50001.0' }]] })
    }
    if (query.type === 'userRole') {
      assert.equal(query.user, agent.toLowerCase())
      return Response.json({ role: 'agent', data: { user: fixture.owner } })
    }
    assert.equal(query.user, address)
    if (query.type === 'clearinghouseState') return Response.json({ time: Date.now(), assetPositions: [{ position: {
      coin: 'BTC', szi: fixture.position, leverage: { type: 'cross', value: 5 },
      entryPx: '48000.0', unrealizedPnl: '20.0', liquidationPx: null,
    } }] })
    if (query.type === 'userAbstraction') return Response.json('unifiedAccount')
    if (query.type === 'spotClearinghouseState') {
      return Response.json({ balances: [{ token: 0, coin: 'USDC', total: '50.0' }], tokenToAvailableAfterMaintenance: [[0, '40.0']] })
    }
    if (query.type === 'frontendOpenOrders') return Response.json([
      { ...openOrder, timestamp: Date.now() }, { ...openOrder, coin: '@1', timestamp: Date.now() },
    ])
    if (query.type === 'orderStatus') return Response.json(fixture.orderStatus)
    throw new Error('Unexpected info type ' + query.type)
  })
  const api = createApiMiddleware({ env: { HYPERLIQUID_NETWORK: target.network, HYPERLIQUID_ACCOUNT_ADDRESS: address,
    HYPERLIQUID_API_WALLET_PRIVATE_KEY: key, NO_PROXY: '*' }, databaseFile: ':memory:' })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await api.close()
  })
  const call = (path, data, headerOverrides) => localFetch(origin + '/api/hyperliquid/trading/' + path, {
    method: data ? 'POST' : 'GET',
    headers: { 'Sec-Fetch-Site': 'same-origin', ...(data && { 'Content-Type': 'application/json', Origin: origin }), ...headerOverrides },
    body: data && JSON.stringify(data),
  })
  return { call, fixture }
}

test('Hyperliquid trades against the selected network with exact asset IDs, quantities, order IDs and signatures', async t => {
  const { call, fixture } = await start(t)
  const settings = await (await call('settings')).json()
  assert.deepEqual(settings, { ...target, canTrade: true, message: null })
  const markets = await (await call('markets')).json()
  assert.deepEqual(markets.markets.map(row => row.coin), ['BTC'])
  const account = await (await call('account?' + new URLSearchParams(target))).json()
  assert.equal(account.usdcBalance, '50.0')
  assert.equal(account.usdcAvailable, '40.0')
  assert.equal(account.equity, null)
  assert.equal(account.positions[0].size, '0.01')
  assert.deepEqual(account.orders.map(row => row.orderId), [fixtureId])

  const staged = await (await call('preview', intent)).json()
  assert.deepEqual([staged.currentPosition, staged.projectedPosition, staged.price, staged.size], ['0.01', '0.004', '49750', '0.006'])
  assert.equal(fixture.exchangeCalls.length, 0)
  const confirm = { ...target, clientOrderId: staged.clientOrderId }
  const responses = await Promise.all([call('order', confirm), call('order', confirm)])
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 202])
  const receipt = await responses.find(response => response.status === 201).json()
  assert.deepEqual(receipt, { state: 'filled', orderId: fixtureId, clientOrderId: staged.clientOrderId,
    filledSize: '0.002', averagePrice: '50000.0' })
  assert.equal(fixture.exchangeCalls.length, 1)
  assert.deepEqual(fixture.exchangeCalls[0].action, {
    type: 'order', orders: [{ a: 1, b: false, p: '49750', s: '0.006', r: true, t: { limit: { tif: 'Ioc' } }, c: staged.clientOrderId }],
    grouping: 'na',
  })

  assert.equal((await call('cancel', { ...target, coin: 'BTC', orderId: fixtureId })).status, 200)
  assert.deepEqual(fixture.exchangeCalls[1].action, { type: 'cancel', cancels: [{ a: 1, o: BigInt(fixtureId) }] })
  assert.equal((await call('leverage', { ...target, coin: 'BTC', mode: 'isolated', leverage: 4 })).status, 200)
  assert.deepEqual(fixture.exchangeCalls[2].action, { type: 'updateLeverage', asset: 1, isCross: false, leverage: 4 })
  assert.ok(fixture.exchangeCalls.every((row, i, rows) => !i || row.nonce > rows[i - 1].nonce))
  for (const signed of fixture.exchangeCalls) {
    const recovered = await recoverTypedDataAddress({
      domain: { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: '0x' + '00'.repeat(20) },
      types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
      primaryType: 'Agent',
      message: { source: 'b', connectionId: createL1ActionHash(signed) },
      signature: { ...signed.signature, v: BigInt(signed.signature.v) },
    })
    assert.equal(recovered, agent)
  }
})

test('Hyperliquid verifies the local origin, target account and unchanged net position before signing', async t => {
  const { call, fixture } = await start(t)
  assert.equal((await call('preview', intent, { Origin: 'https://elsewhere.example' })).status, 403)
  assert.equal((await call('preview', intent, { 'X-Forwarded-For': '127.0.0.1' })).status, 403)
  assert.equal((await call('preview', intent, { Origin: '' })).status, 403)
  assert.equal((await call('preview', { ...intent, network: 'mainnet' })).status, 409)
  assert.equal(fixture.infoCalls.length, 0)
  fixture.owner = '0x' + 'cd'.repeat(20)
  const mismatch = await call('preview', intent)
  assert.equal(mismatch.status, 403)
  assert.equal((await mismatch.json()).code, 'HL_WALLET_UNVERIFIED')
  fixture.owner = address
  const draft = await (await call('preview', intent)).json()
  fixture.position = '0.005'
  const changed = await call('order', { ...target, clientOrderId: draft.clientOrderId })
  assert.equal((await changed.json()).code, 'HL_POSITION_CHANGED')
  assert.equal(fixture.exchangeCalls.length, 0)
})

test('Hyperliquid reserves a cloid before a lost receipt and checks the original order without replay', async t => {
  const { call, fixture } = await start(t)
  const draft = await (await call('preview', { ...intent, type: 'limit', price: '62000.0' })).json()
  fixture.timeout = true
  const confirmation = { ...target, clientOrderId: draft.clientOrderId }
  const lost = await call('order', confirmation)
  assert.equal(lost.status, 502)
  assert.equal((await lost.json()).code, 'HL_ACTION_UNKNOWN')
  assert.equal((await call('order', confirmation)).status, 202)
  const path = 'order-status?' + new URLSearchParams(confirmation)
  assert.deepEqual(await (await call(path)).json(), { state: 'pending', clientOrderId: draft.clientOrderId })
  fixture.orderStatus = { status: 'order', order: { status: 'open', order: { ...openOrder,
    timestamp: Date.now(), cloid: draft.clientOrderId } } }
  const verified = await (await call(path)).json()
  assert.deepEqual([verified.state, verified.orderId], ['open', fixtureId])
  assert.equal(fixture.exchangeCalls.length, 1)
  assert.equal(fixture.exchangeCalls[0].action.orders[0].t.limit.tif, 'Gtc')
})

test('Hyperliquid market bounds respect the exchange tick and limit orders reject excess precision', () => {
  const time = 1_800_000_000_000
  const book = { coin: 'BTC', time, levels: [[{ px: '9999.8' }], [{ px: '9999.9' }]] }
  function order(changes) {
    return previewPerpOrder({ ...intent, reduceOnly: false, ...changes }, market, '0.01', book, time)
  }
  assert.equal(order({ side: 'buy' }).price, '10049')
  assert.equal(order({ side: 'sell' }).price, '9949.9')
  assert.equal(order({ type: 'limit', price: '123456.0' }).price, '123456')
  assert.throws(() => order({ type: 'limit', price: '12345.6' }), { code: 'HL_INVALID_PRICE' })
  assert.throws(() => order({ size: '0.000001' }), { code: 'HL_INVALID_SIZE' })
  assert.throws(() => order({ reduceOnly: true, side: 'buy' }), { code: 'HL_REDUCE_ONLY' })
  assert.throws(() => previewPerpOrder(intent, market, '0.01', book, time + 16_000), { code: 'HL_BOOK_UNAVAILABLE' })
})
