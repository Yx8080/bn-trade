import { ApproveAgentTypes } from '@nktkas/hyperliquid/api/exchange'
import { signL1Action, signUserSignedAction } from '@nktkas/hyperliquid/signing'
import { ApiError, isPositiveDecimal } from '../worker/trading.js'
import { fetchHyperliquidInfo, parseHyperliquidPayload } from './hyperliquid-source.js'
import { invalidTradeData, isHyperliquidClientId, isHyperliquidOrderId, readOrderRow, readPerpMarkets } from './hyperliquid-trade-data.js'

const origins = new Map([
  ['mainnet', 'https://api.hyperliquid.xyz'],
  ['testnet', 'https://api.hyperliquid-testnet.xyz'],
])

export const validHyperliquidNetwork = network => origins.has(network)
export const validHyperliquidAddress = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value)
export const defaultHyperliquidAgent = name => 'TradeDesk' + name.slice(-6)
export const unknownHyperliquidAction = () =>
  new ApiError(502, 'HL_ACTION_UNKNOWN', 'Hyperliquid 回执未确认，请查询原操作。')

export function rejectedHyperliquidAction(message) {
  return new ApiError(422, 'HL_REJECTED', String(message || 'Hyperliquid 拒绝了该请求。').slice(0, 300))
}

function orderReceipt(reply, draft) {
  const statuses = reply?.data?.statuses
  const status = Array.isArray(statuses) && statuses.length === 1 ? statuses[0] : null
  if (reply?.type !== 'order' || !status) throw unknownHyperliquidAction()
  if (typeof status.error === 'string') throw rejectedHyperliquidAction(status.error)
  const { clientOrderId } = draft
  const orderId = status.filled?.oid ?? status.resting?.oid
  if (!isHyperliquidOrderId(orderId) || (status.filled?.cloid ?? status.resting?.cloid ?? clientOrderId) !== clientOrderId) {
    throw unknownHyperliquidAction()
  }
  if (status.resting && draft.type === 'limit') return { state: 'open', orderId, clientOrderId }
  const fill = status.filled
  if (!isPositiveDecimal(fill?.totalSz) || !isPositiveDecimal(fill.avgPx) || Number(fill.totalSz) > Number(draft.size)) {
    throw unknownHyperliquidAction()
  }
  return { state: 'filled', orderId, clientOrderId, filledSize: fill.totalSz, averagePrice: fill.avgPx }
}

