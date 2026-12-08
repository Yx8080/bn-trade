import { isBinancePortfolioId, okxLeadCode } from '../shared/lead-portfolios.js'
import type { LeadExchange } from './portfolios'

export const DAY_MS = 86_400_000

const PAGE_SIZE = 10
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8 })
const twoDecimalOptions = { minimumFractionDigits: 2, maximumFractionDigits: 2 }
const twoDecimalFormat = new Intl.NumberFormat('zh-CN', twoDecimalOptions)
const signedAmountFormat = new Intl.NumberFormat('zh-CN', { ...twoDecimalOptions, signDisplay: 'exceptZero' })
const feeFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 3, maximumFractionDigits: 3 })
const smallAmountFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 8 })

export interface Trade {
  symbol: string
  baseAsset: string
  quoteAsset: string
  side: string
  type: string
  positionSide: string
  executedQty: number | null
  avgPrice: number | null
  quoteQuantity?: number | null
  totalPnl: number | null
  orderTime: number | null
  orderUpdateTime: number
}

export interface TradeQuery {
  portfolioId: string
  startTime: number
  endTime: number
  symbol?: string
}

export interface ObservedTrade extends Trade {
  observedId: string
  observedAt?: number | null
}

export type ObservedPositionStatus = 'open' | 'closed' | 'unmatched'

export interface ObservedPositionGroup {
  groupId: string
  revision: number
  symbol: string
  positionSide: 'LONG' | 'SHORT'
  status: ObservedPositionStatus
  asset: string
  baseAsset: string
  openedAt: number | null
  lastOpenedAt: number | null
  updatedAt: number
  observedAt?: number | null
  tradeCount: number
  avgOpenPrice: number | null
  openedVolume: number | null
  closedVolume: number
  remaining: number | null
  closingPnl: number | null
  missingPnl: boolean
}

export interface TradePage {
  list: ObservedTrade[]
  total: number
  cursor?: string
}

export interface ObservationStatus {
  portfolioId: string
  startedAt: number
  lastSuccessAt: number | null
  syncing?: boolean
  lastPositionChangeAt?: number | null
  error: string
}

export class TradeRequestError extends Error {
  readonly status: number
  readonly retryAfterMs: number

  constructor(message: string, status: number, retryAfterMs: number) {
    super(message)
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

export function formatNumber(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? numberFormat.format(value) : '—'
}

export function formatMarketPrice(price: string) {
  return price.includes('.') ? price.replace(/0+$/, '').replace(/\.$/, '') : price
}

const fundingRateFormat = new Intl.NumberFormat('zh-CN', {
  style: 'percent', signDisplay: 'exceptZero', minimumFractionDigits: 4, maximumFractionDigits: 6,
})

export function formatFundingRate(rate: number) {
  return fundingRateFormat.format(rate)
}

export function formatAmount(value: number | null | undefined, signed = false) {
  if (value == null || !Number.isFinite(value)) return '—'
  return (signed || value <= 0 ? signedAmountFormat : twoDecimalFormat).format(value)
}

export function formatFee(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? feeFormat.format(value) : '—'
}

export function formatTradeAmount(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '—'
  return (Math.abs(value) > 1 ? twoDecimalFormat : smallAmountFormat).format(value)
}

export function detailUrl(id: string) {
  return `https://www.binance.com/zh-CN/copy-trading/lead-details/${id}`
}

export function numericValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeTrade(row: ObservedTrade): ObservedTrade {
  return {
    ...row,
    executedQty: numericValue(row.executedQty),
    avgPrice: numericValue(row.avgPrice),
    quoteQuantity: numericValue(row.quoteQuantity),
    totalPnl: numericValue(row.totalPnl),
    orderTime: numericValue(row.orderTime),
    orderUpdateTime: numericValue(row.orderUpdateTime) ?? NaN,
  }
}

export function parsePortfolioId(input: string) {
  const value = input.trim()
  if (/^\d+$/.test(value)) return value

  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && ['binance.com', 'www.binance.com'].includes(url.hostname)) {
      return url.pathname.match(/\/copy-trading\/lead-details\/(\d+)\/?$/)?.[1]
    }
  } catch {
    return undefined
  }
}

