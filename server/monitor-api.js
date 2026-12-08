import { ApiError, apiErrorResponse, getTradingEnvironment, getTradingUser, jsonResponse } from '../worker/trading.js'
import { isBinancePortfolioId, okxLeadCode } from '../shared/lead-portfolios.js'
import { createOkxLeadMonitor } from './okx-lead-monitor.js'
import { createPortfolioMonitor } from './portfolio-monitor.js'
import { validMonitorIds, validOkxLeadIds } from './monitor-watchlists.js'

export const manualPositionsPath = '/api/monitor/manual-positions'
export const positionGroupsPath = '/api/monitor/position-groups'
export const closedPositionsPath = '/api/monitor/positions'
export const okxPositionsPath = '/api/monitor/okx/positions'
export const okxStatusPath = '/api/monitor/okx/status'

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

export function createMonitorApi(env, onCopyUpdate) {
  const sampler = createPortfolioMonitor({ fetchBinance: env.fetchBinance, getStore: () => env.orderStore.observedTrades,
    getPortfolioIds: () => env.orderStore.monitorWatchlists.ids().filter(isBinancePortfolioId),
    getSamplerStore: () => env.orderStore.monitorSampler,
    getCopyPortfolios: () => env.orderStore.copy.monitoredPortfolios(getTradingEnvironment(env)),
    getCopySignals: () => env.orderStore.copySignals, onCopyUpdate })
  const okx = createOkxLeadMonitor({ fetchOkx: env.fetchOkx, getStore: () => env.orderStore.okxLeads,
    getPortfolioIds: () => env.orderStore.monitorWatchlists.ids().filter(okxLeadCode) })

  async function handle(request) {
    try {
      const { pathname, searchParams: params } = new URL(request.url)
      if (pathname === '/api/monitor/status') {
        if (request.method !== 'GET') return methodRequired('GET')
        const ids = params.getAll('portfolioId')
        if (!validMonitorIds(ids, 100)) throw new ApiError(400, 'INVALID_MONITOR_QUERY', '监控组合 ID 无效。')
        return jsonResponse({ portfolios: sampler.status(ids) })
      }
      if (pathname === okxStatusPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const ids = params.getAll('portfolioId')
        if (!validOkxLeadIds(ids, 100)) throw new ApiError(400, 'INVALID_OKX_LEAD_QUERY', '欧易带单员 ID 无效。')
        return jsonResponse({ portfolios: okx.status(ids) })
      }
      if (pathname === '/api/monitor/watchlist') {
        if (request.method !== 'GET' && request.method !== 'PUT') return methodRequired('GET, PUT')
        const owner = request.headers.has('authorization') ? (await getTradingUser(request, env)).id : undefined
        const watchlists = env.orderStore.monitorWatchlists
        if (request.method === 'GET') return jsonResponse({ portfolioIds: watchlists.get(owner) })
        if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
          throw new ApiError(415, 'INVALID_MONITOR_REQUEST', '请使用 JSON 提交监控组合。')
        }
        const input = await request.json().catch(() => null)
        const exchange = input?.exchange === undefined ? 'binance' : input.exchange
        const valid = exchange === 'okx' ? validOkxLeadIds(input?.portfolioIds)
          : exchange === 'binance' && validMonitorIds(input?.portfolioIds)
        if (!valid) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控组合列表无效。')
        const portfolioIds = watchlists.save(owner, input.portfolioIds, exchange)
        sampler.refresh()
        okx.refresh()
        if (input.exchange !== undefined) return jsonResponse({ portfolioIds })
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
      }
      const closedPositions = pathname === closedPositionsPath
      if (closedPositions && request.method === 'GET') {
        return jsonResponse(env.orderStore.observedPositions.page(params.get('portfolioId'),
          integer(params, 'pageNumber', 1), integer(params, 'pageSize', 10)))
      }
      if (pathname === '/api/monitor/trades') {
        if (request.method !== 'GET') return methodRequired('GET')
        const portfolioId = params.get('portfolioId')
        const pageSize = integer(params, 'pageSize', 10)
        return jsonResponse(env.orderStore.observedTrades.page({ portfolioId, startTime: integer(params, 'startTime'),
          endTime: integer(params, 'endTime'), pageSize, cursor: params.get('cursor') ?? undefined,
          symbol: params.get('symbol') ?? undefined }))
      }
      if (pathname === positionGroupsPath) {
        if (request.method !== 'GET') return methodRequired('GET')
        const portfolioId = params.get('portfolioId')
        const pageSize = integer(params, 'pageSize', 10)
        const groupId = params.get('groupId')
        const positions = env.orderStore.observedPositions
        if (groupId != null) {
          return jsonResponse(positions.monitorDetails(portfolioId, groupId, integer(params, 'revision'),
            integer(params, 'pageNumber', 1), pageSize))
        }
        return jsonResponse(positions.monitorPage({ portfolioId, startTime: integer(params, 'startTime'),
          endTime: integer(params, 'endTime'), pageSize, cursor: params.get('cursor') ?? undefined,
          symbol: params.get('symbol') ?? undefined, status: params.get('status') ?? undefined }))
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
        if (!validMonitorIds(input.portfolioIds)) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控组合列表无效。')
        return jsonResponse(env.orderStore.observedPositions.page(input.portfolioIds, input.pageNumber ?? 1, input.pageSize ?? 10))
      }
      if (manualPosition) {
        const positions = env.orderStore.observedPositions
        return jsonResponse(request.method === 'POST'
          ? positions.createManual(input.portfolioId, input.tradeIds)
          : positions.removeManual(input.portfolioId, input.positionId))
      }
      if (pathname === '/api/monitor/position-pnl') {
        if (!validMonitorIds(input.portfolioIds)) throw new ApiError(400, 'INVALID_MONITOR_REQUEST', '监控组合列表无效。')
        return jsonResponse(env.orderStore.observedPositions.summary(input.portfolioIds))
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
  return { handle, close: () => Promise.all([sampler.close(), okx.close()]) }
}
