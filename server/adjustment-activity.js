import { hyperliquidAddress, monitorUnderlying } from '../shared/lead-portfolios.js'
import { hyperliquidAdjustments } from './hyperliquid-positions.js'
import { monitoredPositionMaxAge } from './position-comparison.js'

const day = 86_400_000

function portfolioAdjustments(store, address, startTime, endTime, owner, detailId) {
  // Use the retained history to recognize opening orders that straddle the reporting window.
  const state = store.status(address)
  const { fills, capped } = store.fillWindow(address, startTime, endTime, { owner, state, includePrior: true })
  const { events, gaps } = hyperliquidAdjustments(fills, startTime, detailId)
  return { events, state, gaps, truncated: capped, incomplete: capped || gaps.length > 0 || state.cappedAt >= startTime
    || state.fillsResumeAt != null || !state.fillsAt || Boolean(state.fillError) }
}

function currentPosition(positions, sampledAt, symbol, latestFillAt, pnlAsset) {
  if (!positions || sampledAt < latestFillAt) return { state: 'unavailable', sampledAt }
  const position = positions.get(symbol)
  if (!position) return { state: 'flat', sampledAt }
  const { size, side, notional, entryPrice, pnl } = position
  if (!Number.isFinite(size) || size <= 0 || (side !== 'LONG' && side !== 'SHORT')) return { state: 'unavailable', sampledAt }
  return { state: 'open', side, quantity: size, notional: Number.isFinite(notional) && notional > 0 ? notional : null,
    entryPrice: Number.isFinite(entryPrice) && entryPrice > 0 ? entryPrice : null,
    priceAsset: symbol.includes(':') ? '' : 'USD', pnl: pnlAsset && Number.isFinite(pnl) ? pnl : null, pnlAsset, sampledAt }
}

function valuedAdjustment(metric, asset, rate) {
  if (!metric) return null
  const converted = metric.notional * rate
  return { ...metric, notional: asset && Number.isFinite(metric.notional) ? metric.notional : null,
    notionalUsdc: Number.isFinite(converted) && converted > 0 ? converted : null }
}

export async function adjustmentActivity(store, ids, { settlementAssets, usdcRates, owner } = {}, endTime = Date.now()) {
  const startTime = Math.max(0, endTime - day)
  const portfolios = []
  const entries = []
  const dexSymbols = new Set()
  for (const portfolioId of new Set(ids)) {
    const address = hyperliquidAddress(portfolioId)
    if (!address) continue
    const { events, state, incomplete, truncated, gaps } = portfolioAdjustments(store, address, startTime, endTime, owner)
    const sampledAt = Number.isSafeInteger(state.positionsAt) && state.positionsAt > 0 && state.positionsAt <= endTime
      ? state.positionsAt : null
    const positions = sampledAt != null && endTime - sampledAt <= monitoredPositionMaxAge &&
      !state.positionError && Array.isArray(state.positions) ? new Map(state.positions.map(row => [row.symbol, row])) : undefined
    portfolios.push({ id: portfolioId, source: 'hyperliquid', incomplete, ...(truncated && { truncated }),
      ...(gaps.length && { gaps }) })
    for (const event of events) {
      if (event.symbol.includes(':')) dexSymbols.add(event.symbol)
      entries.push({ event, portfolioId, positions, sampledAt })
    }
  }
  const symbols = [...dexSymbols]
  const [assets, rates] = symbols.length ? await Promise.allSettled([
    Promise.resolve().then(() => settlementAssets?.(symbols)),
    Promise.resolve().then(() => usdcRates?.(symbols)),
  ]) : []
  const events = entries.map(({ event: { latestFillAt, added, reduced, ...event }, portfolioId, positions, sampledAt }) => {
    const base = !event.symbol.includes(':')
    const underlying = monitorUnderlying('hyperliquid', event)
    const notionalAsset = base ? 'USDC' : assets?.value?.get(event.symbol) ?? ''
    const rate = base || notionalAsset === 'USDC' ? 1 : rates?.value?.get(event.symbol)
    return { ...event, portfolioId, source: 'hyperliquid', underlying, quantityUnit: underlying, notionalAsset,
      added: valuedAdjustment(added, notionalAsset, rate), reduced: valuedAdjustment(reduced, notionalAsset, rate),
      currentPosition: currentPosition(positions, sampledAt, event.symbol, latestFillAt, notionalAsset) }
  }).sort((a, b) => b.endedAt - a.endedAt)
  return { startTime, endTime, portfolios, events }
}

export function adjustmentActivityDetails(store, portfolioId, eventId, endTime = Date.now(), owner) {
  const address = hyperliquidAddress(portfolioId)
  if (!address) return
  const { events, gaps } = portfolioAdjustments(store, address, Math.max(0, endTime - day), endTime, owner, eventId)
  const event = events.find(row => row.id === eventId)
  if (event) return { fills: event.fills, ...(gaps.length && { gaps }) }
}