export function tradeDirection({ positionSide, side, executedQty }: Trade) {
  if ((executedQty ?? 0) > 0 && (side === 'BUY' || side === 'SELL')) {
    if (positionSide === 'LONG') return side === 'BUY' ? '开多' : '平多'
    if (positionSide === 'SHORT') return side === 'SELL' ? '开空' : '平空'
  }
}

export function tradeValue(price: number | null, quantity: number | null, quoteQuantity?: number | null) {
  if (quoteQuantity != null) return quoteQuantity
  return price != null && quantity != null ? price * quantity : null
}

export function shanghaiDate(time: number) {
  return new Date(time + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

export function formatTradeTime(time: number) {
  const date = new Date(time + SHANGHAI_OFFSET_MS)
  return Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 19).replace('T', ' ')
    : '—'
}

function retryDelay(header: string | null) {
  if (!header) return 0
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return Number.isSafeInteger(delay) ? Math.max(0, delay) : 0
}

async function monitorRequest<T>(url: string, init: RequestInit, signal?: AbortSignal, timeoutMs = 15_000) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetch(url, {
    cache: 'no-store', ...init,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const retryAfterMs = retryDelay(response.headers.get('retry-after'))
  const payload = await response.json().catch(cause => {
    if (cause instanceof SyntaxError) return null
    throw cause
  })
  if (!response.ok) {
    const message = typeof payload?.message === 'string' ? payload.message.trim() : ''
    throw new TradeRequestError(
      message || `查询接口返回 HTTP ${response.status}，请稍后重试。`,
      response.status,
      retryAfterMs,
    )
  }
  return payload as T
}

function observedQueryParams(query: TradeQuery, cursor?: string) {
  const params = new URLSearchParams({ portfolioId: query.portfolioId, startTime: String(query.startTime),
    endTime: String(query.endTime), pageSize: String(PAGE_SIZE) })
  if (query.symbol) params.set('symbol', query.symbol)
  if (cursor) params.set('cursor', cursor)
  return params
}

export async function fetchObservedTrades(query: TradeQuery, cursor?: string, signal?: AbortSignal): Promise<TradePage> {
  const params = observedQueryParams(query, cursor)
  const data = await monitorRequest<TradePage>(`/api/monitor/trades?${params}`, {}, signal)
  if (!Array.isArray(data?.list) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    data.list.some(row => typeof row?.observedId !== 'string' || !row.observedId) ||
    (data.cursor != null && (typeof data.cursor !== 'string' || !data.cursor || data.cursor === cursor))) {
    throw new Error('本地成交记录格式无效，请重新查询。')
  }
  return { list: data.list.map(normalizeTrade), total: data.total, cursor: data.cursor ?? undefined }
}

export async function fetchObservedPositionGroups(query: TradeQuery & { status?: ObservedPositionStatus }, cursor?: string,
  signal?: AbortSignal) {
  const params = observedQueryParams(query, cursor)
  if (query.status) params.set('status', query.status)
  const data = await monitorRequest<{ list: ObservedPositionGroup[]; total: number; cursor?: string }>(
    `/api/monitor/position-groups?${params}`, {}, signal)
  if (!Array.isArray(data?.list) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    (data.cursor != null && (typeof data.cursor !== 'string' || !data.cursor || data.cursor === cursor)) ||
    data.list.some(row => typeof row?.groupId !== 'string' || !row.groupId ||
      !Number.isSafeInteger(row.revision) || !Number.isSafeInteger(row.updatedAt))) {
    throw new Error('本地仓位列表格式无效，请重新查询。')
  }
  return data
}

export async function fetchObservedPositionDetails(portfolioId: string, groupId: string, revision: number,
  pageNumber: number, signal?: AbortSignal) {
  const params = new URLSearchParams({ portfolioId, groupId, revision: String(revision),
    pageNumber: String(pageNumber), pageSize: '25' })
  const data = await monitorRequest<{ rows: ObservedTrade[]; total: number; pageSize: number }>(
    `/api/monitor/position-groups?${params}`, {}, signal)
  if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    !Number.isSafeInteger(data.pageSize) || data.pageSize < 1 || data.rows.some(row => typeof row?.observedId !== 'string')) {
    throw new Error('本地成交明细格式无效，请重新查询。')
  }
  return { ...data, rows: data.rows.map(normalizeTrade) }
}

export async function fetchObservationStatus(portfolioIds: string[], signal: AbortSignal) {
  const params = new URLSearchParams(portfolioIds.map(id => ['portfolioId', id]))
  const data = await monitorRequest<{ portfolios: ObservationStatus[] }>(`/api/monitor/status?${params}`, {}, signal)
  if (!Array.isArray(data?.portfolios)) throw Error('服务未能确认监控状态。')
  return data.portfolios
}

export type PriceCategory = 'crypto' | 'stock' | 'other'

export interface PriceMarket {
  symbol: string
  quoteAsset: string
  category: PriceCategory
  latest: { price: string; time: number } | null
}

export interface PriceWatchEntry {
  symbol: string
  category: PriceCategory | null
}

export type PriceWatchlistChange = { action: 'add' | 'remove'; symbol: string } | { action: 'import'; symbols: string[] }

export function isPriceSymbol(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,64}$/u.test(value)
}

