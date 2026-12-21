import { ApiError, binanceRequest, invalidData, isDecimal, isPositiveDecimal, isUsdtSymbol, setFuturesLeverage,
  submitFuturesOrder, unknownOrder } from '../worker/trading.js'
import { futuresBase, getFuturesPositionMode } from '../worker/futures.js'
import { prepareOpeningNotional } from '../worker/futures-equity.js'
import { readCopyLeverageLimits, maximumCopyLeverage, parseLeverageTiers } from '../worker/futures-leverage.js'
import { decimal, getContracts, scale, sizeMarketOrder, symbolRules, units } from '../worker/futures-sizing.js'
import { simulationMaxLeverage, simulationMaxNotional } from '../shared/funding-simulation.js'
import { lookupPlatformOrder, submitPlatformOrder } from '../worker/platform-orders.js'
import { readHistoryRange } from './futures-history-range.js'
import { readMatchedExit } from './funding-matched-exit.js'

function conflict(message) { throw new ApiError(409, 'FUNDING_RISK', message) }

export const isFundingRotation = row => row.continuous && row.selection === 'auto' && row.automatic

// Only a confirmed position on this symbol permits trying another contract.
// Network errors, unreadable account data and other risk checks must propagate.
export class FundingPositionExists extends ApiError {
  constructor(symbol) {
    super(409, 'FUNDING_SYMBOL_OCCUPIED', symbol + ' 已有仓位，不能占用该合约。')
  }
}

export function fundingOrderSize(notional, price, rules) {
  if (!isPositiveDecimal(price)) throw invalidData()
  const value = units(price)
  const size = sizeMarketOrder(notional * scale / value, rules)
  if (size * value < rules.minNotional * scale) conflict('名义仓位低于币安合约最小下单金额。')
  return decimal(size)
}

