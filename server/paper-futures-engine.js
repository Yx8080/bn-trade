import { ApiError } from '../worker/trading.js'
import { isAppLeverage } from '../shared/leverage.js'

export const paperIntervals = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000 }
export const paperMaxLeverage = 150
export const paperDefaults = Object.freeze({
  symbol: 'BTCUSDT', interval: '1m', initialBalance: 10_000, margin: 1000, leverage: 1, notional: 1000,
  entryBars: 20, exitBars: 10, feeBps: 5, slippageBps: 2,
})
export const warmupBars = 200

export function paperConfig(input) {
  const value = { ...input, symbol: typeof input?.symbol === 'string' ? input.symbol.trim().toUpperCase() : '' }
  if (value.margin === undefined && value.leverage === undefined) {
    value.margin = value.notional
    value.leverage = paperDefaults.leverage
  }
  value.notional = value.margin * value.leverage
  const between = (number, low, high) => Number.isFinite(number) && number >= low && number <= high
  if (!/^[\p{L}\p{N}_.-]{1,64}$/u.test(value.symbol) || (typeof value.interval !== 'string' || !Object.hasOwn(paperIntervals, value.interval))
    || !between(value.initialBalance, 10, 10_000_000) || !between(value.margin, 1, value.initialBalance)
    || !isAppLeverage(value.leverage, paperMaxLeverage)
    || ![value.entryBars, value.exitBars].every(count => Number.isInteger(count) && between(count, 2, 100))
    || !between(value.feeBps, 0, 100) || !between(value.slippageBps, 0, 100)
    || value.margin + value.notional * value.feeBps / 10_000 > value.initialBalance) {
    throw new ApiError(400, 'INVALID_PAPER_CONFIG', '请检查策略参数。虚拟本金需覆盖单笔保证金和按名义金额计算的开仓手续费。')
  }
  return Object.fromEntries(Object.keys(paperDefaults).map(key => [key, value[key]]))
}

export function lastClosedOpenTime(time, interval) {
  return Math.floor(time / interval) * interval - interval
}

export function newPaperState(config, candles) {
  const latest = candles.at(-1).openTime
  return {
    balance: config.initialBalance, realizedPnl: 0, fees: 0, tradeCount: 0, position: null,
    market: null, feed: 'waiting', lastSignalOpen: latest, candlesThrough: latest,
  }
}

export function paperValuation(state) {
  const { market, position, balance, realizedPnl, fees, tradeCount } = state
  const unrealizedPnl = position && market ? pricePnl(position, market.mark) : 0
  return { balance, equity: balance + unrealizedPnl, realizedPnl, unrealizedPnl, fees, tradeCount }
}

function pricePnl(position, price) {
  const difference = price - position.entry.price
  return (position.direction === 'LONG' ? difference : -difference) * position.quantity
}

export function paperChannel(candles, bars, step) {
  const signal = candles.at(-1)
  const previous = candles.slice(-bars - 1, -1)
  if (!signal || previous.length !== bars
    || previous.some((candle, i) => candle.openTime !== signal.openTime - (bars - i) * step)) return null
  return { bars, close: signal.close, high: Math.max(...previous.map(candle => candle.high)),
    low: Math.min(...previous.map(candle => candle.low)) }
}

export function breakoutDirection(basis) {
  if (!basis) return null
  if (basis.close > basis.high) return 'LONG'
  if (basis.close < basis.low) return 'SHORT'
  return null
}

function fill(side, config, quote, signalAt, reason) {
  const slip = config.slippageBps / 10_000
  return {
    time: quote.observedAt, quoteTime: quote.bookTime, signalAt, reason,
    bid: quote.bid, ask: quote.ask, mark: quote.mark,
    price: side === 'BUY' ? quote.ask * (1 + slip) : quote.bid * (1 - slip),
  }
}

function closePosition(state, config, quote, signalAt, reason) {
  const { position } = state
  const exit = fill(position.direction === 'LONG' ? 'SELL' : 'BUY', config, quote, signalAt, reason)
  exit.fee = position.quantity * exit.price * config.feeBps / 10_000
  const grossPnl = pricePnl(position, exit.price)
  const fees = position.entry.fee + exit.fee
  const netPnl = grossPnl - fees
  state.balance += grossPnl - exit.fee
  state.position = null
  state.fees += exit.fee
  state.realizedPnl += netPnl
  state.tradeCount += 1
  return { ...position, exit, grossPnl, fees, netPnl }
}

export function advancePaperRun(run, { quote, candles, through, target, now }) {
  const historyReady = through === target
  const feed = !quote ? 'unavailable' : historyReady ? 'online' : 'syncing'
  const state = { ...run.state, candlesThrough: through, feed }
  if (quote) state.market = quote
  const next = { ...run, state }
  if (run.phase === 'stopping') {
    if (!historyReady || (state.position && !quote)) return { next }
    const trade = state.position ? closePosition(state, run.config, quote, null, 'stopped') : undefined
    return { next: { ...next, phase: 'stopped', endedAt: now }, trade }
  }

  const { config } = run
  const signal = candles.at(-1)
  if (!historyReady || !signal || signal.openTime !== target || target <= state.lastSignalOpen) return { next }
  // The book must come from after the close. A reconnect may archive older bars without trading those signals.
  const signalAt = signal.closeTime + 1
  if (now - signalAt > 30_000) {
    state.lastSignalOpen = target
    return { next }
  }
  if (!quote || quote.bookTime < signalAt) return { next }
  const { position } = state
  const basis = paperChannel(candles, position ? config.exitBars : config.entryBars, paperIntervals[config.interval])
  if (!basis) return { next }
  state.lastSignalOpen = target

  if (position) {
    const exit = position.direction === 'LONG' ? basis.close < basis.low : basis.close > basis.high
    return { next, trade: exit ? closePosition(state, config, quote, signalAt, 'channelExit') : undefined }
  }
  const direction = breakoutDirection(basis)
  if (!direction) return { next }
  const entry = fill(direction === 'LONG' ? 'BUY' : 'SELL', config, quote, signalAt, 'breakout')
  entry.fee = config.notional * config.feeBps / 10_000
  if (state.balance < config.margin + entry.fee) return { next }
  state.balance -= entry.fee
  state.fees += entry.fee
  state.position = { direction, quantity: config.notional / entry.price, entry: { ...entry, basis } }
  return { next }
}