function isPriceCategory(value: unknown): value is PriceCategory {
  return value === 'crypto' || value === 'stock' || value === 'other'
}

export async function fetchPriceMarkets(signal: AbortSignal) {
  const data = await monitorRequest<{ markets: PriceMarket[] }>('/api/monitor/market-prices', {}, signal)
  if (!Array.isArray(data?.markets) || data.markets.some(row => !isPriceSymbol(row?.symbol)
    || typeof row.quoteAsset !== 'string' || !isPriceCategory(row.category)
    || (row.latest !== null && (typeof row.latest?.price !== 'string'
      || !Number.isSafeInteger(row.latest.time) || row.latest.time <= 0)))) throw Error('合约列表格式无效。')
  return data.markets
}

export async function requestPriceWatchlist(change?: PriceWatchlistChange, signal?: AbortSignal) {
  const init = change ? {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
  } : {}
  const data = await monitorRequest<{ entries: PriceWatchEntry[] }>('/api/monitor/market-watchlist', init, signal)
  if (!Array.isArray(data?.entries) || data.entries.some(row => !isPriceSymbol(row?.symbol)
    || (row.category !== null && !isPriceCategory(row.category)))) throw Error('关注列表格式无效。')
  return data.entries
}

export interface FundingMarket {
  symbol: string
  rate: number
  markPrice: string
  intervalHours: number | null
  nextFundingTime: number
  time?: number
}

export interface FundingSnapshot {
  updatedAt: number
  source: 'websocket' | 'rest'
  stale: boolean
  rows: FundingMarket[]
}

export function subscribeFundingSnapshots(receive: (snapshot: FundingSnapshot | null, failed: boolean) => void, symbols?: string) {
  const query = symbols ? '?' + new URLSearchParams({ symbols }) : ''
  const stream = new EventSource('/api/monitor/funding-rates/stream' + query)
  stream.onmessage = event => {
    let data: FundingSnapshot | { updatedAt: null; source: null; stale: boolean; rows: FundingMarket[] }
    try { data = JSON.parse(event.data) } catch { receive(null, true); return }
    if (data?.updatedAt === null && data.source === null) {
      receive(null, data.stale === true)
      return
    }
    if (!Number.isSafeInteger(data?.updatedAt) || data.updatedAt <= 0 || typeof data.stale !== 'boolean'
      || (data.source !== 'websocket' && data.source !== 'rest') || !Array.isArray(data.rows)
      || data.rows.some(row => typeof row?.symbol !== 'string' || !Number.isFinite(row.rate)
        || typeof row.markPrice !== 'string' || !/^\d+(?:\.\d+)?$/.test(row.markPrice) || !(Number(row.markPrice) > 0)
        || !Number.isSafeInteger(row.nextFundingTime) || row.nextFundingTime <= 0
        || (row.intervalHours !== null && (!Number.isSafeInteger(row.intervalHours) || row.intervalHours <= 0)))) {
      receive(null, true)
      return
    }
    receive(data, false)
  }
  stream.onerror = () => receive(null, true)
  return () => stream.close()
}

export interface FundingAnomalyRules {
  scope: 'hourly' | 'all'
  minimumPercent: number
  increasePoints: number
  flipPercent: number
}

const anomalyLabels = { surge: '费率快速放大', flip: '付费方向翻转', interval: '切换为每小时结算' }

