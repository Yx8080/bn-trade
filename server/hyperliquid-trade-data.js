import Decimal from 'decimal.js'
import { ApiError, isDecimal, isPositiveDecimal } from '../worker/trading.js'

export const invalidTradeData = () =>
  new ApiError(502, 'HL_INVALID_DATA', 'Hyperliquid 返回的交易数据格式异常。')

export const isHyperliquidOrderId = value =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn
export const isHyperliquidClientId = value => typeof value === 'string' && /^0x[0-9a-f]{32}$/.test(value)

export function readPerpMarkets(data) {
  const universe = data?.[0]?.universe
  const contexts = data?.[1]
  if (!Array.isArray(universe) || !Array.isArray(contexts) || !universe.length ||
    universe.length !== contexts.length) throw invalidTradeData()
  return new Map(universe.map((asset, assetId) => {
    const quote = contexts[assetId]
    if (typeof asset?.name !== 'string' || !asset.name || !Number.isInteger(asset.szDecimals) ||
      asset.szDecimals < 0 || asset.szDecimals > 6 || !Number.isInteger(asset.maxLeverage) || asset.maxLeverage < 1) {
      throw invalidTradeData()
    }
    return [asset.name, {
      coin: asset.name, assetId, sizeDecimals: asset.szDecimals, maxLeverage: asset.maxLeverage,
      active: asset.isDelisted !== true, isolatedOnly: asset.onlyIsolated === true ||
        asset.marginMode === 'strictIsolated' || asset.marginMode === 'noCross',
      markPrice: isPositiveDecimal(quote?.markPx) ? quote.markPx : null,
      midPrice: isPositiveDecimal(quote?.midPx) ? quote.midPx : null,
      funding: isDecimal(quote?.funding) ? quote.funding : null,
    }]
  }))
}

function numeric(value) {
  if (!isDecimal(value)) throw invalidTradeData()
  return value
}

function readLeverage(value) {
  if (!['cross', 'isolated'].includes(value?.type) || !Number.isInteger(value.value) || value.value < 1) {
    throw invalidTradeData()
  }
  return { mode: value.type, leverage: value.value }
}

export function readPositions(state) {
  if (!Array.isArray(state?.assetPositions)) throw invalidTradeData()
  return state.assetPositions.flatMap(({ position } = {}) => {
    if (typeof position?.coin !== 'string') throw invalidTradeData()
    const size = new Decimal(numeric(position.szi))
    if (size.isZero()) return []
    return [{
      coin: position.coin, side: size.isPositive() ? 'long' : 'short', size: size.abs().toFixed(),
      entryPrice: numeric(position.entryPx), unrealizedPnl: numeric(position.unrealizedPnl),
      liquidationPrice: position.liquidationPx == null ? null : numeric(position.liquidationPx),
      ...readLeverage(position.leverage),
    }]
  })
}

export function readContractAccount(data, coin, owner) {
  if (data?.coin !== coin || typeof data.user !== 'string' || data.user.toLowerCase() !== owner) throw invalidTradeData()
  return readLeverage(data.leverage)
}

export function readPerpBalances(mode, state, spot) {
  if (mode === 'unifiedAccount' || mode === 'portfolioMargin') {
    if (!Array.isArray(spot?.balances)) throw invalidTradeData()
    const usdc = spot.balances.find(row => row.coin === 'USDC' && row.token === 0)
    const available = spot.tokenToAvailableAfterMaintenance?.find(([token]) => token === 0)?.[1]
    return { mode, usdcBalance: numeric(usdc?.total ?? '0'), usdcAvailable: available == null ? null : numeric(available),
      equity: null, marginUsed: null, withdrawable: null }
  }
  if (!['default', 'disabled', 'standard', 'dexAbstraction'].includes(mode)) throw invalidTradeData()
  return { mode, usdcBalance: null, usdcAvailable: null, equity: numeric(state?.marginSummary?.accountValue),
    marginUsed: numeric(state?.marginSummary?.totalMarginUsed), withdrawable: numeric(state?.withdrawable) }
}

function orderSide(side) {
  if (side === 'B') return 'buy'
  if (side === 'A') return 'sell'
  throw invalidTradeData()
}

export function readOrderRow(row) {
  if (!isHyperliquidOrderId(row?.oid) || typeof row?.coin !== 'string' ||
    !Number.isSafeInteger(row.timestamp)) throw invalidTradeData()
  return {
    orderId: row.oid, coin: row.coin, side: orderSide(row.side), price: numeric(row.limitPx),
    size: numeric(row.sz), originalSize: numeric(row.origSz), reduceOnly: row.reduceOnly === true, time: row.timestamp,
    type: typeof row.orderType === 'string' ? row.orderType : 'Limit',
  }
}

