import { randomBytes, randomUUID } from 'node:crypto'
import { ApiError, apiErrorResponse, jsonResponse, readOrderJson } from '../worker/trading.js'
import { createHyperliquidExchanges, rejectedHyperliquidAction, unknownHyperliquidAction } from './hyperliquid-exchange.js'
import { createHyperliquidWallets } from './hyperliquid-wallets.js'
import { createHyperliquidCopy } from './hyperliquid-copy.js'
import { createHyperliquidDeposits } from './hyperliquid-deposits.js'
import {
  invalidTradeData, isHyperliquidClientId, isHyperliquidOrderId, positionSize, previewPerpOrder,
  readContractAccount, readOrderRow, readPerpBalances, readPositions, readRecentFills,
} from './hyperliquid-trade-data.js'

export const hyperliquidTradingPrefix = '/api/hyperliquid/trading/'
const readPaths = new Set(['settings', 'markets', 'account', 'contract', 'fills', 'order-status', 'wallets', 'wallet-accounts', 'referral', 'copy', 'deposit'])
const writePaths = new Set(['preview', 'order', 'cancel', 'leverage', 'wallet-create', 'wallet-import', 'wallet-authorize', 'wallet-unlock',
  'wallet-export', 'referral-bind', 'copy-control', 'deposit-preview', 'deposit-submit'])
const expiredPreview = () => new ApiError(409, 'HL_PREVIEW_EXPIRED', '订单预览已过期，请重新预览。')

export async function withHyperliquidSymbol(store, target, coin, run, now = Date.now) {
  const scope = 'hyperliquid:' + target.network
  const owner = randomUUID()
  const at = now()
  if (!store.claimFuturesSymbol(scope, target.address, coin, owner, at + 40_000, at)) {
    throw new ApiError(409, 'HL_SYMBOL_BUSY', '该账户正在处理此合约的委托，请稍后重试。')
  }
  let unknown = false
  try { return await run() } catch (error) {
    unknown = error.code === 'HL_ACTION_UNKNOWN'
    throw error
  } finally {
    if (!unknown) store.releaseFuturesSymbol(scope, target.address, coin, owner)
  }
}

