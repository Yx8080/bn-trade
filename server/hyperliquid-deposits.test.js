import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decodeAbiParameters, keccak256, parseAbiParameters, parseTransaction, recoverTransactionAddress,
  recoverTypedDataAddress, toFunctionSelector, toHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createHyperliquidTrading, hyperliquidTradingPrefix } from './hyperliquid-trading.js'

const key = '0x' + '42'.repeat(32)
const owner = privateKeyToAccount(key).address.toLowerCase()
const extension = '0xA95d9c1F655341597C94393fDdc30cf3c08E4fcE'
const usdc = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const forwarder = '0x' + '0'.repeat(24) + 'b21D281DEdb17AE5B501F6AA8256fe38C4e45757'.toLowerCase()
const password = 'isolated wallet fixture'
const account = { network: 'mainnet', address: owner, wallet: owner }

async function setup(t) {
  const db = createLocalOrderDb(':memory:')
  const remote = { calls: [], fee: 200000, now: 1_800_000_000_000, nonce: 7, role: 'missing', chain: 42161,
    eth: 10n ** 16n, usdc: 100_000_000n, sent: [], receipt: null }
  async function fetchExchange(url, options) {
    if (url.hostname === 'iris-api.circle.com') {
      assert.equal(url.pathname + url.search, '/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true')
      return Response.json([{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { high: remote.fee } }])
    }
    const body = JSON.parse(options.body)
    if (url.hostname === 'api.hyperliquid.xyz') {
      assert.equal(url.pathname, '/info')
      if (body.type === 'subAccounts') return Response.json([{ master: owner, name: 'Sub', subAccountUser: '0x' + '33'.repeat(20) }])
      assert.deepEqual(body, { type: 'userRole', user: owner })
      return Response.json({ role: remote.role })
    }
    assert.equal(url.href, 'https://arb1.arbitrum.io/rpc')
    remote.calls.push(body.method)
    const result = value => Response.json({ id: body.id, jsonrpc: '2.0', result: value })
    const [arg] = body.params
    switch (body.method) {
      case 'eth_chainId': return result(toHex(remote.chain))
      case 'eth_getBalance':
        if (remote.balanceFailures > 0) {
          remote.balanceFailures--
          throw new Error('Balance query interrupted')
        }
        return result(toHex(remote.eth))
      case 'eth_getBlockByNumber': return result({ timestamp: toHex(Math.floor(remote.now / 1000)) })
      case 'eth_getTransactionCount': return result(toHex(remote.nonce))
      case 'eth_gasPrice': return result(toHex(20_000_000))
      case 'eth_call':
        if (arg.to === extension && arg.data === toFunctionSelector('token()')) return result(toHex(BigInt(usdc), { size: 32 }))
        assert.equal(arg.to.toLowerCase(), usdc.toLowerCase())
        assert.equal(arg.data, '0x70a08231' + owner.slice(2).padStart(64, '0'))
        return result(toHex(remote.usdc, { size: 32 }))
      case 'eth_estimateGas':
        if (remote.revert) throw new Error('simulation failed')
        remote.simulated = arg
        return result(toHex(250000))
      case 'eth_sendRawTransaction':
        remote.sent.push(arg)
        if (remote.lost) throw new Error('No receipt')
        return result(keccak256(arg))
      case 'eth_getTransactionReceipt': return result(remote.receipt)
      default: throw new Error('Unexpected request')
    }
  }
  const trading = createHyperliquidTrading({ env: {}, getStore: () => db, now: () => remote.now, fetchExchange })
  t.after(async () => { await trading.close(); db.close() })
  const call = async (path, data, status = 200) => {
    const response = await trading.handle(new Request('http://localhost' + hyperliquidTradingPrefix + path, data ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    } : undefined))
    const json = await response.json()
    assert.equal(response.status, status, json.message)
    return json
  }
  await call('wallet-import', { name: 'Test', privateKey: key, password }, 201)
  const read = () => call('deposit?' + new URLSearchParams(account))
  const preview = (amount = '12.34', status) => call('deposit-preview', { ...account, amount }, status)
  const send = (id, status) => call('deposit-submit', { ...account, id, password }, status)
  return { remote, call, read, preview, send }
}

