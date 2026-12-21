import { createHash } from 'node:crypto'
import { hyperliquidAddress, isBinancePortfolioId, leadSource, monitorUnderlying, okxLeadCode } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'
import { hyperliquidClosedPositions, hyperliquidOpenedAt, hyperliquidOpenPositionStats, hyperliquidPositionPnl } from './hyperliquid-positions.js'

const invalidQuery = () => new ApiError(400, 'INVALID_POSITION_QUERY', '组合或分页参数无效。')
const timeOrder = (a, b) => b.updatedAt - a.updatedAt || a.groupId.localeCompare(b.groupId)
export const monitoredPositionMaxAge = 5 * 60_000

export function monitorPositionCheck(store, portfolioId, source) {
  if (source === 'binance') {
    const status = store.monitorSampler.status(portfolioId)
    return { checkedAt: status?.lastSuccessAt, error: status?.error || status?.syncing }
  }
  if (source === 'okx') {
    const status = store.okxLeads.status(portfolioId)?.current
    return { checkedAt: status?.lastSuccessAt, error: status?.error }
  }
  const status = store.hyperliquid.status(hyperliquidAddress(portfolioId))
  return { checkedAt: status.positionsAt, error: status.positionError }
}

export function currentMonitorPositions(store, ids, now = Date.now()) {
  return [...new Set(ids)].flatMap(portfolioId => {
    const source = leadSource(portfolioId)
    if (!source) return []
    const { checkedAt, error } = monitorPositionCheck(store, portfolioId, source)
    const rows = source === 'binance' ? store.observedPositions.monitorPage({ portfolioId, startTime: 0,
      endTime: now, pageSize: 10, symbol: '', status: 'open', all: true }).list
      : openMonitorGroups(store, portfolioId, source, '', false)
    const positions = rows.filter(row => row.remaining !== 0 && row.symbol && row.symbol !== '未披露').map(row => ({
      id: portfolioId + ':' + row.groupId,
      symbol: row.symbol,
      underlying: monitorUnderlying(source, row),
      side: row.positionSide,
      quantity: row.remaining ?? null,
      unit: row.baseAsset,
      entry: row.avgOpenPrice ?? null,
    }))
    return [{ portfolioId, source, checkedAt: checkedAt ?? null,
      fresh: Boolean(checkedAt && now - checkedAt <= monitoredPositionMaxAge && !error), positions }]
  })
}

function okxClosed(row) {
  return { source: 'okx', portfolioId: row.portfolioId, positionId: row.positionId, symbol: row.symbol ?? '未披露',
    asset: row.asset ?? '', side: row.direction === 'long' ? 'Long' : row.direction === 'short' ? 'Short' : '',
    opened: row.openedAt, closed: row.closedAt, observedAt: row.observedAt, avgCost: row.openPrice,
    avgClosePrice: row.otherPrice, closedVolume: row.quantity, closingPnl: row.pnl, roi: null }
}

function otherClosed(store, ids, at) {
  const okx = ids.filter(okxLeadCode)
  const hyperliquid = ids.filter(hyperliquidAddress)
  return [
    ...(okx.length ? store.okxLeads.positions(okx, 'closed').map(okxClosed) : []),
    ...hyperliquid.flatMap(id => hyperliquidClosedPositions(store.hyperliquid, id, at)),
  ]
}

export function closedMonitorPositions(store, ids, at = Date.now()) {
  if (!ids.length) throw invalidQuery()
  const distinct = [...new Set(ids)]
  const binance = distinct.filter(isBinancePortfolioId)
  const binanceRows = binance.length ? store.observedPositions.closedRows(binance).map(row => ({ ...row, source: 'binance' })) : []
  const rows = [...binanceRows, ...otherClosed(store, distinct, at)]
    .sort((a, b) => (b.closed ?? b.observedAt ?? 0) - (a.closed ?? a.observedAt ?? 0))
  return { rows, total: rows.length }
}

export function closedMonitorPage(store, ids, pageNumber, pageSize, at = Date.now()) {
  const offset = (pageNumber - 1) * pageSize
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 ||
    !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50 || !Number.isSafeInteger(offset)) throw invalidQuery()
  const { rows, total } = closedMonitorPositions(store, ids, at)
  return { rows: rows.slice(offset, offset + pageSize), total, pageSize }
}

