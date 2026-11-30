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
}

export interface ObservedTrade extends Trade {
  observedId: string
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

export async function fetchObservedTrades(query: TradeQuery, cursor?: string, signal?: AbortSignal): Promise<TradePage> {
  const params = new URLSearchParams({ portfolioId: query.portfolioId, startTime: String(query.startTime),
    endTime: String(query.endTime), pageSize: String(PAGE_SIZE) })
  if (cursor) params.set('cursor', cursor)
  const data = await monitorRequest<TradePage>(`/api/monitor/trades?${params}`, {}, signal)
  if (!Array.isArray(data?.list) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    data.list.some(row => typeof row?.observedId !== 'string' || !row.observedId) ||
    (data.cursor != null && (typeof data.cursor !== 'string' || !data.cursor || data.cursor === cursor))) {
    throw new Error('本地成交记录格式无效，请重新查询。')
  }
  return { list: data.list.map(normalizeTrade), total: data.total, cursor: data.cursor ?? undefined }
}

export async function fetchObservationStatus(portfolioIds: string[], signal: AbortSignal) {
  const params = new URLSearchParams(portfolioIds.map(id => ['portfolioId', id]))
  const data = await monitorRequest<{ portfolios: ObservationStatus[] }>(`/api/monitor/status?${params}`, {}, signal)
  if (!Array.isArray(data?.portfolios)) throw Error('服务未能确认监控状态。')
  return data.portfolios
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

export async function saveMonitoredPortfolios(portfolioIds: string[], token?: string) {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (token) headers.set('Authorization', 'Bearer ' + token)
  await monitorRequest('/api/monitor/watchlist', { method: 'PUT', headers, body: JSON.stringify({ portfolioIds }) })
}

export async function fetchMonitoredPortfolios(token: string, signal: AbortSignal) {
  const headers = token ? { Authorization: 'Bearer ' + token } : undefined
  const data = await monitorRequest<{ portfolioIds: string[] | null }>('/api/monitor/watchlist', { headers }, signal)
  if (data?.portfolioIds === null) return null
  if (!Array.isArray(data?.portfolioIds) || data.portfolioIds.some(id => typeof id !== 'string' || !/^\d{1,30}$/.test(id))) {
    throw Error('服务返回的监控组合列表无效。')
  }
  return data.portfolioIds
}

export interface ClosedPosition {
  positionId: string
  symbol: string
  side: string
  asset: string
  opened: number | null
  closed: number | null
  avgCost: number | null
  avgClosePrice: number | null
  closedVolume: number | null
  closingPnl: number | null
  roi: number | null
}

export async function fetchClosedPositions(portfolioId: string, pageNumber: number, signal?: AbortSignal) {
  const params = new URLSearchParams({ portfolioId, pageNumber: String(pageNumber), pageSize: String(PAGE_SIZE) })
  const data = await monitorRequest<{ rows: ClosedPosition[]; total: number; pageSize: number }>(
    `/api/monitor/positions?${params}`, {}, signal)
  if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    !Number.isSafeInteger(data.pageSize) || data.pageSize < 1) {
    throw new Error('本地已平仓位记录格式无效，请重新查询。')
  }
  return data
}