test('only retries balance reads and preserves the last hash through a temporary RPC failure', async t => {
  const { remote, read, preview, send } = await setup(t)
  remote.balanceFailures = 1
  assert.equal((await read()).balances.usdc, '100')
  assert.equal(remote.calls.filter(method => method === 'eth_getBalance').length, 2)
  remote.lost = true
  const { hash } = await send((await preview()).id)
  remote.balanceFailures = 2
  const interrupted = await read()
  assert.equal(interrupted.balances, null)
  assert.equal(interrupted.last.hash, hash)
  assert.equal(interrupted.last.status, 'pending')
  remote.now += 361000
  assert.equal((await read()).last.status, 'unverified')
  remote.receipt = { transactionHash: hash, to: extension, from: owner, status: '0x1' }
  assert.equal((await read()).last.status, 'confirmed')
  remote.receipt = null
  assert.equal((await read()).last.status, 'confirmed')
  assert.equal(remote.sent.length, 1)
})

test('deposit previews are unsigned and enforce the chain, master, asset, fee, balance, expiry and approval', async t => {
  const { remote, call, preview, send } = await setup(t)
  await call('deposit-preview', { ...account, network: 'testnet', amount: '12' }, 403)
  await call('deposit-preview', { ...account, address: '0x' + '33'.repeat(20), amount: '12' }, 403)
  await preview('1.2345678', 400)
  await preview('0.2', 400)
  await preview('101', 400)
  remote.role = 'agent'
  await preview('10', 409)
  remote.role = 'user'
  remote.chain = 1
  await preview('10', 502)
  remote.chain = 42161
  remote.eth = 0n
  await preview('10', 400)
  remote.eth = 10n ** 16n
  const draft = await preview()
  await call('deposit-submit', { ...account, id: draft.id, password: 'incorrect deposit password' }, 403)
  const stale = await preview()
  remote.now += 130000
  await send(stale.id, 409)
  const changed = await preview()
  remote.fee += 100000
  await send(changed.id, 409)
  assert.equal(remote.calls.includes('eth_estimateGas'), false)
  remote.revert = true
  await send((await preview()).id, 409)
  assert.equal(remote.sent.length, 0)
})

test('a mock Arbitrum deposit signs one exact USDC transfer to the same HyperCore perp address and reconciles a lost receipt', async t => {
  const { remote, preview, read, send } = await setup(t)
  const state = await read()
  assert.deepEqual(state.balances, { usdc: '100', eth: '0.01', fee: '0.2' })
  const quote = await preview()
  assert.equal(quote.received, '12.14')
  assert.equal(quote.address, owner)
  assert.equal(remote.sent.length, 0)
  remote.lost = true
  const reply = await send(quote.id)
  assert.equal(reply.accepted, false)
  await send(quote.id, 409)
  await preview('10', 409)
  assert.equal(remote.sent.length, 1)
  const [serializedTransaction] = remote.sent
  const transaction = parseTransaction(serializedTransaction)
  assert.equal(keccak256(serializedTransaction), reply.hash)
  assert.equal((await recoverTransactionAddress({ serializedTransaction })).toLowerCase(), owner)
  assert.equal(transaction.chainId, 42161)
  assert.equal(transaction.to.toLowerCase(), extension.toLowerCase())
  assert.equal(transaction.nonce, 7)
  assert.equal(transaction.value ?? 0n, 0n)
  assert.equal(transaction.data, remote.simulated.data)
  assert.equal(transaction.data.slice(0, 10), toFunctionSelector('batchDepositForBurnWithAuth((uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32),(uint256,uint32,bytes32,bytes32,uint256,uint32,bytes))'))
  const [auth, burn] = decodeAbiParameters(parseAbiParameters(
    '(uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32),(uint256,uint32,bytes32,bytes32,uint256,uint32,bytes)'),
  '0x' + transaction.data.slice(10))
  const [value, validAfter, validBefore, nonce, v, r, s] = auth
  assert.equal(value, 12_340_000n)
  assert.equal(validBefore, BigInt(remote.now / 1000 + 300))
  assert.equal((await recoverTypedDataAddress({
    domain: { name: 'USD Coin', version: '2', chainId: 42161, verifyingContract: usdc.toLowerCase() },
    primaryType: 'ReceiveWithAuthorization',
    types: { ReceiveWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    ] },
    message: { from: owner, to: extension, value, validAfter, validBefore, nonce },
    signature: { v: BigInt(v), r, s },
  })).toLowerCase(), owner)
  assert.deepEqual(burn, [value, 19, forwarder, forwarder, 200000n, 1000,
    toHex('cctp-forward').padEnd(50, '0') + '0000000000000018' + owner.slice(2) + '00000000'])
  assert.equal((await read()).last.status, 'pending')
  remote.receipt = { transactionHash: reply.hash, to: extension, from: owner, status: '0x1' }
  assert.equal((await read()).last.status, 'confirmed')
  assert.equal(remote.sent.length, 1)
})
