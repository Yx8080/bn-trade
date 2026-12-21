import assert from 'node:assert/strict'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import { ApproveAgentTypes } from '@nktkas/hyperliquid/api/exchange'
import { createL1ActionHash } from '@nktkas/hyperliquid/signing'
import { recoverTypedDataAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createHyperliquidCopyExchange } from './hyperliquid-copy-exchange.js'
import { createHyperliquidTrading, hyperliquidTradingPrefix } from './hyperliquid-trading.js'

const network = 'testnet'
const password = 'local test fixture password'
const zero = '0x' + '00'.repeat(20)
const leader = '0x' + 'ac'.repeat(20)
const portfolioId = 'hyperliquid:' + leader
const child = '0x' + 'be'.repeat(20)
const other = '0x' + 'ef'.repeat(20)
const fixtureKey = '0x' + '12'.repeat(32)
const fixtureOwner = privateKeyToAccount(fixtureKey).address.toLowerCase()
const fixtureAgent = '0x' + '31'.repeat(32)
const fixtureAgentAddress = privateKeyToAccount(fixtureAgent).address.toLowerCase()

function fixture() {
  const agents = new Map()
  const subaccounts = new Map()
  const referrals = new Map()
  const actions = []
  const leverage = new Map()
  const positions = new Map()
  const symbols = ['BTC', 'ETH', 'SOL']
  const json = info => Response.json(info)
  const reply = (type, data) => json({ status: 'ok', response: { type, data } })
  const fetchExchange = async (url, options) => {
    assert.equal(url.origin, 'https://api.hyperliquid-testnet.xyz')
    const input = JSON.parse(options.body)
    if (url.pathname === '/info') {
      switch (input.type) {
        case 'userRole': return json(agents.has(input.user) ? { role: 'agent', data: { user: agents.get(input.user) } } : { role: 'missing' })
        case 'subAccounts': return json(subaccounts.get(input.user) ?? null)
        case 'activeAssetData': return json({ user: input.user, coin: input.coin,
          leverage: leverage.get(input.user + input.coin) ?? { type: 'isolated', value: 2 } })
        case 'referral': return json({ referredBy: referrals.get(input.user) ?? null, referrerState: { stage: 'needToCreateCode' } })
        case 'metaAndAssetCtxs': return json([{ universe: symbols.map(name => ({ name, maxLeverage: 10, szDecimals: 3 })) },
          symbols.map(() => ({ markPx: '101', midPx: '100.5' }))])
        case 'clearinghouseState': return json({ assetPositions: [...(positions.get(input.user)?.values() ?? [])].map(position => ({ position })),
          marginSummary: { accountValue: '1000', totalMarginUsed: '0' }, withdrawable: '1000', time: Date.now() })
        case 'userAbstraction': return json('default')
        case 'frontendOpenOrders': return json([])
        case 'l2Book': return json({ coin: input.coin, time: Date.now(), levels: [[{ px: '100' }], [{ px: '101' }]] })
        default: throw new Error('Unexpected mock info query: ' + input.type)
      }
    }
    assert.equal(url.pathname, '/exchange')
    const { action, signature: rawSignature, vaultAddress } = input
    const signature = { ...rawSignature, v: BigInt(rawSignature.v) }
    if (action.type === 'approveAgent') {
      assert.equal(action.hyperliquidChain, 'Testnet')
      assert.equal(action.nonce, input.nonce)
      const owner = (await recoverTypedDataAddress({
        domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: Number(action.signatureChainId), verifyingContract: zero },
        types: ApproveAgentTypes, primaryType: 'HyperliquidTransaction:ApproveAgent', message: action, signature,
      })).toLowerCase()
      agents.set(action.agentAddress, owner)
      actions.push({ action, owner })
      return reply('default')
    }
    const signer = (await recoverTypedDataAddress({
      domain: { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: zero },
      types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
      primaryType: 'Agent', message: { source: 'b', connectionId: createL1ActionHash(input) }, signature,
    })).toLowerCase()
    const owner = agents.get(signer) ?? signer
    actions.push({ action, owner, vaultAddress })
    if (action.type === 'updateLeverage') {
      leverage.set((vaultAddress ?? owner) + symbols[action.asset], { type: action.isCross ? 'cross' : 'isolated', value: action.leverage })
      return reply('default')
    }
    if (action.type === 'setReferrer') {
      assert.equal(owner, signer)
      referrals.set(signer, { code: action.code, referrer: other })
      return reply('default')
    }
    assert.equal(action.type, 'order')
    const account = vaultAddress ?? owner
    const current = positions.get(account) ?? new Map()
    positions.set(account, current)
    const order = action.orders[0]
    const coin = symbols[order.a]
    if (order.r) current.delete(coin)
    else current.set(coin, { coin, szi: order.b ? order.s : '-' + order.s, entryPx: order.p, unrealizedPnl: '0',
      leverage: { type: 'cross', value: 3 }, liquidationPx: null })
    return reply('order', { statuses: [{ filled: { oid: 400 + actions.length, totalSz: order.s, avgPx: order.p, cloid: order.c } }] })
  }
  return { fetchExchange, agents, subaccounts, referrals, actions }
}