export interface FundingAnomaly {
  id: number
  kind: keyof typeof anomalyLabels
  symbol: string
  rate: number
  baselineRate: number | null
  intervalHours: number
  previousIntervalHours: number | null
  nextFundingTime: number
  detectedAt: number
}

export interface FundingAnomalyFeed {
  rules: FundingAnomalyRules
  events: FundingAnomaly[]
}

export function fundingAnomalyLabel(event: FundingAnomaly) {
  return anomalyLabels[event.kind]
}

export function fundingAnomalyChange(event: FundingAnomaly) {
  const rate = formatFundingRate(event.rate)
  if (event.kind === 'interval') return `${event.previousIntervalHours} 小时 → 1 小时 · ${rate}`
  return event.baselineRate === null ? rate : `${formatFundingRate(event.baselineRate)} → ${rate}`
}

export function subscribeFundingAnomalies(receive: (feed: FundingAnomalyFeed | null) => void) {
  const stream = new EventSource('/api/monitor/funding-anomalies/stream')
  stream.onmessage = message => {
    let data: FundingAnomalyFeed
    try { data = JSON.parse(message.data) } catch { receive(null); return }
    if ((data?.rules?.scope !== 'hourly' && data?.rules?.scope !== 'all') || !Array.isArray(data?.events)
      || data.events.some(event => !Number.isSafeInteger(event?.id) || typeof event.symbol !== 'string'
        || !Object.hasOwn(anomalyLabels, event.kind))) { receive(null); return }
    receive(data)
  }
  stream.onerror = () => receive(null)
  return () => stream.close()
}

export async function saveFundingAnomalyRules(rules: FundingAnomalyRules, signal: AbortSignal) {
  await monitorRequest('/api/monitor/funding-anomalies', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rules),
  }, signal)
}

export type CloseMailState = 'enabled' | 'disabled' | 'invalid'

export async function fetchCloseMailState(signal: AbortSignal): Promise<CloseMailState> {
  const data = await monitorRequest<{ state: CloseMailState }>('/api/monitor/mail-status', {}, signal)
  if (data?.state === 'enabled' || data?.state === 'disabled' || data?.state === 'invalid') return data.state
  throw Error('无法读取邮件配置状态。')
}

export async function sendCloseMailTest(signal: AbortSignal) {
  const data = await monitorRequest<{ message: string }>('/api/monitor/test-mail', { method: 'POST' }, signal, 45_000)
  if (typeof data?.message !== 'string') throw Error('无法确认发送结果，请查看收件箱后再试。')
  return data.message
}

function validSavedPortfolios(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(id => isBinancePortfolioId(id) || okxLeadCode(id))
}

export async function saveMonitoredPortfolios(portfolioIds: string[], token?: string, exchange?: LeadExchange) {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (token) headers.set('Authorization', 'Bearer ' + token)
  const data = await monitorRequest<{ portfolioIds: string[] }>('/api/monitor/watchlist', {
    method: 'PUT', headers, body: JSON.stringify({ portfolioIds, exchange }),
  })
  if (!exchange) return portfolioIds
  if (!validSavedPortfolios(data?.portfolioIds)) throw Error('服务未能确认更新后的监控组合列表。')
  return data.portfolioIds
}

export async function fetchMonitoredPortfolios(token: string, signal: AbortSignal) {
  const headers = token ? { Authorization: 'Bearer ' + token } : undefined
  const data = await monitorRequest<{ portfolioIds: string[] | null }>('/api/monitor/watchlist', { headers }, signal)
  if (data?.portfolioIds === null) return null
  if (!validSavedPortfolios(data?.portfolioIds)) {
    throw Error('服务返回的监控组合列表无效。')
  }
  return data.portfolioIds
}

export type OkxLeadKind = 'current' | 'closed'

export interface OkxLeadPosition {
  portfolioId: string
  positionId: string
  symbol: string | null
  direction: 'long' | 'short' | null
  asset: string | null
  quantity: number | null
  openedAt: number | null
  closedAt: number | null
  openPrice: number | null
  otherPrice: number | null
  pnl: number | null
  observedAt: number
}

export interface OkxLeadStatus {
  portfolioId: string
  current: { lastSuccessAt: number | null; error: string }
  closed: { lastSuccessAt: number | null; error: string }
}

