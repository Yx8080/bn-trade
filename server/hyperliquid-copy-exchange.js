import { randomBytes } from 'node:crypto'
import Decimal from 'decimal.js'
import { ApiError, isPositiveDecimal } from '../worker/trading.js'
import { unknownHyperliquidAction } from './hyperliquid-exchange.js'
import { invalidTradeData, marketPrices, readContractAccount, readPositions } from './hyperliquid-trade-data.js'

export const isHyperliquidCopyCoin = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,24}$/.test(value)
const sizeMatches = (left, right) => new Decimal(left).eq(new Decimal(right).toFixed())
const skipped = (code, message) => new ApiError(409, code, message)

function ack(order, status, qty, price) {
  return { ...order, status, executedQty: qty, avgPrice: price, timeInForce: 'IOC', positionSide: 'BOTH' }
}

function exchangePosition(row) {
  return { symbol: row.coin, direction: row.side === 'long' ? 'LONG' : 'SHORT', positionSide: 'BOTH',
    quantity: Number(row.size), entryPrice: Number(row.entryPrice), unrealizedPnl: Number(row.unrealizedPnl) }
}

export function createHyperliquidCopyExchange({ exchange, target, wallets, store, withSymbol, config, now }) {
  const { address } = target

  async function positions() {
    return { mode: 'oneWay', positions: readPositions(await exchange.clearinghouse(address)).map(exchangePosition) }
  }

  async function submit(symbol, direction, amount, clientOrderId, guard, entry, reduceOnly) {
    let forwarded = false
    const leverage = reduceOnly ? null : config.leverage
    async function inspect() {
      const side = (direction === 'LONG') !== reduceOnly ? 'buy' : 'sell'
      const [market, book, state, orders, contract] = await Promise.all([
        exchange.marketFor(symbol), exchange.info({ type: 'l2Book', coin: symbol }), exchange.clearinghouse(address),
        reduceOnly ? undefined : exchange.accountInfo(address, 'frontendOpenOrders'),
        leverage == null ? undefined : exchange.accountInfo(address, 'activeAssetData', { coin: symbol }), wallets.verifyAgent(target),
      ])
      const actual = readPositions(state).find(row => row.coin === symbol)
      if (guard?.flat ? actual : !guard?.actual || !actual || !sizeMatches(actual.size, guard.actual.quantity) ||
        exchangePosition(actual).direction !== guard.actual.direction || Number(actual.entryPrice) !== guard.actual.entryPrice) {
        throw skipped('HL_POSITION_CHANGED', '账户仓位已变化，跳过此单。')
      }
      if (!reduceOnly) {
        if (!Array.isArray(orders)) throw invalidTradeData()
        if (orders.some(row => row?.coin === symbol)) throw skipped('HL_COPY_OPEN_ORDERS', '此合约有未成交委托，跳过跟单开仓。')
        if (leverage != null && (!guard.flat || leverage > market.maxLeverage)) {
          throw skipped('HL_COPY_LEVERAGE', `仅对空仓合约设置杠杆，${symbol} 最高 ${market.maxLeverage}×，跳过此单。`)
        }
      }
      const at = now()
      if (entry && at >= entry.deadline) throw skipped('COPY_SIGNAL_EXPIRED', '带单成交已超过设定的开仓时限。')
      const { reference, price } = marketPrices(book, symbol, side, market.sizeDecimals, at, entry)
      const quantity = reduceOnly ? new Decimal(actual.size) : new Decimal(amount).div(Decimal.max(reference, price))
        .toDecimalPlaces(market.sizeDecimals, Decimal.ROUND_DOWN)
      if (quantity.lte(0)) throw skipped('HL_COPY_SIZE_TOO_SMALL', '名义金额不足以生成此合约的最小委托量。')
      const draft = { side, type: 'market', reduceOnly, size: quantity.toFixed(), price: price.toFixed(), clientOrderId }
      return { market, draft, at, contract: leverage == null ? null : readContractAccount(contract, symbol, address) }
    }
    try {
      return await withSymbol(store, target, symbol, async () => {
        let checked = await inspect()
        const prior = checked.contract
        if (prior && prior.leverage !== leverage) {
          await exchange.updateLeverage(target, checked.market, prior.mode, leverage, entry?.deadline)
          // Changing leverage costs a round trip. Recheck the order, position, book and deadline before sending.
          checked = await inspect()
          if (checked.contract?.mode !== prior.mode || checked.contract?.leverage !== leverage) {
            throw skipped('HL_COPY_LEVERAGE', '未核实目标杠杆和保证金模式，跳过此单。')
          }
        }
        const { market, draft, at } = checked
        forwarded = true
        const receipt = await exchange.submit(target, market, draft, Math.min(at + 10_000, entry?.deadline ?? Infinity))
        if (receipt.state !== 'filled') throw unknownHyperliquidAction()
        const order = { symbol, clientOrderId, orderId: receipt.orderId, side: draft.side.toUpperCase(), type: reduceOnly ? 'MARKET' : 'LIMIT' }
        return ack(order, sizeMatches(receipt.filledSize, draft.size) ? 'FILLED' : 'EXPIRED', receipt.filledSize, receipt.averagePrice)
      }, now)
    } catch (error) {
      // A duplicate-client response or an unreadable receipt can still mean an order reached the exchange.
      if (!forwarded || (error.code === 'HL_REJECTED' && !/duplicate|already exists|cloid/i.test(error.message))) error.definite = true
      throw error
    }
  }

  async function fills(symbol, orderId, time) {
    const rows = await exchange.accountInfo(address, 'userFillsByTime', { startTime: Math.max(0, time - 1000),
      endTime: time + 60_000, aggregateByTime: false })
    if (!Array.isArray(rows)) throw invalidTradeData()
    const found = new Map()
    for (const row of rows) {
      if (row?.coin !== symbol || row.oid !== orderId) continue
      if (!isPositiveDecimal(row.sz) || !isPositiveDecimal(row.px) || !/^\d+$/.test(row.tid)) throw invalidTradeData()
      found.set(row.tid, row)
    }
    return [...found.values()]
  }

  async function lookup(symbol, clientOrderId) {
    const row = await exchange.status(address, clientOrderId)
    if (row.state === 'pending') return
    if (row.coin !== symbol || ['open', 'triggered'].includes(row.state)) return
    const status = row.state === 'filled' ? 'FILLED' : /rejected$/i.test(row.state) ? 'REJECTED' : /canceled?$/i.test(row.state) ? 'EXPIRED' : undefined
    if (!status) return
    const expected = new Decimal(row.originalSize).sub(row.size)
    if (expected.isNegative() || (status === 'FILLED' && expected.isZero())) return
    const order = { symbol, clientOrderId, orderId: row.orderId, side: row.side.toUpperCase(), type: row.reduceOnly ? 'MARKET' : 'LIMIT' }
    if (status === 'REJECTED') return ack(order, status, '0', '0')
    const trades = await fills(symbol, row.orderId, row.time)
    const size = trades.reduce((sum, fill) => sum.add(fill.sz), new Decimal(0))
    if (!size.eq(expected)) return
    const value = trades.reduce((sum, fill) => sum.add(new Decimal(fill.sz).mul(fill.px)), new Decimal(0))
    return ack(order, status, size.toFixed(), size.isZero() ? '0' : value.div(size).toFixed())
  }

  return {
    now, venueName: 'Hyperliquid', currency: 'USDC', guardEveryOrder: true,
    isCopySymbol: symbol => isHyperliquidCopyCoin(symbol) && (!config.symbols.length || config.symbols.includes(symbol)),
    clientOrderId: () => '0x' + randomBytes(16).toString('hex'),
    positions, lookup,
    open: (symbol, direction, amount, id, _leverage, _mode, guard, entry) => submit(symbol, direction, amount, id, guard, entry, false),
    close: (symbol, direction, quantity, id, guard) => submit(symbol, direction, quantity, id, guard, undefined, true),
  }
}