function workspace(filename, remote, env = {}, confirmExport = async () => false) {
  const db = createLocalOrderDb(filename)
  const trading = createHyperliquidTrading({ env: { HYPERLIQUID_NETWORK: network, ...env },
    fetchExchange: remote.fetchExchange, getStore: () => db, confirmExport })
  const request = (path, data) => trading.handle(new Request('http://localhost' + hyperliquidTradingPrefix + path, data ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  } : undefined))
  const call = async (path, data, status = 200) => {
    const response = await request(path, data)
    const result = await response.json()
    assert.equal(response.status, status, result.message)
    return result
  }
  return { db, call, trading, async close() { await trading.close(); db.close() } }
}

test('Windows generates wallets from a name alone and protects both keys across restarts', {
  skip: process.platform !== 'win32',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-windows-wallet-'))
  const file = join(directory, 'wallets.sqlite')
  const remote = fixture()
  const confirmations = []
  let allowExport = false
  const open = () => workspace(file, remote, {}, async address => {
    confirmations.push(address)
    return allowExport
  })
  let service = open()
  t.after(async () => {
    await service.close()
    await unlink(file)
    await rmdir(directory)
  })
  const created = await service.call('wallet-create', { name: 'Windows' }, 201)
  assert.deepEqual(Object.keys(created).sort(), ['address', 'name'])
  assert.equal(remote.actions.length, 0)
  const primary = { network, wallet: created.address, address: created.address }
  const store = service.db.hyperliquidWallets
  const secret = store.wallet(created.address).secret
  assert.ok(secret.startsWith('dpapi:v1:'))
  await service.call('wallet-import', { name: 'Imported', privateKey: fixtureKey }, 400)
  await service.call('wallet-import', { name: 'Imported', privateKey: fixtureKey, password }, 201)
  const list = await service.call('wallets?network=testnet')
  assert.equal(list.creationProtection, 'windows')
  assert.equal(list.wallets.find(row => row.address === primary.wallet).requiresPassword, false)
  assert.equal(list.wallets.find(row => row.address === fixtureOwner).requiresPassword, true)
  assert.ok(!JSON.stringify(list).includes(secret))
  await service.call('wallet-export', { wallet: fixtureOwner }, 400)
  const denied = await service.call('wallet-export', primary, 403)
  assert.equal(denied.code, 'HL_EXPORT_CANCELED')
  assert.ok(!Object.hasOwn(denied, 'privateKey'))
  assert.deepEqual(confirmations, [created.address])
  const agent = await service.call('wallet-authorize', primary)
  assert.equal(remote.agents.get(agent.address), primary.wallet)
  assert.ok(store.agent(network, primary.wallet).secret.startsWith('dpapi:v1:'))
  const referral = await service.call('referral-bind', { ...primary, referral: 'EXAMPLE' })
  assert.equal(referral.referredBy.code, 'EXAMPLE')
  await service.close()

  service = open()
  assert.equal((await service.call('settings?' + new URLSearchParams(primary))).canTrade, false)
  assert.equal((await service.call('wallet-unlock', primary)).address, agent.address)
  assert.equal((await service.call('settings?' + new URLSearchParams(primary))).canTrade, true)
  assert.equal(remote.actions.filter(row => row.action.type === 'approveAgent').length, 1)
  allowExport = true
  const { privateKey } = await service.call('wallet-export', primary)
  assert.equal(privateKeyToAccount(privateKey).address.toLowerCase(), primary.wallet)
  assert.ok(!secret.includes(privateKey))
  assert.deepEqual(confirmations, [created.address, created.address])
  service.db.hyperliquidWallets.add(other, 'Swapped ciphertext', secret, Date.now())
  assert.equal((await service.call('wallet-export', { wallet: other }, 403)).code, 'HL_WINDOWS_KEY_LOCKED')
})

