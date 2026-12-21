import { randomBytes, randomUUID } from 'node:crypto'
import {
  encodeFunctionData, encodePacked, erc20Abi, formatEther, formatUnits, getAddress, keccak256,
  padHex, parseAbi, parseSignature, parseUnits, stringToHex,
} from 'viem'
import { ApiError } from '../worker/trading.js'

// Circle's self-submitted CCTP route. Never accept contracts, hook data, a recipient,
// RPC endpoints or transaction fields from the browser.
// https://developers.circle.com/cctp/references/hypercore-contract-addresses
const rpcUrl = 'https://arb1.arbitrum.io/rpc'
const feeUrl = 'https://iris-api.circle.com/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true'
const chainId = 42161
const usdc = getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831')
const extension = getAddress('0xa95d9c1f655341597c94393fddc30cf3c08e4fce')
const forwarder = padHex('0xb21d281dedb17ae5b501f6aa8256fe38c4e45757', { size: 32 })
const abi = parseAbi([
  'function token() view returns (address)',
  'function batchDepositForBurnWithAuth((uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32),(uint256,uint32,bytes32,bytes32,uint256,uint32,bytes))',
])
const types = { ReceiveWithAuthorization: [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
] }
const usdcText = value => formatUnits(value, 6)
const busy = () => new ApiError(409, 'HL_DEPOSIT_PENDING', '这笔充值仍待确认，请刷新并核对原交易，勿重复提交。')
const expired = () => new ApiError(409, 'HL_DEPOSIT_EXPIRED', '充值预览已过期或余额、网络费、账户有变化，请重新预览。')
const unavailable = () => new ApiError(502, 'HL_DEPOSIT_UNAVAILABLE', '暂时无法核实 Arbitrum 网络或 Circle 费用，请稍后刷新。')
function integer(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw unavailable()
  return BigInt(value)
}

async function depositData(signer, amount, fee, expiresAt) {
  const validBefore = BigInt(Math.floor(expiresAt / 1000))
  const nonce = '0x' + randomBytes(32).toString('hex')
  const signature = await signer.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId, verifyingContract: usdc },
    types, primaryType: 'ReceiveWithAuthorization',
    message: { from: signer.address, to: extension, value: amount, validAfter: 0n, validBefore, nonce },
  })
  const { r, s, yParity } = parseSignature(signature)
  // Version 0, 24-byte payload = same wallet address + perpetual DEX 0.
  const hook = encodePacked(['bytes24', 'uint32', 'uint32', 'address', 'uint32'],
    [padHex(stringToHex('cctp-forward'), { size: 24, dir: 'right' }), 0, 24, signer.address, 0])
  return encodeFunctionData({ abi, functionName: 'batchDepositForBurnWithAuth', args: [
    [amount, 0n, validBefore, nonce, 27 + yParity, r, s],
    [amount, 19, forwarder, forwarder, fee, 1000, hook],
  ] })
}

