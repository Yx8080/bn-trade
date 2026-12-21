import { binancePerpetual, leadSource, monitorUnderlying } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'
import { monitoredPositionMaxAge, monitorPositionCheck, openMonitorGroups } from './monitor-positions.js'

export { monitoredPositionMaxAge } from './monitor-positions.js'
const finiteAmount = value => Number.isFinite(value) ? value : null

export function estimateBinancePositionPnl(row, mark) {
  if (!(row.avgOpenPrice > 0) || !(mark > 0)) return null
  const direction = row.positionSide === 'LONG' ? 1 : -1
  return finiteAmount(direction * (mark - row.avgOpenPrice) * row.remaining)
}

export async function positionComparison(store, ids, symbol, readMarks, now = Date.now()) {
  const contract = binancePerpetual(symbol)
  if (!contract) throw new ApiError(400, 'INVALID_COMPARISON_SYMBOL', '请选择 USDT 或 USDC 永续合约。')

  const { underlying } = contract
  const binanceSymbols = [underlying + 'USDT', underlying + 'USDC']
  const okxSymbols = ['USDT', 'USDC', 'USD'].map(currency => underlying + '-' + currency + '-SWAP')
  const portfolios = [...new Set(ids)].filter(leadSource)
  const positions = []
  let unavailableCount = 0

  for (const portfolioId of portfolios) {
    const source = leadSource(portfolioId)
    let rows
    const { checkedAt, error } = monitorPositionCheck(store, portfolioId, source)
    if (source === 'binance') {
      rows = store.observedPositions.openContracts(portfolioId, binanceSymbols, now)
    } else if (source === 'okx') {
      rows = openMonitorGroups(store, portfolioId, source, underlying)
        .filter(row => okxSymbols.includes(row.symbol))
    } else {
      rows = openMonitorGroups(store, portfolioId, source, '', false)
        .filter(row => monitorUnderlying(source, row) === underlying)
    }
    if (!checkedAt || now - checkedAt > monitoredPositionMaxAge || error) unavailableCount++
    for (const row of rows) {
      if (row.remaining === 0) continue
      positions.push({ ...row, portfolioId, source })
    }
  }

  const pricedSymbols = [...new Set(positions.filter(row => row.source === 'binance').map(row => row.symbol))]
  let marks
  if (pricedSymbols.length && readMarks) {
    try { marks = await readMarks(pricedSymbols) } catch { /* Keep the positions available while prices recover. */ }
  }
  const rows = positions.map(row => {
    const { portfolioId, source, symbol, positionSide, avgOpenPrice } = row
    const priceAsset = source === 'binance' ? binancePerpetual(symbol).quote
      : source === 'okx' ? symbol.split('-')[1] : symbol.includes(':') ? '' : 'USD'
    const pnlAsset = row.asset || (['USDT', 'USDC'].includes(priceAsset) ? priceAsset : '')
    const pnl = source === 'binance' ? estimateBinancePositionPnl(row, marks?.get(symbol)) : finiteAmount(row.unrealizedPnl)
    return { id: portfolioId + ':' + row.groupId, portfolioId, source, symbol, side: positionSide,
      entryPrice: avgOpenPrice > 0 ? finiteAmount(avgOpenPrice) : null, priceAsset, pnl, pnlAsset }
  })
  return { rows, unavailableCount }
}