export async function fetchOkxLeadStatus(portfolioIds: string[], signal: AbortSignal) {
  const batches = []
  for (let start = 0; start < portfolioIds.length; start += 100) {
    const query = new URLSearchParams(portfolioIds.slice(start, start + 100).map(id => ['portfolioId', id]))
    batches.push(monitorRequest<{ portfolios: OkxLeadStatus[] }>(`/api/monitor/okx/status?${query}`, {}, signal))
  }
  const statuses = await Promise.all(batches)
  if (statuses.some(data => !Array.isArray(data?.portfolios))) throw new Error('无法读取欧易带单监控状态。')
  return statuses.flatMap(data => data.portfolios)
}

export async function fetchOkxLeadPositions(query: { portfolioIds: string[]; kind: OkxLeadKind; symbol: string },
  pageNumber: number, signal: AbortSignal) {
  const data = await monitorRequest<{ rows: OkxLeadPosition[]; total: number; pageSize: number }>('/api/monitor/okx/positions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...query, pageNumber }),
  }, signal)
  if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    !Number.isSafeInteger(data.pageSize) || data.pageSize < 1 ||
    data.rows.some(row => typeof row?.positionId !== 'string' || !query.portfolioIds.includes(row.portfolioId))) {
    throw new Error('欧易带单仓位列表格式无效，请重新查询。')
  }
  return data
}

export interface ClosedPosition {
  positionId: string
  portfolioId: string
  symbol: string
  side: string
  asset: string
  opened: number | null
  closed: number | null
  avgCost: number | null
  avgClosePrice: number | null
  closedVolume: number | null
  closingPnl: number | null
  disclosedPnl?: number
  manual?: boolean
  roi: number | null
}

export interface PositionPnlSummary {
  assets: { asset: string; total: number; closed: number | null; partial: number | null }[]
  excludedCloses: number
  closedPositions: { portfolioId: string; wins: number; withPnl: number; total: number }[]
}

export async function fetchPositionPnl(portfolioIds: string[], signal: AbortSignal) {
  const data = await monitorRequest<PositionPnlSummary>('/api/monitor/position-pnl', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds }),
  }, signal)
  const requested = new Set(portfolioIds)
  if (!Array.isArray(data?.assets) || !Number.isSafeInteger(data.excludedCloses) || data.excludedCloses < 0 ||
    data.assets.some(row => typeof row?.asset !== 'string' || !row.asset || !Number.isFinite(row.total) ||
      (row.closed !== null && !Number.isFinite(row.closed)) || (row.partial !== null && !Number.isFinite(row.partial))) ||
    !Array.isArray(data.closedPositions) || data.closedPositions.some(row => !requested.has(row?.portfolioId) ||
      !Number.isSafeInteger(row.wins) || !Number.isSafeInteger(row.withPnl) || !Number.isSafeInteger(row.total) ||
      row.wins < 0 || row.wins > row.withPnl || row.withPnl > row.total)) {
    throw new Error('本地平仓盈亏汇总格式无效。')
  }
  return data
}

export async function fetchClosedPositions(portfolioIds: string[], pageNumber: number, signal?: AbortSignal) {
  const data = await monitorRequest<{ rows: ClosedPosition[]; total: number; pageSize: number }>('/api/monitor/positions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds, pageNumber, pageSize: PAGE_SIZE }),
  }, signal)
  if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    !Number.isSafeInteger(data.pageSize) || data.pageSize < 1 ||
    data.rows.some(row => typeof row?.portfolioId !== 'string' || !portfolioIds.includes(row.portfolioId))) {
    throw new Error('本地已平仓位记录格式无效，请重新查询。')
  }
  return data
}

async function changeManualPosition(method: 'POST' | 'DELETE', input: object) {
  const data = await monitorRequest<{ positionId: string }>('/api/monitor/manual-positions', {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  })
  if (typeof data?.positionId !== 'string' || !data.positionId) {
    throw new Error('本地归集记录格式无效，请刷新查看结果。')
  }
  return data
}

export function createManualPosition(portfolioId: string, tradeIds: string[]) {
  return changeManualPosition('POST', { portfolioId, tradeIds })
}

export function removeManualPosition(portfolioId: string, positionId: string) {
  return changeManualPosition('DELETE', { portfolioId, positionId })
}
