import { ApiError, apiErrorResponse, getTradingEnvironment, getTradingUser, jsonResponse } from '../worker/trading.js'
import { defaultLeadPortfolios, hyperliquidAddress, isBinancePortfolioId, leadSource, okxLeadCode } from '../shared/lead-portfolios.js'
import { createHyperliquidMonitor, hyperliquidLive } from './hyperliquid-monitor.js'
import { createOkxLeadMonitor } from './okx-lead-monitor.js'
import { createPortfolioMonitor } from './portfolio-monitor.js'
import { validLeadIds, validMonitorIds, validOkxLeadIds, validPortfolioMailModes, validPortfolioNames } from './monitor-watchlists.js'
import { closedMonitorPage, closedMonitorPositions, currentMonitorPositions, monitorPositionPnl, positionMonitorPage,
  resolveMonitorPositionAssets } from './monitor-positions.js'
import { createMonitorNotional } from './monitor-notional.js'
import { positionComparison } from './position-comparison.js'
import { openingActivity } from './opening-activity.js'
import { adjustmentActivity, adjustmentActivityDetails } from './adjustment-activity.js'
import { hyperliquidOpenPositionReductions } from './hyperliquid-positions.js'

export const manualPositionsPath = '/api/monitor/manual-positions'
export const positionGroupsPath = '/api/monitor/position-groups'
export const positionComparisonPath = '/api/monitor/position-comparison'
export const currentPositionsPath = '/api/monitor/current-positions'
export const openingActivityPath = '/api/monitor/opening-activity'
export const additionActivityPath = '/api/monitor/addition-activity'
export const closedPositionsPath = '/api/monitor/positions'
export const okxPositionsPath = '/api/monitor/okx/positions'
export const okxStatusPath = '/api/monitor/okx/status'
export const hyperliquidLeaderboardPath = '/api/monitor/hyperliquid/leaderboard'
export const hyperliquidFillsPath = '/api/monitor/hyperliquid/fills'

function integer(params, name, fallback) {
  const value = params.get(name)
  if (value === null && fallback !== undefined) return fallback
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ApiError(400, 'INVALID_MONITOR_QUERY', '查询参数无效。')
  }
  return Number(value)
}

function methodRequired(expected) {
  return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: expected })
}

function watchlistResponse(record) {
  return jsonResponse({ ...record, sources: record.portfolioIds?.map(id => ({ id, source: leadSource(id) })) ?? null })
}

function heldAssetFilter(params) {
  const value = params.get('heldAssets')
  if (value === null) return
  const names = value.split(',')
  if (names.length > 2_000 || names.some(name => !/^[\p{Lu}\p{Lo}\p{Nd}]{1,60}$/u.test(name))) {
    throw new ApiError(400, 'INVALID_MONITOR_QUERY', '持仓标的筛选无效。')
  }
  return new Set(names)
}

