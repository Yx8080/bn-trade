import { binancePerpetual, hyperliquidAddress, leadSource, monitorUnderlying } from '../shared/lead-portfolios.js'
import { hyperliquidOpenedAt, hyperliquidOpenings } from './hyperliquid-positions.js'
import { estimateBinancePositionPnl, monitoredPositionMaxAge } from './position-comparison.js'

const day = 86_400_000
const finite = value => Number.isFinite(value) ? value : null

function positionSample(time, error, now) {
  return !error && Number.isSafeInteger(time) && time <= now && now - time <= monitoredPositionMaxAge ? time : null
}

function portfolioOpenings(store, id, source, start, end, owner) {
  if (source === 'binance') {
    const state = store.monitorSampler.status(id)
    return { rows: store.observedPositions.openings(id, start, end),
      sampledAt: positionSample(state?.lastSuccessAt, state?.syncing || state?.error, end),
      incomplete: !state?.lastSuccessAt || state.syncing || Boolean(state.error) }
  }
  if (source === 'okx') {
    const state = store.okxLeads.status(id)
    return { rows: store.okxLeads.openings(id, start, end),
      sampledAt: positionSample(state?.current?.lastSuccessAt, state?.current?.error, end),
      incomplete: !state?.current?.lastSuccessAt || !state.closed?.lastSuccessAt || Boolean(state.current.error || state.closed.error) }
  }

  const address = hyperliquidAddress(id)
  const state = store.hyperliquid.status(address)
  const { fills, capped } = store.hyperliquid.fillWindow(address, start, end, { owner, state })
  const sampledAt = positionSample(state.positionsAt, state.positionError, end)
  const positions = sampledAt === null ? [] : state.positions ?? []
  const rows = hyperliquidOpenings(fills, positions, sampledAt)
  // The separate position history scan can confirm an opening even when the
  // original fill is missing. First observation alone is never an opening.
  for (const position of positions) {
    const { symbol, side } = position
    const times = state.positionTradeTimes?.[symbol]
    const time = hyperliquidOpenedAt(position, times)
    if (time == null || time < start || time > sampledAt || times.last.time > sampledAt) continue
    if (rows.some(row => row.symbol === symbol && row.side === side && row.time === time)) continue
    rows.push({ id: 'position:' + symbol + ':' + time, symbol, side, time, position, recovered: 'position' })
  }
  return { rows, sampledAt, truncated: capped,
    incomplete: capped || rows.some(row => row.recovered) || state.cappedAt >= start || state.fillsResumeAt != null ||
      !state.fillsAt || Boolean(state.fillError) }
}

export async function openingActivity(store, ids, { readMarks, settlementAssets, owner } = {}, endTime = Date.now()) {
  const startTime = Math.max(0, endTime - day)
  const portfolios = []
  const entries = []
  const binanceSymbols = new Set()
  const dexSymbols = new Set()
  for (const portfolioId of new Set(ids)) {
    const source = leadSource(portfolioId)
    if (!source) continue
    const { rows, sampledAt, incomplete, truncated } = portfolioOpenings(store, portfolioId, source, startTime, endTime, owner)
    portfolios.push({ id: portfolioId, source, incomplete, ...(truncated && { truncated }) })
    for (const row of rows) {
      const position = sampledAt !== null && sampledAt >= row.time ? row.position : null
      const contract = source === 'binance' ? binancePerpetual(row.symbol) : null
      if (position && contract) binanceSymbols.add(row.symbol)
      if (source === 'hyperliquid' && row.symbol.includes(':')) dexSymbols.add(row.symbol)
      entries.push({ row, portfolioId, source, position, sampledAt, contract })
    }
  }
  const [marks, collateral] = await Promise.allSettled([
    Promise.resolve().then(() => binanceSymbols.size ? readMarks?.([...binanceSymbols]) : undefined),
    Promise.resolve().then(() => dexSymbols.size ? settlementAssets?.([...dexSymbols]) : undefined),
  ])
  const markPrices = marks.status === 'fulfilled' ? marks.value : undefined
  const assets = collateral.status === 'fulfilled' ? collateral.value : undefined
  const events = entries.map(({ row, portfolioId, source, position, sampledAt, contract }) => {
    const { id, side, symbol, time } = row
    const underlying = monitorUnderlying(source, row)
    const quantityUnit = source === 'okx' ? '张' : underlying
    const notionalAsset = source === 'binance' ? row.quoteAsset || contract?.quote || ''
      : source === 'hyperliquid' ? (symbol.includes(':') ? assets?.get(symbol) ?? '' : 'USDC') : ''
    const priceAsset = source === 'binance' ? notionalAsset : source === 'okx' ? symbol.split('-')[1] ?? ''
      : symbol.includes(':') ? '' : 'USD'
    const entryPrice = source === 'binance' ? position?.avgOpenPrice : position?.entryPrice
    const pnlAsset = source === 'okx' ? position?.asset || (['USDT', 'USDC'].includes(priceAsset) ? priceAsset : '')
      : source === 'binance' ? contract?.quote ?? '' : notionalAsset
    const pnl = !position ? null : source === 'binance'
      ? (contract ? estimateBinancePositionPnl(position, markPrices?.get(symbol)) : null) : finite(position.pnl)
    return { id, portfolioId, source, symbol, underlying, side, time, quantity: finite(row.quantity), quantityUnit,
      ...(row.reversal && { reversal: true }), ...(row.recovered && { recovered: row.recovered }),
      notional: notionalAsset ? finite(row.notional) : null, notionalAsset, closed: Boolean(row.closed),
      holding: position ? { quantity: position.remaining ?? position.size,
        entryPrice: entryPrice > 0 ? finite(entryPrice) : null, priceAsset, pnl: pnlAsset ? pnl : null, pnlAsset, sampledAt } : null }
  })
  return { startTime, endTime, portfolios, events }
}