test('wallets stay encrypted across restarts, use the correct subaccount and bind only the selected main wallet', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-hyperliquid-'))
  const file = join(directory, 'wallets.sqlite')
  const remote = fixture()
  let service = workspace(file, remote)
  t.after(async () => {
    await service.close()
    await unlink(file)
    await rmdir(directory)
  })
  const created = await service.call('wallet-create', { name: 'Generated', password }, 201)
  const primary = { network, wallet: created.address, address: created.address }
  const secondary = await service.call('wallet-import', { name: 'Imported', privateKey: fixtureKey, password }, 201)
  assert.equal(secondary.address, fixtureOwner)
  const key = (await service.call('wallet-export', { ...primary, password })).privateKey
  assert.equal(privateKeyToAccount(key).address.toLowerCase(), primary.address)
  assert.equal(service.db.hyperliquidWallets.wallet(primary.address).secret.includes(key), false)
  assert.equal(service.db.hyperliquidWallets.wallet(secondary.address).secret.includes(fixtureKey), false)
  assert.ok((await service.call('wallets')).wallets.every(wallet => wallet.requiresPassword))
  await service.call('wallet-export', primary, 400)
  await service.call('wallet-export', { ...primary, password: 'incorrect password value' }, 403)
  const agent = await service.call('wallet-authorize', { ...primary, password })
  assert.equal(remote.agents.get(agent.address), primary.address)
  assert.equal(remote.actions[0].owner, primary.address)
  assert.equal((await service.call('wallets?network=testnet')).wallets.length, 2)

  remote.subaccounts.set(primary.address, [{ master: primary.address, subAccountUser: child, name: 'Side account' }])
  const account = { ...primary, address: child }
  assert.equal((await service.call('wallet-accounts?' + new URLSearchParams(primary))).length, 2)
  await service.call('account?' + new URLSearchParams({ ...account, wallet: secondary.address }), undefined, 403)
  assert.equal((await service.call('settings?' + new URLSearchParams(account))).canTrade, true)
  const preview = await service.call('preview', { ...account, coin: 'BTC', side: 'buy', size: '0.2', type: 'market', reduceOnly: false })
  await service.call('order', { ...primary, clientOrderId: preview.clientOrderId }, 409)
  await service.call('order', { ...account, clientOrderId: preview.clientOrderId }, 201)
  assert.equal(remote.actions.at(-1).vaultAddress, child)
  assert.equal(remote.actions.at(-1).owner, primary.address)

  await service.call('referral-bind', { ...primary, password, referral: 'https://app.hyperliquid.xyz/join/WRONGNET' }, 400)
  const referral = await service.call('referral-bind', { ...primary, password, referral: 'https://app.hyperliquid-testnet.xyz/join/EXAMPLE' })
  assert.equal(referral.referredBy.code, 'EXAMPLE')
  await service.call('referral-bind', { ...primary, password, referral: 'ANOTHER' }, 409)
  assert.equal(remote.actions.filter(row => row.action.type === 'setReferrer').length, 1)
  assert.equal(remote.referrals.has(secondary.address), false)

  await service.close()
  service = workspace(file, remote)
  assert.equal((await service.call('settings?' + new URLSearchParams(primary))).canTrade, false)
  assert.equal((await service.call('wallet-export', { ...primary, password })).privateKey, key)
  await service.call('wallet-unlock', primary, 400)
  assert.equal((await service.call('wallet-unlock', { ...primary, password })).address, agent.address)
  assert.equal((await service.call('settings?' + new URLSearchParams(account))).canTrade, true)
  assert.equal(remote.actions.filter(row => row.action.type === 'approveAgent').length, 1)
})