export function readRecentFills(data, markets) {
  if (!Array.isArray(data)) throw invalidTradeData()
  return data.filter(row => markets.has(row?.coin)).sort((a, b) => b.time - a.time).slice(0, 30).map(row => {
    if (!/^\d+$/.test(row.tid) || !Number.isSafeInteger(row.time) || typeof row.feeToken !== 'string') {
      throw invalidTradeData()
    }
    return { id: row.coin + ':' + row.tid, coin: row.coin, side: orderSide(row.side), price: numeric(row.px),
      size: numeric(row.sz), closedPnl: numeric(row.closedPnl), fee: numeric(row.fee), feeAsset: row.feeToken, time: row.time }
  })
}

const slippage = new Decimal('0.005')

function positiveInput(value, label) {
  const trimmed = typeof value === 'string' ? value.trim().replace(/^(?=\.\d)/, '0') : value
  if (!isPositiveDecimal(trimmed)) throw new ApiError(400, 'HL_INVALID_DECIMAL', label + '须为大于零的十进制数。')
  return new Decimal(trimmed)
}

export function marketPrices(book, coin, side, sizeDecimals, now, entry) {
  const firstLevels = book?.levels?.[side === 'buy' ? 1 : 0]
  const best = firstLevels?.[0]?.px
  if (book?.coin !== coin || !Number.isSafeInteger(book.time) ||
    Math.abs(now - book.time) > 15_000 || !isPositiveDecimal(best)) {
    throw new ApiError(409, 'HL_BOOK_UNAVAILABLE', '当前盘口缺少可用报价，请刷新后重试。')
  }
  const reference = new Decimal(best)
  const buy = side === 'buy'
  let bound = reference.mul(buy ? slippage.add(1) : new Decimal(1).sub(slippage))
  if (entry) {
    const lead = positiveInput(entry.leadPrice, '带单价格')
    const maxMove = new Decimal(entry.maxSlippagePercent).div(100)
    const leadBound = lead.mul(buy ? maxMove.add(1) : new Decimal(1).sub(maxMove))
    bound = buy ? Decimal.min(bound, leadBound) : Decimal.max(bound, leadBound)
  }
  const decimals = Math.max(0, Math.min(6 - sizeDecimals, 4 - bound.e))
  const price = bound.toDecimalPlaces(decimals, buy ? Decimal.ROUND_DOWN : Decimal.ROUND_UP)
  if (!price.isPositive() || (buy ? price.lt(reference) : price.gt(reference))) {
    if (entry) throw new ApiError(409, 'COPY_PRICE_OUTSIDE_LIMIT', '盘口价格已超出跟单价差。')
    throw new ApiError(409, 'HL_BOOK_UNAVAILABLE', '当前盘口无法生成有效的价格保护，请使用限价单。')
  }
  return { reference, price }
}

export function positionSize(positions, coin) {
  const position = positions.find(row => row.coin === coin)
  if (!position) return '0'
  return position.side === 'long' ? position.size : '-' + position.size
}

export function previewPerpOrder(input, market, current, book, now) {
  const { type, side, reduceOnly } = input
  if (!['market', 'limit'].includes(type) || !['buy', 'sell'].includes(side) || typeof reduceOnly !== 'boolean') {
    throw new ApiError(400, 'HL_INVALID_ORDER', '请选择有效的订单类型和买卖方向。')
  }
  const size = positiveInput(input.size, '数量')
  if (size.decimalPlaces() > market.sizeDecimals) {
    throw new ApiError(400, 'HL_INVALID_SIZE', `该合约数量最多支持 ${market.sizeDecimals} 位小数。`)
  }
  const position = new Decimal(current)
  const signedSize = side === 'buy' ? size : size.neg()
  if (reduceOnly && (position.isZero() || position.isPositive() === signedSize.isPositive() || size.gt(position.abs()))) {
    throw new ApiError(409, 'HL_REDUCE_ONLY', '只减仓须与当前持仓方向相反，数量不得超过当前持仓。')
  }
  let price
  let reference
  if (type === 'market') {
    ({ price, reference } = marketPrices(book, market.coin, side, market.sizeDecimals, now))
  } else {
    price = positiveInput(input.price, '限价')
    if (!price.isInteger() && (price.sd() > 5 || price.decimalPlaces() > 6 - market.sizeDecimals)) {
      throw new ApiError(400, 'HL_INVALID_PRICE', `限价非整数时最多 5 位有效数字、${6 - market.sizeDecimals} 位小数。`)
    }
    reference = price
  }
  return {
    coin: market.coin, type, side, reduceOnly, size: size.toFixed(), price: price.toFixed(),
    referencePrice: reference.toFixed(), notional: reference.mul(size).toFixed(),
    currentPosition: current, projectedPosition: position.add(signedSize).toFixed(),
  }
}