export async function resolveMonitorPositionAssets(rows, valuation) {
  const symbols = [...new Set(rows.filter(row => row.source === 'hyperliquid' && !row.asset && row.symbol.includes(':'))
    .map(row => row.symbol))]
  if (!symbols.length) return rows
  const assets = await valuation.hyperliquidSettlementAssets(symbols)
  return rows.map(row => {
    const asset = row.source === 'hyperliquid' && !row.asset ? assets.get(row.symbol) : undefined
    return asset ? { ...row, asset } : row
  })
}

export async function monitorPositionPnl(store, ids, valuation, at = Date.now()) {
  const distinct = [...new Set(ids)]
  const binance = distinct.filter(isBinancePortfolioId)
  const okx = distinct.filter(okxLeadCode)
  const wallets = distinct.filter(hyperliquidAddress)
  const prior = binance.length ? store.observedPositions.summary(binance) : { assets: [], excludedCloses: 0, closedPositions: [] }
  if (!okx.length && !wallets.length) return prior

  let excludedCloses = prior.excludedCloses
  const totals = new Map(prior.assets.map(row => [row.asset, { ...row }]))
  function add(asset, pnl, kind, count) {
    if (!Number.isFinite(pnl)) return
    if (!asset) {
      excludedCloses += count
      return
    }
    const entry = totals.get(asset) ?? { asset, total: 0, closed: null, partial: null }
    entry[kind] = (entry[kind] ?? 0) + pnl
    entry.total += pnl
    totals.set(asset, entry)
  }

  if (okx.length) {
    for (const { asset, pnl } of store.okxLeads.positions(okx, 'closed')) add(asset, pnl, 'closed', 1)
  }
  const walletPnl = wallets.flatMap(id => {
    const { rows, unmatchedCloses } = hyperliquidPositionPnl(store.hyperliquid, id, at)
    excludedCloses += unmatchedCloses
    return rows
  })
  const dexSymbols = [...new Set(walletPnl.map(row => row.symbol).filter(symbol => symbol.includes(':')))]
  const settlement = dexSymbols.length ? await valuation.hyperliquidSettlementAssets(dexSymbols) : undefined
  for (const { symbol, pnl, kind, disclosedCloses } of walletPnl) {
    add(symbol.includes(':') ? settlement?.get(symbol) : 'USDC', pnl, kind, disclosedCloses)
  }
  return { ...prior, assets: [...totals.values()].sort((a, b) => a.asset.localeCompare(b.asset)), excludedCloses }
}

function closedGroup(row) {
  const { source, positionId, closed, observedAt, symbol, asset } = row
  return { source, groupId: 'closed:' + positionId, status: 'closed', symbol, asset,
    positionSide: row.side === 'Long' ? 'LONG' : row.side === 'Short' ? 'SHORT' : null,
    openedAt: row.opened, avgOpenPrice: row.avgCost, openedVolume: null, closedVolume: row.closedVolume,
    remaining: 0, closingPnl: row.closingPnl ?? row.disclosedPnl ?? null, missingPnl: row.closingPnl === null,
    baseAsset: source === 'okx' ? '张' : symbol.split(':').at(-1), updatedAt: closed ?? observedAt ?? 0,
    lastTradeAt: closed, observedAt: observedAt ?? null }
}