export function createHyperliquidDeposits({ fetchExchange, getStore, wallets, connect, now }) {
  const store = () => getStore().hyperliquidWallets
  const previews = new Map()
  const submitting = new Set()

  async function request(url, payload, retry = true) {
    try {
      const response = await fetchExchange(new URL(url), {
        redirect: 'error', signal: AbortSignal.timeout(9000),
        ...(payload && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
      })
      if (!response.ok) {
        if (response.status < 500) retry = false
        throw unavailable()
      }
      return await response.json()
    } catch {
      // Only retry public balance/fee queries. Never automatically resend a signed payload.
      if (retry && (url === feeUrl || ['eth_chainId', 'eth_call', 'eth_getBalance', 'eth_gasPrice'].includes(payload?.method))) {
        return request(url, payload, false)
      }
      throw unavailable()
    }
  }

  async function rpc(method, params = []) {
    const reply = await request(rpcUrl, { jsonrpc: '2.0', id: 1, method, params })
    if (reply?.jsonrpc !== '2.0' || reply.id !== 1 || reply.error || !Object.hasOwn(reply, 'result')) throw unavailable()
    return reply.result
  }

  async function chainState(address) {
    const [chain, token, balance, native, price, fees] = await Promise.all([
      rpc('eth_chainId'),
      rpc('eth_call', [{ to: extension, data: encodeFunctionData({ abi, functionName: 'token' }) }, 'latest']),
      rpc('eth_call', [{ to: usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [address] }) }, 'latest']),
      rpc('eth_getBalance', [address, 'latest']), rpc('eth_gasPrice'), request(feeUrl),
    ])
    const fast = Array.isArray(fees) && fees.find(row => row?.finalityThreshold === 1000)
    const fee = fast?.forwardFee?.high
    if (integer(chain) !== BigInt(chainId) || integer(token) !== BigInt(usdc) || integer(price) <= 0n ||
      fast?.minimumFee !== 0 || !Number.isSafeInteger(fee) || fee < 0) throw unavailable()
    return { balance: integer(balance), eth: integer(native), gasPrice: integer(price), fee: BigInt(fee) }
  }

  async function latest(owner) {
    const row = store().lastDeposit(owner)
    if (!row || !['pending', 'unverified'].includes(row.status)) return row
    const receipt = await rpc('eth_getTransactionReceipt', [row.hash])
    if (receipt) {
      if (receipt.transactionHash !== row.hash || receipt.from?.toLowerCase() !== owner ||
        receipt.to?.toLowerCase() !== extension.toLowerCase() || !['0x0', '0x1'].includes(receipt.status)) throw unavailable()
      row.status = receipt.status === '0x1' ? 'confirmed' : 'failed'
    } else {
      if (row.status === 'unverified' || now() <= row.expiresAt + 60_000) return row
      const block = await rpc('eth_getBlockByNumber', ['latest', false])
      if (integer(block?.timestamp) * 1000n <= BigInt(row.expiresAt + 60_000)) return row
      row.status = 'unverified'
    }
    store().settleDeposit(row.hash, row.status)
    return row
  }

  async function verifyOwner(owner) {
    const role = await connect('mainnet').accountInfo(owner, 'userRole')
    if (!['missing', 'user'].includes(role?.role)) {
      throw new ApiError(409, 'HL_DEPOSIT_ADDRESS', '请使用自己的主钱包，不能向 API 钱包、子账户或金库直接充值。')
    }
  }

  async function checkSource(owner) {
    const [state, row, pending, mined] = await Promise.all([
      chainState(owner), latest(owner), rpc('eth_getTransactionCount', [owner, 'pending']),
      rpc('eth_getTransactionCount', [owner, 'latest']), verifyOwner(owner),
    ])
    if (row?.status === 'pending' || integer(pending) !== integer(mined)) throw busy()
    const nonce = Number(integer(pending))
    if (!Number.isSafeInteger(nonce)) throw unavailable()
    return { ...state, nonce, lastHash: row?.hash }
  }

  async function preview(owner, amount) {
    if (submitting.has(owner)) throw busy()
    if (typeof amount !== 'string' || !/^(0|[1-9]\d{0,13})(\.\d{1,6})?$/.test(amount)) {
      throw new ApiError(400, 'HL_DEPOSIT_AMOUNT', '请输入 USDC 金额，最多 6 位小数。')
    }
    const units = parseUnits(amount, 6)
    const { fee, balance, eth, gasPrice, nonce, lastHash } = await checkSource(owner)
    if (units <= fee || units > balance) throw new ApiError(400, 'HL_DEPOSIT_AMOUNT', '金额须高于转发费且不超过钱包的原生 USDC 余额。')
    if (!eth) throw new ApiError(400, 'HL_DEPOSIT_GAS', '请先向同一钱包转入 Arbitrum One 上的 ETH 支付网络费。')
    const maxPrice = gasPrice * 2n
    const maxCost = maxPrice * 1_500_000n
    const budget = eth < maxCost ? eth : maxCost
    const quote = { id: randomUUID(), address: owner, amount: usdcText(units), fee: usdcText(fee), received: usdcText(units - fee),
      maxGas: formatEther(budget), expiresAt: now() + 120_000 }
    previews.set(owner, { quote, units, fee, nonce, maxPrice, budget, lastHash })
    return quote
  }

  async function send(owner, input) {
    const draft = previews.get(owner)
    if (!draft || draft.quote.id !== input.id || draft.quote.expiresAt <= now()) throw expired()
    if (submitting.has(owner)) throw busy()
    previews.delete(owner)
    submitting.add(owner)
    const { quote, units, fee, nonce, maxPrice, budget, lastHash } = draft
    try {
      const signer = await wallets.depositSigner(owner, input.password, quote)
      const state = await checkSource(owner)
      if (signer.address.toLowerCase() !== owner || state.nonce !== nonce || state.lastHash !== lastHash ||
        state.balance < units || state.fee !== fee || state.gasPrice > maxPrice || quote.expiresAt <= now()) throw expired()
      const expiresAt = now() + 300_000
      const data = await depositData(signer, units, fee, expiresAt)
      let estimate
      try {
        estimate = integer(await rpc('eth_estimateGas', [{ from: owner, to: extension, data, value: '0x0' }]))
      } catch {
        throw new ApiError(409, 'HL_DEPOSIT_SIMULATION', '充值模拟失败，未广播交易。请核对 ETH、USDC 余额与网络状态。')
      }
      const gas = estimate * 12n / 10n
      if (estimate < 21_000n || gas > 1_500_000n) throw unavailable()
      const price = budget / gas < maxPrice ? budget / gas : maxPrice
      if (price < state.gasPrice || gas * price > state.eth) throw new ApiError(409, 'HL_DEPOSIT_GAS', 'ETH 余额不足或网络费上涨，请重新预览。')
      const raw = await signer.signTransaction({ chainId, type: 'eip1559', nonce, to: extension, value: 0n,
        gas, maxPriorityFeePerGas: 0n, maxFeePerGas: price, data })
      const hash = keccak256(raw)
      if (integer(await rpc('eth_getTransactionCount', [owner, 'pending'])) !== BigInt(nonce) || quote.expiresAt <= now()) throw expired()
      // Reserve the locally derived hash before broadcasting. A lost RPC receipt must never cause a second transaction.
      if (!store().addDeposit(hash, owner, quote.amount, quote.fee, now(), expiresAt)) throw busy()
      const response = await rpc('eth_sendRawTransaction', [raw]).catch(() => null)
      return { hash, accepted: response === hash }
    } finally { submitting.delete(owner) }
  }

  return async function deposit(path, target, input) {
    if (target.network !== 'mainnet' || !target.local || target.address !== target.owner || input.wallet !== target.owner) {
      throw new ApiError(403, 'HL_DEPOSIT_TARGET', '仅支持本机管理的主网主钱包向同地址的永续账户充值。')
    }
    const owner = target.owner
    if (path === 'deposit-preview') return preview(owner, input.amount)
    if (path === 'deposit-submit') return send(owner, input)
    const [state, last] = await Promise.all([chainState(owner).catch(() => null),
      latest(owner).catch(() => store().lastDeposit(owner)), verifyOwner(owner)])
    return { address: getAddress(owner), last, balances: state && { usdc: usdcText(state.balance), eth: formatEther(state.eth), fee: usdcText(state.fee) } }
  }
}