export function createMonitorApi(env, onCopyUpdate, onWatchlistChange,
  { valuation = createMonitorNotional(env), onHyperliquidFills } = {}) {
  const sampler = createPortfolioMonitor({ fetchBinance: env.fetchBinance, getStore: () => env.orderStore.observedTrades,
    getPortfolioIds: () => env.orderStore.monitorWatchlists.ids().filter(isBinancePortfolioId),
    getSamplerStore: () => env.orderStore.monitorSampler,
    getCopyPortfolios: () => env.orderStore.copy.monitoredPortfolios(getTradingEnvironment(env)),
    getCopySignals: () => env.orderStore.copySignals, onCopyUpdate })
  const okx = createOkxLeadMonitor({ fetchOkx: env.fetchOkx, getStore: () => env.orderStore.okxLeads,
    getPortfolioIds: () => env.orderStore.monitorWatchlists.ids().filter(okxLeadCode) })
  const hyperliquid = createHyperliquidMonitor({ fetchPublic: env.fetchHyperliquid, fetchRanking: env.fetchHyperliquidRanking,
    openSocket: env.openHyperliquidSocket, now: env.clocks?.hyperliquid.now,
    getStore: () => env.orderStore.hyperliquid, getPortfolioIds: () => [...new Set([
      ...env.orderStore.monitorWatchlists.ids(), ...(env.orderStore.hyperliquidCopyLeaders?.() ?? []),
    ])],
    onFillsRecorded: onHyperliquidFills })

  async function handle(request) {
    try {
      const { pathname, searchParams: params } = new URL(request.url)
      if (pathname === '/api/monitor/status') {
        if (request.method !== 'GET') return methodRequired('GET')
        const ids = params.getAll('portfolioId')
        if (params.get('scope') !== 'all') {
          if (!validMonitorIds(ids, 100)) throw new ApiError(400, 'INVALID_MONITOR_QUERY', '监控组合 ID 无效。')
          return jsonResponse({ portfolios: sampler.status(ids) })
        }
        if (!validLeadIds(ids, 100)) throw new ApiError(400, 'INVALID_MONITOR_QUERY', '监控组合 ID 无效。')
        const binanceIds = ids.filter(isBinancePortfolioId)
        const okxIds = ids.filter(okxLeadCode)
        const monitored = new Set(env.orderStore.monitorWatchlists.ids())
        const portfolios = [
          ...(binanceIds.length ? sampler.status(binanceIds).map(row => ({ ...row, source: 'binance' })) : []),
          ...(okxIds.length ? okx.status(okxIds).map(({ portfolioId, current, closed }) => ({
            portfolioId, source: 'okx', lastSuccessAt: Math.max(current.lastSuccessAt ?? 0, closed.lastSuccessAt ?? 0) || null,
            lastPositionChangeAt: closed.lastSuccessAt, syncing: !current.lastSuccessAt || !closed.lastSuccessAt,
            error: [...new Set([current.error, closed.error].filter(Boolean))].join(' '),
          })) : []),
          ...[...new Set(ids)].filter(id => hyperliquidAddress(id) && monitored.has(id)).map(portfolioId => {
            const state = env.orderStore.hyperliquid.status(hyperliquidAddress(portfolioId))
            const error = [...new Set([state.positionError, state.fillError].filter(Boolean))].join(' ')
            return { portfolioId, source: 'hyperliquid', lastSuccessAt: Math.max(state.positionsAt ?? 0, state.fillsAt ?? 0,
              state.positionHistoryAt ?? 0) || null,
              lastPositionChangeAt: state.fillsChangedAt ?? state.fillsAt ?? null, syncing: !state.positionsAt || !state.fillsAt,
              streaming: hyperliquidLive(state.wsPositionsAt) && hyperliquidLive(state.wsFillsAt), error }
          }),
        ]
        return jsonResponse({ portfolios })
      }
      if (pathname === okxStatusPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const ids = params.getAll('portfolioId')
        if (!validOkxLeadIds(ids, 100)) throw new ApiError(400, 'INVALID_OKX_LEAD_QUERY', '欧易带单员 ID 无效。')
        return jsonResponse({ portfolios: okx.status(ids) })
      }
      if (pathname === '/api/monitor/watchlist') {
        if (!['GET', 'PUT', 'PATCH'].includes(request.method)) return methodRequired('GET, PUT, PATCH')
        const owner = request.headers.has('authorization') ? (await getTradingUser(request, env)).id : undefined
        const watchlists = env.orderStore.monitorWatchlists
        if (request.method === 'GET') {
          return params.get('scope') === 'all' ? watchlistResponse(watchlists.getRecord(owner))
            : jsonResponse({ portfolioIds: watchlists.get(owner) })
        }
        if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
          throw new ApiError(415, 'INVALID_MONITOR_REQUEST', '请使用 JSON 提交监控组合。')
        }
        const input = await request.json().catch(() => null)
        if (request.method === 'PATCH') {
          if (!validPortfolioNames(input?.portfolioNames)) throw new ApiError(400, 'INVALID_MONITOR_NAMES', '组合备注格式无效。')
          return watchlistResponse(watchlists.importNames(owner, input.portfolioNames))
        }
        const exchange = input?.exchange === undefined ? 'binance' : input.exchange
        const valid = exchange === 'all' ? validLeadIds(input?.portfolioIds) : exchange === 'okx' ? validOkxLeadIds(input?.portfolioIds)
          : exchange === 'binance' && validMonitorIds(input?.portfolioIds)
        if (!valid) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控组合列表无效。')
        if (input.portfolioNames !== undefined && (exchange !== 'all' || !validPortfolioNames(input.portfolioNames, input.portfolioIds))) {
          throw new ApiError(400, 'INVALID_MONITOR_NAMES', '组合备注格式无效。')
        }
        if (input.portfolioMailModes !== undefined && (exchange !== 'all' || !validPortfolioMailModes(input.portfolioMailModes, input.portfolioIds))) {
          throw new ApiError(400, 'INVALID_MONITOR_MAIL_MODES', '组合的邮件推送模式无效。')
        }
        const updated = exchange === 'all' ? watchlists.replace(owner, input.portfolioIds, input.portfolioNames, input.portfolioMailModes)
          : { portfolioIds: watchlists.save(owner, input.portfolioIds, exchange) }
        onWatchlistChange?.()
        sampler.refresh()
        okx.refresh()
        if (exchange === 'all') {
          void hyperliquid.poll()
          return watchlistResponse(updated)
        }
        if (input.exchange !== undefined) return jsonResponse(updated)
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
      }
      if (pathname === positionComparisonPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const { id } = await getTradingUser(request, env)
        const store = env.orderStore
        const portfolios = store.monitorWatchlists.get(id) ?? defaultLeadPortfolios.map(portfolio => portfolio.id)
        return jsonResponse(await positionComparison(store, portfolios, params.get('symbol') ?? '', env.readBinanceMarkPrices))
      }
      if (pathname === currentPositionsPath || pathname === openingActivityPath || pathname === additionActivityPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const owner = request.headers.has('authorization') ? (await getTradingUser(request, env)).id : undefined
        const store = env.orderStore
        const portfolios = store.monitorWatchlists.get(owner) ?? defaultLeadPortfolios.map(portfolio => portfolio.id)
        if (pathname === currentPositionsPath) return jsonResponse({ portfolios: currentMonitorPositions(store, portfolios) })
        if (pathname === additionActivityPath) {
          const portfolioId = params.get('portfolioId')
          const eventId = params.get('eventId')
          if (portfolioId !== null || eventId !== null) {
            if (!portfolioId || !eventId) throw new ApiError(400, 'INVALID_MONITOR_QUERY', '加减仓明细参数无效。')
            // Keep a click on a rolling summary in the same window. The retained
            // history has one extra hour of overlap beyond the 24-hour report.
            const now = Date.now()
            const endTime = integer(params, 'endTime', now)
            if (endTime > now || endTime < now - 3_600_000) {
              throw new ApiError(400, 'INVALID_MONITOR_QUERY', '请刷新加减仓汇总后再查看明细。')
            }
            const details = portfolios.includes(portfolioId) && adjustmentActivityDetails(store.hyperliquid, portfolioId, eventId, endTime, owner)
            if (!details) throw new ApiError(404, 'ADDITION_ACTIVITY_NOT_FOUND', '当前监控范围内找不到这条加减仓记录。')
            return jsonResponse(details)
          }
          return jsonResponse(await adjustmentActivity(store.hyperliquid, portfolios, {
            owner, settlementAssets: valuation.hyperliquidSettlementAssets, usdcRates: valuation.hyperliquidUsdcRates,
          }))
        }
        return jsonResponse(await openingActivity(store, portfolios, {
          owner, readMarks: env.readBinanceMarkPrices, settlementAssets: valuation.hyperliquidSettlementAssets,
        }))
      }
      const closedPositions = pathname === closedPositionsPath
      if (closedPositions && request.method === 'GET') {
        const page = env.orderStore.observedPositions.page(params.get('portfolioId'),
          integer(params, 'pageNumber', 1), integer(params, 'pageSize', 10))
        return jsonResponse({ ...page, rows: page.rows.map(row => ({ ...row, source: 'binance' })) })
      }
      if (pathname === hyperliquidLeaderboardPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        return jsonResponse(await hyperliquid.leaderboard())
      }
      if (pathname === hyperliquidFillsPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const portfolioId = params.get('portfolioId')
        const address = hyperliquidAddress(portfolioId)
        const symbol = params.get('symbol') ?? ''
        const side = params.get('positionSide')
        if (!address || symbol.length > 64 || (side !== null && (!symbol || !['LONG', 'SHORT'].includes(side)))) {
          throw new ApiError(400, 'INVALID_MONITOR_QUERY', '钱包地址、合约或持仓方向无效。')
        }
        const store = env.orderStore.hyperliquid
        const state = store.status(address)
        const at = Date.now()
        let data
        if (side === null) {
          data = { rows: store.fills(address, at, symbol, 100) }
        } else {
          const position = state.positions?.find(row => row.symbol === symbol && row.side === side)
          if (!position) throw new ApiError(409, 'HYPERLIQUID_POSITION_CHANGED', '仓位已变化，请返回持仓重新查看。')
          data = hyperliquidOpenPositionReductions(store, portfolioId, at, position)
        }
        return jsonResponse({ ...data, sampledAt: state.fillsAt ?? null,
          streaming: hyperliquidLive(state.wsFillsAt), cappedAt: state.cappedAt ?? null, error: state.fillError ?? '' })
      }
      if (pathname === '/api/monitor/trades') {
        if (request.method !== 'GET') return methodRequired('GET')
        const portfolioId = params.get('portfolioId')
        const pageSize = integer(params, 'pageSize', 10)
        const page = env.orderStore.observedTrades.page({ portfolioId, startTime: integer(params, 'startTime'),
          endTime: integer(params, 'endTime'), pageSize, cursor: params.get('cursor') ?? undefined,
          symbol: params.get('symbol') ?? undefined })
        return jsonResponse({ ...page, list: page.list.map(row => ({ ...row, source: 'binance' })) })
      }
      if (pathname === positionGroupsPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const portfolioId = params.get('portfolioId')
        const pageSize = integer(params, 'pageSize', 10)
        const groupId = params.get('groupId')
        const positions = env.orderStore.observedPositions
        if (groupId != null) {
          const page = positions.monitorDetails(portfolioId, groupId, integer(params, 'revision'),
            integer(params, 'pageNumber', 1), pageSize)
          return jsonResponse({ ...page, rows: page.rows.map(row => ({ ...row, source: 'binance' })) })
        }
        const all = params.get('all') === '1'
        const data = await positionMonitorPage(env.orderStore, { portfolioId, startTime: integer(params, 'startTime'),
          endTime: integer(params, 'endTime'), pageSize, cursor: params.get('cursor') ?? undefined,
          symbol: params.get('symbol') ?? '', status: params.get('status') ?? '', underlying: params.get('underlying') ?? '',
          heldAssets: heldAssetFilter(params), all },
        params.get('notional') === '1' ? valuation : undefined)
        return jsonResponse(all ? { ...data, list: await resolveMonitorPositionAssets(data.list, valuation) } : data)
      }
      const manualPosition = pathname === manualPositionsPath
      if (request.method !== 'POST' && !(manualPosition && request.method === 'DELETE')) {
        return methodRequired(manualPosition ? 'POST, DELETE' : closedPositions ? 'GET, POST' : 'POST')
      }
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        throw new ApiError(415, 'INVALID_MONITOR_REQUEST', '请使用 JSON 提交监控请求。')
      }
      const input = await request.json().catch(() => null)
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控参数无效。')
      if (pathname === okxPositionsPath) return jsonResponse(env.orderStore.okxLeads.page(input))
      if (closedPositions) {
        if (!validLeadIds(input.portfolioIds)) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控组合列表无效。')
        const data = input.all === true ? closedMonitorPositions(env.orderStore, input.portfolioIds)
          : closedMonitorPage(env.orderStore, input.portfolioIds, input.pageNumber ?? 1, input.pageSize ?? 10)
        return jsonResponse({ ...data, rows: await resolveMonitorPositionAssets(data.rows, valuation) })
      }
      if (manualPosition) {
        const positions = env.orderStore.observedPositions
        return jsonResponse(request.method === 'POST'
          ? positions.createManual(input.portfolioId, input.tradeIds)
          : positions.removeManual(input.portfolioId, input.positionId))
      }
      if (pathname === '/api/monitor/position-pnl') {
        if (!validLeadIds(input.portfolioIds)) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控组合列表无效。')
        return jsonResponse(await monitorPositionPnl(env.orderStore, input.portfolioIds, valuation))
      }
      // Older open tabs may still call the previous public history routes.
      // Serve the same local archive there.
      if (pathname === '/api/binance/latest-records') {
        const page = env.orderStore.observedTrades.page({ portfolioId: input.portfolioId, startTime: input.startTime,
          endTime: input.endTime, pageSize: input.pageSize, cursor: input.indexValue })
        return jsonResponse({ success: true, code: '000000', data: { list: page.list, total: page.total, indexValue: page.cursor ?? '-1' } })
      }
      const page = env.orderStore.observedPositions.page(input.portfolioId, input.pageNumber, input.pageSize)
      const list = page.rows.map(row => ({ ...row, status: 'All Closed', marginAsset: row.asset }))
      return jsonResponse({ success: true, code: '000000', data: { list, total: page.total } })
    } catch (error) {
      return apiErrorResponse(error)
    }
  }
  return { handle, close() {
    valuation.close()
    return Promise.all([sampler.close(), okx.close(), hyperliquid.close()])
  } }
}