async function until(read, predicate) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const value = await read()
    if (predicate(value)) return value
    await tick()
  }
  assert.fail('Follow order did not complete')
}

test('a read-only account can save selected markets and leverage without starting or authorizing trades', async t => {
  const remote = fixture()
  const service = workspace(':memory:', remote, { HYPERLIQUID_ACCOUNT_ADDRESS: fixtureOwner })
  t.after(() => service.close())
  service.db.monitorWatchlists.replace(undefined, [portfolioId], {}, {})
  const target = { network, address: fixtureOwner }
  const config = { portfolioIds: [portfolioId], symbols: ['btc', 'BTC', 'SOL'], leverage: 4, amount: 100, stopLoss: 20,
    maxPositions: 3, maxSlippagePercent: 0.5, maxDelaySeconds: 15 }
  const save = { ...target, action: 'save', config }
  for (const leverage of [0, 2.1, 11, '2']) {
    assert.equal((await service.call('copy-control', { ...save, config: { ...config, leverage } }, 400)).code, 'HL_COPY_LEVERAGE')
  }
  await service.call('copy-control', { ...save, config: { ...config, symbols: ['UNKNOWN'] } }, 400)
  await service.call('copy-control', save)
  const state = await service.call('copy?' + new URLSearchParams(target))
  assert.equal(state.enabled, false)
  assert.equal(state.ready, false)
  assert.equal(state.config.leverage, 4)
  assert.deepEqual(state.config.symbols, ['BTC', 'SOL'])
  assert.deepEqual(service.db.copy.ready('hyperliquid:testnet', Date.now()), [])
  await service.call('copy-control', { ...save, action: 'start' }, 403)
  assert.equal(remote.actions.length, 0)
})

test('copy does not order if a leverage change is unverified, the mode changes or the signal expires during the update', async () => {
  for (const mismatch of ['leverage', 'mode', 'deadline']) {
    let at = 10000
    let updates = 0
    let orders = 0
    const exchange = {
      marketFor: () => ({ sizeDecimals: 3, maxLeverage: 10 }),
      info: () => ({ coin: 'BTC', time: at, levels: [[{ px: '100' }], [{ px: '101' }]] }),
      clearinghouse: () => ({ assetPositions: [] }),
      accountInfo: (user, type) => type === 'frontendOpenOrders' ? [] : {
        user, coin: 'BTC', leverage: { type: updates && mismatch === 'mode' ? 'cross' : 'isolated',
          value: updates && mismatch !== 'leverage' ? 4 : 2 },
      },
      updateLeverage: () => {
        updates++
        if (mismatch === 'deadline') at += 5000
      },
      submit: () => { orders++ },
    }
    const copy = createHyperliquidCopyExchange({ exchange, target: { address: fixtureOwner }, config: { leverage: 4 },
      withSymbol: (_db, _target, _symbol, run) => run(), wallets: { verifyAgent() {} }, now: () => at })
    await assert.rejects(copy.open('BTC', 'LONG', 100, 'fixture', null, null, { flat: true },
      { leadPrice: '101', maxSlippagePercent: 0.5, deadline: at + 5000 }),
    { code: mismatch === 'deadline' ? 'COPY_SIGNAL_EXPIRED' : 'HL_COPY_LEVERAGE', definite: true })
    assert.equal(updates, 1)
    assert.equal(orders, 0)
  }
})