export function createFundingLiveExchange(env, user) {
  const now = env.clocks?.binance.now ?? Date.now
  const mode = () => getFuturesPositionMode(env, futuresBase, user)
  const read = (path, params) => binanceRequest(env, futuresBase, path, { credentials: user, params })

  async function bySymbol(path, symbol) {
    const rows = await read(path, symbol === undefined ? {} : { symbol })
    if (!Array.isArray(rows) || rows.some(r => typeof r?.symbol !== 'string' || !r.symbol.trim()
      || (symbol !== undefined && r.symbol !== symbol))) throw invalidData()
    return rows
  }

  async function positions(symbol) {
    const risk = await bySymbol('/fapi/v3/positionRisk', symbol)
    if (risk.some(r => !isDecimal(r.positionAmt))) throw invalidData()
    return risk.filter(p => Number(p.positionAmt) !== 0)
  }

  // Position risk may also include zero-size rows for resting orders.
  // Treat either nonzero hedge leg as held, even when their sum is zero.
  async function heldSymbols() {
    return new Set((await positions()).map(p => p.symbol))
  }

  // 试算和实盘预选共用一次账户快照。开仓前对选中的合约再做独立检查。
  async function profitLimits() {
    const [accounts, held, contracts] = await Promise.all([
      bySymbol('/fapi/v1/leverageBracket'), heldSymbols(), getContracts(env, futuresBase),
    ])
    const limits = []
    for (const { symbol, brackets } of accounts) {
      if (!isUsdtSymbol(symbol) || held.has(symbol) || contracts.get(symbol)?.status !== 'TRADING') continue
      try {
        const tiers = parseLeverageTiers(brackets)
        const { step, lots, minNotional } = await symbolRules(env, futuresBase, symbol)
        limits.push({ symbol, step: decimal(step), minNotional: decimal(minNotional),
          lots: lots.map(lot => ({ min: decimal(units(lot.minQty)), max: decimal(units(lot.maxQty)) })),
          brackets: tiers.map(t => ({ cap: decimal(t.cap), leverage: t.leverage })) })
      } catch (error) {
        // 单个合约缺少合法档位或市价规则时留空，不替它假设杠杆。
        if (!(error instanceof ApiError) || !['INVALID_UPSTREAM_DATA', 'COPY_MARKET_UNAVAILABLE'].includes(error.code)) throw error
      }
    }
    if (!limits.length && !held.size) throw invalidData()
    return { limits, held: [...held].filter(isUsdtSymbol) }
  }

  async function hasWorkingOrder(row) {
    const orders = await bySymbol('/fapi/v1/openOrders', row.symbol)
    if (!isFundingRotation(row)) return orders.length > 0
    // During recovery an unrelated resting order is not evidence that our
    // market order is live. An unidentified order still blocks a retry.
    return orders.some(({ clientOrderId: id }) => typeof id !== 'string' || !id.trim()
      || id === row.openId || id === row.closeId || row.closeIssues?.some(issue => issue.clientOrderId === id))
  }

  async function flat(row, { review = false } = {}) {
    const { symbol } = row
    if (!symbol) throw invalidData()
    const rotating = isFundingRotation(row)
    const [held, working, triggers] = await Promise.all([
      positions(symbol), (!rotating || review) && hasWorkingOrder(row),
      rotating ? [] : bySymbol('/fapi/v1/openAlgoOrders', symbol),
    ])
    if (held.length) throw new FundingPositionExists(symbol)
    if (working || triggers.length) {
      const reason = working ? '挂单' : '条件单'
      throw new ApiError(409, 'FUNDING_SYMBOL_OCCUPIED', symbol + ' 已有' + reason + '，不能占用该合约。')
    }
  }

  async function inspect(row) {
    const { symbol } = row
    const dynamic = row.leverageMode === 'max'
    // Fixed plans already have a confirmed notional. For rotation, evaluate
    // each multiple against the selected contract's signed account brackets.
    const sizingMode = dynamic ? row.sizingMode : 'notional'
    const amount = dynamic ? row.amount : row.notional
    const [accountMode, rules, limits, sizing] = await Promise.all([
      mode(), symbolRules(env, futuresBase, symbol), readCopyLeverageLimits(env, futuresBase, user, symbol),
      prepareOpeningNotional(env, futuresBase, user, sizingMode, String(amount)), flat(row),
    ])
    let ceiling = dynamic ? simulationMaxLeverage : row.leverage
    if (sizingMode === 'margin') ceiling = Math.min(ceiling, Number(units(simulationMaxNotional) / units(amount)))
    if (limits.exposure) throw new FundingPositionExists(symbol)
    const leverage = maximumCopyLeverage(limits, sizing.notionalAt, ceiling)
    if (!dynamic && leverage < row.leverage) conflict('杠杆超出当前账户的名义仓位档位。')
    const notional = sizing.fundedNotional(leverage)
    if (notional < scale) conflict('按最高可用杠杆计算的名义仓位不足 1 U。')
    return { rules, positionSide: accountMode === 'oneWay' ? 'BOTH' : row.side, notional, leverage }
  }

  async function missingOrder(row) {
    const [held, working] = await Promise.all([positions(row.symbol), hasWorkingOrder(row)])
    if (working) return 'working'
    if (!held.length) return 'flat'
    if (row.entry && (held.length !== 1 || held[0].positionSide !== row.positionSide
      || held[0].positionAmt.startsWith('-') !== (row.side === 'SHORT')
      || units(held[0].positionAmt.replace(/^-/, '')) !== units(row.remainingQty ?? row.entry.executedQty))) return 'changed'
    return 'held'
  }

  function orderParams(row, opening) {
    return { symbol: row.symbol, type: 'MARKET', positionSide: row.positionSide,
      side: (row.side === 'LONG') === opening ? 'BUY' : 'SELL', newOrderRespType: 'RESULT',
      newClientOrderId: opening ? row.openId : row.closeId,
      // On a self-match, expire our incoming remainder and keep the resting order.
      ...(isFundingRotation(row) && { selfTradePreventionMode: 'EXPIRE_TAKER' }),
      ...(!opening && { quantity: row.remainingQty ?? row.entry.executedQty }),
      ...(!opening && row.positionSide === 'BOTH' && { reduceOnly: 'true' }) }
  }

  // Persist the exact id before network I/O. Uncertain responses are read
  // back using that same id and cannot cause an automatic second submission.
  async function submit(row, opening, preflight, beforeSend, trace) {
    const params = orderParams(row, opening)
    let exchangeAt
    const result = await submitPlatformOrder(env, 'live', user.id, 'futures', user.apiKey, params, async () => {
      const orderWs = row.orderChannel === 'ws' ? (opening ? env.fundingOrderWs : env.fundingExitWs) : undefined
      if (trace && row.orderChannel === 'ws' && !orderWs) trace.fallback = 'unavailable'
      const rest = env.fundingOrderRest
      const orderEnv = rest ? { ...env, fetchBinance: rest.fetch } : env
      const sending = channel => {
        if (trace && rest) trace.restWarm = rest.snapshot(opening ? row.openAt : row.closeAt)
        beforeSend(channel)
      }
      const data = await submitFuturesOrder(orderEnv, futuresBase, user, params, undefined, preflight, { beforeSend: sending, orderWs, trace })
      if (data.positionSide !== row.positionSide) throw unknownOrder()
      exchangeAt = data.updateTime
      if (trace && validCreation(data)) trace.createdAt = data.time
      return data
    })
    if (Number.isSafeInteger(exchangeAt) && exchangeAt > 0) result.exchangeAt = exchangeAt
    return result
  }

  function validCreation(data) {
    return Number.isSafeInteger(data.time) && data.time > 0 && Number.isSafeInteger(data.updateTime) && data.time <= data.updateTime
  }

  async function readOrder(row, opening) {
    const expected = orderParams(row, opening)
    const params = { symbol: row.symbol, origClientOrderId: expected.newClientOrderId }
    const data = await read('/fapi/v1/order', params)
    if (data.positionSide !== row.positionSide || data.side !== expected.side || data.type !== 'MARKET'
      || data.clientOrderId !== params.origClientOrderId || data.symbol !== row.symbol) throw unknownOrder()
    return { data, params }
  }

  async function lookup(row, opening) {
    const { data, params } = await readOrder(row, opening)
    const result = lookupPlatformOrder(env, 'live', user.id, 'futures', user.apiKey, data, params)
    if (validCreation(data)) result.createdAt = data.time
    if (Number.isSafeInteger(data.updateTime) && data.updateTime > 0) result.exchangeAt = data.updateTime
    return result
  }

  return {
    inspect, lookup, flat, heldSymbols, missingOrder, profitLimits,
    async creationTime(row, opening, orderId) {
      const { data } = await readOrder(row, opening)
      if (data.orderId !== orderId || !validCreation(data)) throw invalidData()
      return data.time
    },
    isFlat: async symbol => !(await positions(symbol)).length,
    matchedExit: row => readMatchedExit(read, row),
    income: row => readHistoryRange(read, '/fapi/v1/income', row.scheduledAt, row.scheduledAt + 59999,
      { symbol: row.symbol, incomeType: 'FUNDING_FEE' }),
    positionSide: async row => (await mode()) === 'oneWay' ? 'BOTH' : row.side,
    async enter(row, timing) {
      const { trace } = timing
      return submit(row, true, async () => {
        const checks = await inspect(row)
        trace.inspectedAt = now()
        if (checks.positionSide !== row.positionSide) conflict('账户持仓模式已变化。')
        fundingOrderSize(checks.notional, timing.guard().markPrice, checks.rules)
        if (row.leverageMode === 'max') {
          timing.sized({ leverage: checks.leverage, notional: Number(decimal(checks.notional)),
            margin: row.sizingMode === 'margin' ? row.amount : row.amount / checks.leverage })
        }
        await setFuturesLeverage(env, futuresBase, user, row.symbol, checks.leverage)
        trace.leverageAt = now()
        await timing.wait(row.openAt - 1200)
        trace.recheckAt = now()
        const [after] = await Promise.all([mode(), flat(row)])
        if ((after === 'oneWay' ? 'BOTH' : row.side) !== row.positionSide) conflict('账户持仓模式已变化。')
        trace.preparedAt = now()
        await timing.wait(row.openAt)
        trace.triggeredAt = now()
        const quote = timing.guard()
        const quantity = fundingOrderSize(checks.notional, quote.markPrice, checks.rules)
        timing.quantity = quantity
        return { quantity }
      }, channel => timing.sending(timing.quantity, channel), trace)
    },
    exit(row, timing) {
      // A filled entry identifies the plan locally. Binance closes the
      // position with a new opposite order, never with the entry order ID.
      // Only the local deadline separates reservation from submission.
      return submit(row, false, async () => {
        timing.trace.preparedAt = now()
        await timing.wait(row.closeAt)
        timing.trace.triggeredAt = now()
      }, timing.sending, timing.trace)
    },
  }
}
