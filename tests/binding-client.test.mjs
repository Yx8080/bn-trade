import assert from 'node:assert/strict'
import test from 'node:test'
import { getLocalSession, getCopyStatus, getSpotQuote,
  setUnauthorizedHandler, submitOrder, updateCopyStatus } from '../src/futures.ts'
import { pendingOrderKey, readPending, restorePreviousPending, writePending } from '../src/components/pendingOrder.ts'

const uid = '12345678901234567890'
const session = { environment: 'live', id: 'uid:' + uid, uid, issuer: 'live',
  name: '测试账户', markets: ['spot'], expiresAt: Date.now() + 60_000, token: 'bs_' + 's'.repeat(43) }

test('自动读取本地账户时浏览器只请求会话，无需提交凭据', async t => {
  let current = session
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url, '/api/accounts/session')
    assert.equal(init.method, 'GET')
    assert.equal(init.body, undefined)
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('X-Trading-Environment'), 'live')
    assert.equal(new Headers(init.headers).has('Authorization'), false)
    return Response.json({ session: current })
  })
  assert.deepEqual(await getLocalSession(), session)
  current = null
  assert.equal(await getLocalSession(), null)
})

test('公开行情和跟单查询使用实盘', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    const environment = new Headers(init.headers).get('X-Trading-Environment')
    calls.push([url, init.method, environment])
    return Response.json({})
  })
  await getCopyStatus('fixture-token')
  await getSpotQuote('BTCUSDT')
  assert.deepEqual(calls, [['/api/futures/copy', 'GET', 'live'], ['/api/spot/quote?symbol=BTCUSDT', 'GET', 'live']])
})

test('拒绝过期或无法验证的本地会话', async t => {
  let current
  t.mock.method(globalThis, 'fetch', () => Response.json({ session: current }))
  for (current of [undefined, { ...session, uid: undefined }, { ...session, expiresAt: 1 }, { ...session, markets: [] },
    { ...session, token: 'unexpected' }, { ...session, environment: 'testnet' }]) {
    await assert.rejects(getLocalSession(), { code: 'INVALID_LOCAL_SESSION' })
  }
})

test('拒绝提交其他环境的订单和跟单指令', async t => {
  const transport = t.mock.method(globalThis, 'fetch', () => Response.json({ environment: 'testnet' }))
  await assert.rejects(submitOrder('previous', { symbol: 'BTCUSDT', clientOrderId: 'old', environment: 'testnet',
    positionSide: 'BOTH', side: 'BUY', type: 'MARKET', quantity: '1' }), { code: 'ENVIRONMENT_CHANGED' })
  await assert.rejects(updateCopyStatus('previous', { action: 'pause', environment: 'testnet' }), { code: 'ENVIRONMENT_CHANGED' })
  assert.equal(transport.mock.callCount(), 0)
})

test('只对服务端确认失效的会话触发重新读取', async t => {
  const tokens = []
  setUnauthorizedHandler(token => tokens.push(token))
  t.after(() => setUnauthorizedHandler())
  let code = 'BINANCE_REJECTED'
  t.mock.method(globalThis, 'fetch', () => Response.json({ code }, { status: 401 }))
  await assert.rejects(getCopyStatus('valid-session'))
  code = 'UNAUTHORIZED'
  await assert.rejects(getCopyStatus('expired-session'))
  assert.deepEqual(tokens, ['expired-session'])
})

test('只允许已验证的实盘旧工作区恢复待核实订单', async t => {
  const oldId = 'bound-' + 'e'.repeat(64)
  const serverReply = { ...session, id: 'uid:42', uid: '42', issuer: 'live', environment: 'live', previousWorkspaceId: oldId }
  const records = new Map()
  t.mock.method(globalThis, 'fetch', () => Response.json({ session: { ...serverReply, apiSecret: 'unexpected' } }))
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key),
  } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else delete globalThis.sessionStorage
  })
  const result = await getLocalSession()
  assert.deepEqual(result, serverReply)
  const prior = pendingOrderKey(oldId, 'live', 'spot')
  const current = pendingOrderKey(result.id, 'live', 'spot')
  const order = { clientOrderId: 'original', symbol: 'BTCUSDT' }
  writePending(prior, order)
  restorePreviousPending(result)
  assert.equal(readPending(prior), null)
  assert.deepEqual(readPending(current), order)
  serverReply.environment = 'testnet'
  serverReply.id = 'uid:spot-testnet:42'
  serverReply.issuer = 'spot-testnet'
  await assert.rejects(getLocalSession(), { code: 'INVALID_LOCAL_SESSION' })
  assert.equal(readPending(pendingOrderKey(serverReply.id, 'testnet', 'spot')), null)
  writePending(current, null)
})