export function createHyperliquidTrading({ env, fetchExchange, getStore, now = Date.now, confirmExport }) {
  const connect = createHyperliquidExchanges({ fetchExchange, getStore, now })
  const wallets = createHyperliquidWallets({ env, connect, getStore, now, confirmExport })
  const deposit = createHyperliquidDeposits({ fetchExchange, getStore, wallets, connect, now })
  const copy = createHyperliquidCopy({ connect, wallets, getStore, now, withSymbol: withHyperliquidSymbol })
  const previews = new Map()
  const submitting = new Set()

  async function settings(input) {
    const { configured } = wallets
    const network = input.network ?? configured.network
    connect(network)
    const address = input.address ?? (network === configured.network ? configured.address : null)
    const state = { network, address, canTrade: false, message: network === configured.network ? configured.message : null }
    if (!address) return state
    const target = await wallets.resolve({ ...input, network, address })
    if (target.wallet) {
      try {
        await wallets.verifyAgent(target)
        state.canTrade = true
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        state.message = error.message
      }
    }
    return state
  }

  async function openOrders(exchange, address, markets) {
    const data = await exchange.accountInfo(address, 'frontendOpenOrders')
    if (!Array.isArray(data)) throw invalidTradeData()
    return data.filter(row => markets.has(row?.coin)).map(readOrderRow).sort((a, b) => b.time - a.time)
  }

  async function account(target, exchange) {
    const { address } = target
    const markets = await exchange.markets()
    const [state, mode, orders] = await Promise.all([exchange.clearinghouse(address),
      exchange.accountInfo(address, 'userAbstraction'), openOrders(exchange, address, markets)])
    const spot = mode === 'unifiedAccount' || mode === 'portfolioMargin'
      ? await exchange.accountInfo(address, 'spotClearinghouseState') : undefined
    return { ...readPerpBalances(mode, state, spot), asOf: Number.isSafeInteger(state.time) ? state.time : now(),
      positions: readPositions(state).filter(row => markets.has(row.coin)), orders }
  }

  async function preview(input, target, exchange) {
    await wallets.verifyAgent(target)
    const market = await exchange.marketFor(input.coin)
    const [state, book] = await Promise.all([exchange.clearinghouse(target.address),
      input.type === 'market' ? exchange.info({ type: 'l2Book', coin: market.coin }) : undefined])
    const time = now()
    const current = positionSize(readPositions(state), market.coin)
    const draft = previewPerpOrder(input, market, current, book, time)
    const clientOrderId = '0x' + randomBytes(16).toString('hex')
    const receipt = { ...draft, network: target.network, address: target.address, wallet: target.owner, clientOrderId, expiresAt: time + 45_000 }
    for (const [id, previous] of previews) if (previous.expiresAt <= time) previews.delete(id)
    previews.set(clientOrderId, receipt)
    return receipt
  }

  async function submit({ clientOrderId }, target, exchange) {
    if (!isHyperliquidClientId(clientOrderId)) throw new ApiError(400, 'HL_INVALID_ID', '订单编号格式无效。')
    const draft = previews.get(clientOrderId)
    if (!draft || draft.expiresAt <= now()) throw expiredPreview()
    if (draft.network !== target.network || draft.address !== target.address || draft.wallet !== target.owner) {
      throw new ApiError(409, 'HL_TARGET_CHANGED', '交易网络或账户已变化，请重新预览。')
    }
    const store = getStore()
    if (submitting.has(clientOrderId) || store.hasOrderReservation(target.network, 'hyperliquid', target.address, clientOrderId)) {
      return jsonResponse({ state: 'pending', clientOrderId }, 202)
    }
    submitting.add(clientOrderId)
    try {
      const result = await withHyperliquidSymbol(store, target, draft.coin, async () => {
        const [market, state] = await Promise.all([exchange.marketFor(draft.coin), exchange.clearinghouse(target.address),
          wallets.verifyAgent(target, true)])
        const current = positionSize(readPositions(state), market.coin)
        if (current !== draft.currentPosition) throw new ApiError(409, 'HL_POSITION_CHANGED', '持仓数量已变化，请重新预览订单。')
        return exchange.submit(target, market, draft, Math.min(draft.expiresAt, now() + 15_000))
      }, now)
      return jsonResponse(result, result.state === 'pending' ? 202 : 201)
    } finally { submitting.delete(clientOrderId) }
  }

  async function cancel({ coin, orderId }, target, exchange) {
    if (!isHyperliquidOrderId(orderId)) throw new ApiError(400, 'HL_INVALID_ID', '订单编号格式无效。')
    const [market, orders] = await Promise.all([exchange.marketFor(coin, true),
      exchange.accountInfo(target.address, 'frontendOpenOrders'), wallets.verifyAgent(target, true)])
    if (!Array.isArray(orders)) throw invalidTradeData()
    if (!orders.some(row => row?.oid === orderId && row.coin === coin)) {
      throw new ApiError(409, 'HL_ORDER_NOT_OPEN', '该挂单已不在当前账户的未完成委托中，请刷新核实。')
    }
    const oid = Number.isSafeInteger(Number(orderId)) ? Number(orderId) : BigInt(orderId)
    const response = await exchange.act(target, { type: 'cancel', cancels: [{ a: market.assetId, o: oid }] })
    const [result] = response?.type === 'cancel' && Array.isArray(response.data?.statuses) ? response.data.statuses : []
    if (typeof result?.error === 'string') throw rejectedHyperliquidAction(result.error)
    if (result !== 'success') throw unknownHyperliquidAction()
    return { orderId, state: 'canceled' }
  }

  async function leverage({ coin, mode, leverage }, target, exchange) {
    const [market] = await Promise.all([exchange.marketFor(coin), wallets.verifyAgent(target, true)])
    await withHyperliquidSymbol(getStore(), target, coin, () => exchange.updateLeverage(target, market, mode, leverage), now)
    return { coin, mode, leverage }
  }

  async function handle(request) {
    const { pathname, searchParams } = new URL(request.url)
    const path = pathname.slice(hyperliquidTradingPrefix.length)
    const method = readPaths.has(path) ? 'GET' : writePaths.has(path) ? 'POST' : null
    if (!method) return jsonResponse({ code: 'NOT_FOUND', message: '接口不存在。' }, 404)
    if (request.method !== method) return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: method })
    try {
      const input = method === 'GET' ? Object.fromEntries(searchParams) : await readOrderJson(request)
      const network = input.network ?? wallets.configured.network
      if (path === 'settings') return jsonResponse(await settings(input))
      if (path === 'markets') {
        const markets = [...(await connect(network).markets()).values()].filter(row => row.active)
          .map(({ coin, sizeDecimals, maxLeverage, isolatedOnly, markPrice, midPrice, funding }) =>
            ({ coin, sizeDecimals, maxLeverage, isolatedOnly, markPrice, midPrice, funding }))
        return jsonResponse({ network, markets })
      }
      if (path === 'wallets') return jsonResponse({ defaultNetwork: wallets.configured.network,
        creationProtection: wallets.creationProtection, wallets: wallets.list(network) })
      if (path === 'wallet-accounts') return jsonResponse(await wallets.listAccounts(network, input.wallet, input.refresh === '1'))
      if (path === 'wallet-create' || path === 'wallet-import') return jsonResponse(await wallets.addWallet(input, path === 'wallet-import'), 201)
      if (path === 'wallet-export') return jsonResponse(await wallets.exportKey(input))
      if (path === 'wallet-authorize' || path === 'wallet-unlock') return jsonResponse(await wallets.authorize(input, path === 'wallet-authorize'))
      if (path === 'referral') return jsonResponse(await wallets.referral(network, input.wallet))
      if (path === 'referral-bind') return jsonResponse(await wallets.bindReferral(input))
      const target = await wallets.resolve(input)
      if (path === 'deposit' || path === 'deposit-preview' || path === 'deposit-submit') {
        return jsonResponse(await deposit(path, target, input))
      }
      const exchange = connect(target.network)
      if (path === 'account') return jsonResponse(await account(target, exchange))
      if (path === 'contract') {
        const { coin } = await exchange.marketFor(input.coin)
        return jsonResponse(readContractAccount(await exchange.accountInfo(target.address, 'activeAssetData', { coin }), coin, target.address))
      }
      if (path === 'fills') {
        const [data, markets] = await Promise.all([exchange.accountInfo(target.address, 'userFills', { aggregateByTime: false }), exchange.markets()])
        return jsonResponse(readRecentFills(data, markets))
      }
      if (path === 'order-status') return jsonResponse(await exchange.status(target.address, input.clientOrderId))
      if (path === 'copy') return jsonResponse(copy.status(target))
      if (path === 'copy-control') return jsonResponse(await copy.control(target, input))
      if (path === 'preview') return jsonResponse(await preview(input, target, exchange))
      if (path === 'order') return await submit(input, target, exchange)
      if (path === 'cancel') return jsonResponse(await cancel(input, target, exchange))
      return jsonResponse(await leverage(input, target, exchange))
    } catch (error) {
      return apiErrorResponse(error)
    }
  }

  return { handle, notifyFills: copy.notifyFills, close: copy.close }
}