export function openMonitorGroups(store, portfolioId, source, filter, includeTradeTimes = true) {
  if (source === 'okx') return store.okxLeads.positions([portfolioId], 'current', filter).map(row => ({
    source, groupId: 'open:' + row.positionId, status: 'open', symbol: row.symbol ?? '未披露', asset: row.asset ?? '',
    positionSide: row.direction?.toUpperCase() ?? null, openedAt: row.openedAt, avgOpenPrice: row.openPrice,
    remaining: row.quantity, unrealizedPnl: row.pnl, markPrice: row.otherPrice, baseAsset: '张',
    updatedAt: row.observedAt, observedAt: row.observedAt, lastTradeAt: null,
  }))
  const address = hyperliquidAddress(portfolioId)
  const state = store.hyperliquid.status(address)
  const positions = state.positions ?? []
  const at = Date.now()
  const times = includeTradeTimes ? store.hyperliquid.positionTradeTimes(address, at, state) : {}
  const activity = includeTradeTimes ? hyperliquidOpenPositionStats(store.hyperliquid, portfolioId, at, positions) : undefined
  return positions.map(row => {
    const recorded = Object.hasOwn(times, row.symbol) ? times[row.symbol] : undefined
    const lastTradeAt = recorded?.last?.time ?? null
    const openedAt = hyperliquidOpenedAt(row, recorded)
    const observedAt = row.observedAt ?? state.positionsAt
    return { source, groupId: 'open:' + row.symbol, status: 'open', symbol: row.symbol, asset: row.symbol.includes(':') ? '' : 'USDC',
      positionSide: row.side, openedAt, avgOpenPrice: row.entryPrice, remaining: row.size, unrealizedPnl: row.pnl,
      baseAsset: row.symbol.split(':').at(-1), updatedAt: lastTradeAt ?? observedAt, lastTradeAt, observedAt,
      markPrice: row.markPrice, positionNotional: row.notional, liquidationPrice: row.liquidationPrice, leverage: row.leverage,
      ...activity?.get(row.symbol) }
  })
}

export function positionMonitorPage(store, { portfolioId, startTime, endTime, pageSize, cursor, symbol, status, underlying = '',
  heldAssets, all = false }, valuation) {
  const source = leadSource(portfolioId)
  if (source === 'binance') {
    const { openPositions, ...page } = store.observedPositions.monitorPage({
      portfolioId, startTime, endTime, pageSize, cursor, symbol, status, underlying, heldAssets, includeNotional: Boolean(valuation), all,
    })
    const result = { ...page, list: page.list.map(row => ({ ...row, source })) }
    return valuation ? valuation.summarize(source, result, openPositions) : result
  }
  if (!source || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50 || endTime < startTime ||
    symbol.length > 64 || underlying.length > 64 || !['', 'open', 'closed', 'unmatched'].includes(status) ||
    (all && cursor !== undefined)) throw invalidQuery()
  const filter = symbol.trim().toUpperCase()
  const assetFilter = underlying.trim().toUpperCase()
  const scopeParts = [portfolioId, startTime, endTime, filter, status]
  if (assetFilter) scopeParts.push(assetFilter)
  if (heldAssets) scopeParts.push(['heldAssets', [...heldAssets].sort()])
  const scope = createHash('sha256').update(JSON.stringify(scopeParts)).digest('hex')
  let boundary
  if (cursor !== undefined) {
    try { if (cursor.length <= 512) boundary = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { /* validated below */ }
    if (!Array.isArray(boundary) || boundary[0] !== scope || !Number.isSafeInteger(boundary[1]) || typeof boundary[2] !== 'string') {
      throw new ApiError(400, 'INVALID_POSITION_CURSOR', '仓位列表已失效，请重新查询。')
    }
  }
  const rows = [
    ...(!status || status === 'open' ? openMonitorGroups(store, portfolioId, source, filter) : []),
    ...(!status || status === 'closed' ? otherClosed(store, [portfolioId], Date.now()).map(closedGroup) : []),
  ].filter(row => {
    const asset = (assetFilter || heldAssets) && monitorUnderlying(source, row)
    return row.updatedAt >= startTime && row.updatedAt <= endTime
      && row.symbol.toUpperCase().replaceAll('-', '').includes(filter.replaceAll('-', ''))
      && (!assetFilter || asset === assetFilter) && (!heldAssets || heldAssets.has(asset))
  }).sort(timeOrder)
  const remaining = boundary ? rows.filter(row => timeOrder(row, { updatedAt: boundary[1], groupId: boundary[2] }) > 0) : rows
  const list = (all ? remaining : remaining.slice(0, pageSize + 1))
    .map(row => ({ revision: 0, openedAt: null, lastOpenedAt: null, tradeCount: 0, openedVolume: null,
      closedVolume: null, closingPnl: null, missingPnl: false, ...row }))
  const result = { list, total: rows.length }
  if (!all && list.length > pageSize) {
    list.pop()
    const last = list.at(-1)
    result.cursor = Buffer.from(JSON.stringify([scope, last.updatedAt, last.groupId])).toString('base64url')
  }
  return valuation ? valuation.summarize(source, result, rows.filter(row => row.status === 'open')) : result
}