for (const leverage of [null, 4]) test('filtered live copy, pause and reduce-only exit with leverage ' + (leverage ?? 'unchanged'), async t => {
  const at = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at })
  const remote = fixture()
  remote.agents.set(fixtureAgentAddress, fixtureOwner)
  const service = workspace(':memory:', remote, { HYPERLIQUID_ACCOUNT_ADDRESS: fixtureOwner,
    HYPERLIQUID_API_WALLET_PRIVATE_KEY: fixtureAgent })
  t.after(() => service.close())
  const { db, trading } = service
  db.monitorWatchlists.replace(undefined, [portfolioId], {}, {})
  db.hyperliquid.claim('test', at, at + 20_000)
  const archive = (fills, live) => {
    const time = Date.now()
    const state = { fillsAt: time, fillsThrough: time, wsFillsAt: time }
    db.hyperliquid.recordBatch('test', [{ address: leader, fills, state, liveOpens: new Set(live.map(fill => fill.id)) }], time)
    trading.notifyFills([leader])
  }
  const makeFill = (coin, start, side, id) => ({ id: coin + ':' + id, time: Date.now(), symbol: coin, side,
    start, quantity: 1, price: 101, notional: 101, pnl: 0 })
  archive([], [])
  const target = { network, address: fixtureOwner }
  const config = { portfolioIds: [portfolioId], symbols: ['btc', 'sol'], leverage, amount: 100, stopLoss: 20, maxPositions: 3,
    maxSlippagePercent: 0.5, maxDelaySeconds: 15 }
  await service.call('copy-control', { ...target, action: 'start', config })
  await service.call('copy-control', { ...target, action: 'save', config }, 409)
  const copy = () => service.call('copy?' + new URLSearchParams(target))
  await until(copy, state => state.lastCheck === at)
  t.mock.timers.setTime(at + 1000)
  const btc = makeFill('BTC', 0, 'B', 'one')
  const eth = makeFill('ETH', 0, 'B', 'two')
  const sol = makeFill('SOL', 0, 'B', 'snapshot')
  archive([btc, eth, sol], [btc, eth])
  const opened = await until(copy, state => state.rows.length === 1 && state.positions.length === 1)
  assert.deepEqual(opened.config.symbols, ['BTC', 'SOL'])
  assert.equal(opened.positions[0].symbol, 'BTC')
  assert.equal(opened.config.leverage, leverage)
  assert.equal(remote.actions.length, leverage ? 2 : 1)
  if (leverage) assert.deepEqual(remote.actions[0].action, { type: 'updateLeverage', asset: 0, isCross: false, leverage })
  const open = remote.actions.at(-1)
  assert.equal(open.owner, fixtureOwner)
  assert.equal(open.action.orders[0].t.limit.tif, 'Ioc')
  assert.equal(open.action.orders[0].r, false)

  await service.call('copy-control', { ...target, action: 'pause' })
  t.mock.timers.setTime(at + 2000)
  const exit = makeFill('BTC', 1, 'A', 'exit')
  archive([exit], [])
  const closed = await until(copy, state => state.rows.length === 2 && !state.positions.length)
  assert.equal(closed.enabled, false)
  assert.equal(remote.actions.length, leverage ? 3 : 2)
  assert.equal(remote.actions.at(-1).action.orders[0].r, true)
  assert.equal(remote.actions.at(-1).action.orders[0].s, open.action.orders[0].s)
  assert.equal(closed.rows[0].kind, 'close')
})