export function createHyperliquidExchanges({ fetchExchange, getStore, now = Date.now }) {
  const networks = new Map()
  return network => {
    if (!validHyperliquidNetwork(network)) throw new ApiError(400, 'HL_INVALID_NETWORK', '请选择 Hyperliquid 主网或测试网。')
    if (!networks.has(network)) networks.set(network, connect(network))
    return networks.get(network)
  }

  function connect(network) {
    const infoUrl = new URL('/info', origins.get(network))
    const exchangeUrl = new URL('/exchange', origins.get(network))
    const isTestnet = network === 'testnet'
    let marketCache
    let pendingMarkets
    const info = body => fetchHyperliquidInfo(fetchExchange, body, undefined, infoUrl)
    const accountInfo = (address, type, extra) => info({ type, user: address, ...extra })
    const clearinghouse = address => accountInfo(address, 'clearinghouseState')
    const nonce = wallet => getStore().nextHyperliquidNonce(network, wallet.address.toLowerCase(), now())

    async function markets() {
      if (marketCache?.expiresAt > now()) return marketCache.value
      if (!pendingMarkets) {
        pendingMarkets = info({ type: 'metaAndAssetCtxs' }).then(response => {
          const value = readPerpMarkets(response)
          marketCache = { value, expiresAt: now() + 4000 }
          return value
        }).finally(() => { pendingMarkets = undefined })
      }
      return pendingMarkets
    }

    async function marketFor(coin, allowDelisted = false) {
      if (typeof coin !== 'string' || !coin || coin.length > 32) {
        throw new ApiError(400, 'HL_INVALID_MARKET', '请选择有效的 Hyperliquid 永续合约。')
      }
      const market = (await markets()).get(coin)
      if (!market || (!allowDelisted && !market.active)) {
        throw new ApiError(409, 'HL_INVALID_MARKET', '该合约当前无法在此工作台交易。')
      }
      return market
    }

    async function send(payload) {
      let data
      try {
        const response = await fetchExchange(exchangeUrl, { method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload, (_, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value),
          signal: AbortSignal.timeout(8000) })
        data = parseHyperliquidPayload(await response.text())
        if (!response.ok && data?.status !== 'err') throw unknownHyperliquidAction()
      } catch { throw unknownHyperliquidAction() }
      if (data?.status === 'err' && typeof data.response === 'string') throw rejectedHyperliquidAction(data.response)
      if (data?.status !== 'ok') throw unknownHyperliquidAction()
      return data.response
    }

    async function sign(target, action, expiresAfter) {
      const { wallet, vaultAddress } = target
      const sequence = nonce(wallet)
      const signature = await signL1Action({ wallet, action, nonce: sequence, expiresAfter, isTestnet, vaultAddress })
      return { action, nonce: sequence, signature, expiresAfter, vaultAddress }
    }

    async function submit(target, market, draft, expiresAfter) {
      const { clientOrderId } = draft
      const action = { type: 'order', orders: [{
        a: market.assetId, b: draft.side === 'buy', p: draft.price, s: draft.size, r: draft.reduceOnly,
        t: { limit: { tif: draft.type === 'market' ? 'Ioc' : 'Gtc' } }, c: clientOrderId,
      }], grouping: 'na' }
      if (expiresAfter <= now()) throw new ApiError(409, 'HL_PREVIEW_EXPIRED', '订单确认已过期。')
      const payload = await sign(target, action, expiresAfter)
      if (!getStore().reserve(network, 'hyperliquid', target.address, clientOrderId)) {
        return { state: 'pending', clientOrderId }
      }
      return orderReceipt(await send(payload), draft)
    }

    async function status(address, clientOrderId) {
      if (!isHyperliquidClientId(clientOrderId)) throw new ApiError(400, 'HL_INVALID_ID', '订单编号格式无效。')
      const result = await accountInfo(address, 'orderStatus', { oid: clientOrderId })
      if (result?.status === 'unknownOid') return { state: 'pending', clientOrderId }
      if (result?.status !== 'order' || typeof result.order?.status !== 'string' ||
        result.order.order?.cloid?.toLowerCase() !== clientOrderId) throw invalidTradeData()
      return { state: result.order.status, clientOrderId, ...readOrderRow(result.order.order) }
    }

    async function approveAgent(wallet, agentAddress, agentName) {
      const action = { type: 'approveAgent', signatureChainId: isTestnet ? '0x66eee' : '0xa4b1',
        hyperliquidChain: isTestnet ? 'Testnet' : 'Mainnet', agentAddress, agentName, nonce: nonce(wallet) }
      const signature = await signUserSignedAction({ wallet, action, types: ApproveAgentTypes })
      if ((await send({ action, nonce: action.nonce, signature }))?.type !== 'default') throw unknownHyperliquidAction()
    }

    async function act(target, action, expiresAfter = now() + 15_000) {
      return send(await sign(target, action, expiresAfter))
    }

    async function updateLeverage(target, market, mode, leverage, deadline) {
      if (!['cross', 'isolated'].includes(mode) || (mode === 'cross' && market.isolatedOnly) ||
        !Number.isInteger(leverage) || leverage < 1 || leverage > market.maxLeverage) {
        throw new ApiError(400, 'HL_INVALID_LEVERAGE', '请选择该合约支持的保证金模式和 1–' + market.maxLeverage + ' 倍杠杆。')
      }
      const response = await act(target, { type: 'updateLeverage', asset: market.assetId, isCross: mode === 'cross', leverage },
        Math.min(now() + 15_000, deadline ?? Infinity))
      if (response?.type !== 'default') throw unknownHyperliquidAction()
    }

    return { info, accountInfo, clearinghouse, markets, marketFor, submit, status, approveAgent, act, updateLeverage }
  }
}
