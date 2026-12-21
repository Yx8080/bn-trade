import { hyperliquidAddress, hyperliquidWalletUrl, isLeadMailMode, leadSource, monitorUnderlying, okxLeadUrl,
  type LeadMailMode, type LeadSource } from '../shared/lead-portfolios.js'
import type { AutoSimulation, SimulationPlan, SimulationReport } from './funding-arbitrage'
import type { FundingPnlPage } from './funding-pnl'
import type { AlphaAnalysis, AlphaReview } from './alpha'
import type { AlphaDex, AlphaHolders } from './alpha-dex'

export const DAY_MS = 86_400_000

const PAGE_SIZE = 10
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8 })
const twoDecimalOptions = { minimumFractionDigits: 2, maximumFractionDigits: 2 }
const twoDecimalFormat = new Intl.NumberFormat('zh-CN', twoDecimalOptions)
const signedAmountFormat = new Intl.NumberFormat('zh-CN', { ...twoDecimalOptions, signDisplay: 'exceptZero' })
const feeFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 3, maximumFractionDigits: 3 })
const smallAmountFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 8 })
const smallPnlAmountFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 2 })
const smallPnlPriceFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 4 })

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
  source?: LeadSource
  groupId: string
  revision: number
  symbol: string
  positionSide: 'LONG' | 'SHORT' | null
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
  closedVolume: number | null
  closedVolumePartial?: boolean
  unlinkedReductions?: HyperliquidReductionTotals
  remaining: number | null
  closingPnl: number | null
  missingPnl: boolean
  unrealizedPnl?: number | null
  lastTradeAt?: number | null
  markPrice?: number | null
  positionNotional?: number | null
  notionalUsdt?: number | null
  liquidationPrice?: number | null
  leverage?: number | null
}

export interface PositionNotionalSummary {
  long: number
  short: number
  unknown: number
  valued: number
  missing: number
}

export interface PositionAssetSummary extends PositionNotionalSummary {
  underlying: string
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
  streaming?: boolean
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

export function formatPnlAmount(value: number | null | undefined, signed = false) {
  if (value == null || !Number.isFinite(value) || value === 0 || Math.abs(value) >= 0.005) {
    return formatAmount(value, signed)
  }
  const amount = Math.abs(value) < 0.0001 ? value.toExponential(1) : smallPnlAmountFormat.format(value)
  return signed && value > 0 ? '+' + amount : amount
}

export function formatPnlPrice(value: string | number | null | undefined) {
  const price = Number(value)
  if (value == null || !Number.isFinite(price)) return '—'
  if (price > 1) return formatAmount(price)
  if (price > 0 && price < 0.000001) return price.toExponential(3)
  return smallPnlPriceFormat.format(price)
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

export function monitorDetailUrl(id: string) {
  const address = hyperliquidAddress(id)
  return address ? hyperliquidWalletUrl(address) : okxLeadUrl(id) ?? detailUrl(id)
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

export function formatTradeTimeMs(time: number) {
  const date = new Date(time + SHANGHAI_OFFSET_MS)
  return Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 23).replace('T', ' ')
    : '—'
}

export function formatTradeTime(time: number) {
  return formatTradeTimeMs(time).slice(0, 19)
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

function validNotionalSummary(summary: PositionNotionalSummary) {
  return summary && [summary.long, summary.short, summary.unknown].every(value => Number.isFinite(value) && value >= 0)
    && [summary.valued, summary.missing].every(value => Number.isSafeInteger(value) && value >= 0)
}

export async function fetchObservedPositionGroups(query: TradeQuery & {
  status?: ObservedPositionStatus; notional?: boolean; heldAssets?: string
}, signal?: AbortSignal) {
  const params = observedQueryParams(query)
  params.set('all', '1')
  if (query.status) params.set('status', query.status)
  if (query.notional) params.set('notional', '1')
  if (query.heldAssets) params.set('heldAssets', query.heldAssets)
  const data = await monitorRequest<{ list: ObservedPositionGroup[]; total: number; cursor?: string;
    notional?: PositionNotionalSummary; assets?: PositionAssetSummary[] }>(
    `/api/monitor/position-groups?${params}`, {}, signal)
  if (!Array.isArray(data?.list) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    data.list.length !== data.total || data.cursor != null ||
    data.list.some(row => typeof row?.groupId !== 'string' || !row.groupId ||
      !Number.isSafeInteger(row.revision) || !Number.isSafeInteger(row.updatedAt) ||
      (row.unrealizedPnl != null && !Number.isFinite(row.unrealizedPnl)) ||
      (row.notionalUsdt != null && (!Number.isFinite(row.notionalUsdt) || row.notionalUsdt < 0)))) {
    throw new Error('本地仓位列表格式无效，请重新查询。')
  }
  if ((data.notional && !validNotionalSummary(data.notional)) ||
    (data.assets !== undefined && (!Array.isArray(data.assets) || data.assets.some(asset =>
      typeof asset?.underlying !== 'string' || !asset.underlying || !validNotionalSummary(asset))))) {
    throw new Error('仓位金额汇总格式无效，请重新查询。')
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

export async function fetchObservationStatus(portfolioIds: string[], signal: AbortSignal, allSources = false) {
  const params = new URLSearchParams(portfolioIds.map(id => ['portfolioId', id]))
  if (allSources) params.set('scope', 'all')
  const data = await monitorRequest<{ portfolios: ObservationStatus[] }>(`/api/monitor/status?${params}`, {}, signal)
  if (!Array.isArray(data?.portfolios)) throw Error('服务未能确认监控状态。')
  return data.portfolios
}

export function subscribeHyperliquidUpdates(portfolioIds: string[], receive: (ids: string[]) => void) {
  const query = new URLSearchParams(portfolioIds.map(id => ['portfolioId', id]))
  const stream = new EventSource('/api/monitor/hyperliquid/stream?' + query)
  stream.onmessage = event => {
    let ids: unknown
    try { ids = JSON.parse(event.data) } catch { return }
    if (Array.isArray(ids) && ids.every(id => portfolioIds.includes(id))) receive(ids)
  }
  return () => stream.close()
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

export function normalizePriceQuery(input: string) {
  const query = input.trim().toUpperCase()
  return query === '英特尔' || query === '因特尔' ? 'INTC' : query
}

export function suggestPriceSymbols(symbols: Iterable<string>, query: string, excluded?: ReadonlySet<string>) {
  if (!query) return []
  const usdtPair = query + 'USDT'
  const exactMatch = (symbol: string) => Number(symbol === query || symbol === usdtPair)
  return [...symbols].filter(symbol => symbol.includes(query) && !excluded?.has(symbol))
    .sort((left, right) => exactMatch(right) - exactMatch(left)
      || Number(right.startsWith(query)) - Number(left.startsWith(query))
      || left.localeCompare(right)).slice(0, 12)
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

interface AlphaDailyMove {
  time: number
  open: number
  close: number
  change: number
}

export interface AlphaPerpetuals {
  fetchedAt: number
  dexRetryAt?: number | null
  updatedAt: number
  sources: { alpha: boolean; futures: boolean; funding: boolean }
  stale: boolean
  coinUnavailable: boolean
  ready: number
  supported: number
  scanning: boolean
  rows: {
    alphaId: string
    dex?: AlphaDex
    holders?: AlphaHolders | null
    dailyMoves?: { from: number; through: number; rise: AlphaDailyMove | null; fall: AlphaDailyMove | null } | null
    address?: string
    liveAt?: number | null
    symbol: string
    name: string
    chain: string
    icon: string | null
    marketCap: number | null
    fdv: number | null
    volume24h: number | null
    alphaPair: string
    multiplier: number
    analysis: AlphaAnalysis | null
    price: number | null
    change24h: number | null
    contracts: { symbol: string; quoteAsset: string; price: number | null; time?: number; liveAt?: number }[]
  }[]
}

export type AlphaRow = AlphaPerpetuals['rows'][number]

export async function fetchAlphaReview(signal: AbortSignal) {
  const data = await monitorRequest<AlphaReview>('/api/monitor/alpha-signals', {}, signal)
  if (!Array.isArray(data?.rows)) throw Error('Alpha 信号复盘格式无效。')
  return data
}

export async function fetchAlphaPerpetuals(signal: AbortSignal) {
  const data = await monitorRequest<AlphaPerpetuals>('/api/monitor/alpha-perpetuals', {}, signal)
  if (!Number.isSafeInteger(data?.fetchedAt) || !Array.isArray(data.rows)
    || data.rows.some(row => !row?.alphaId || !row.symbol || !Array.isArray(row.contracts) || !row.contracts.length)) {
    throw Error('Alpha 永续行情格式无效。')
  }
  return data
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

export type MarketNewsSource = 'binance' | 'okx' | 'fed'
export type MarketNewsScope = 'all' | 'watchlist' | MarketNewsSource

export interface MarketNews {
  items: { source: MarketNewsSource; title: string; url: string; publishedAt: number; category: string }[]
  sources: { source: MarketNewsSource; fetchedAt: number | null; failed: boolean }[]
}

export async function fetchMarketNews(signal: AbortSignal) {
  const data = await monitorRequest<MarketNews>('/api/monitor/market-news', {}, signal)
  if (!Array.isArray(data?.items) || !Array.isArray(data.sources)) throw Error('市场资讯格式异常。')
  return data
}

function newsAsset(symbol: string) {
  const value = symbol.trim().toUpperCase().split(':').at(-1)?.replace(/[-/](?:USDT|USDC|USD)(?:-SWAP)?$/u, '') ?? ''
  return monitorUnderlying('binance', { symbol: value })
}

export function filterMarketNews<T extends { source: MarketNewsSource; title: string; publishedAt: number | null; receivedAt?: number }>(
  items: T[], scope: MarketNewsScope, symbol: string, watched: string[], now = Date.now(),
) {
  const asset = newsAsset(symbol)
  const watchlist = scope === 'watchlist' ? new Set(watched.map(newsAsset)) : undefined
  return items.filter(item => {
    const at = item.receivedAt ?? item.publishedAt
    if (at == null || at < now - 14 * DAY_MS || (!item.receivedAt && at > now)) return false
    if (scope !== 'all' && scope !== 'watchlist' && item.source !== scope) return false
    if (!asset && !watchlist) return true
    const tickers = item.title.match(/(?<![a-zA-Z0-9])[A-Z0-9]{2,64}(?![a-zA-Z0-9])/g) ?? []
    return tickers.map(newsAsset).some(ticker => (!asset || ticker === asset) && (!watchlist || watchlist.has(ticker)))
  })
}

export interface FundingMarket {
  platform?: LeadSource
  symbol: string
  rate: number
  markPrice: string | null
  intervalHours: number | null
  nextFundingTime: number
  time?: number
}

export interface ExchangeClock {
  state: 'synced' | 'verified' | 'shared' | 'coarse' | 'holdover' | 'local'
  at: number | null
  rttMs: number | null
  offsetMs: number
}

export type ExchangeClocks = Record<'binance' | 'hyperliquid', ExchangeClock>
export const getExchangeClocks = (signal: AbortSignal) =>
  monitorRequest<ExchangeClocks & { sampledAt: number }>('/api/monitor/exchange-clocks', {}, signal, 3000)

export interface FundingSnapshot {
  clocks?: ExchangeClocks
  updatedAt: number
  source: 'websocket' | 'rest'
  stale: boolean
  rows: FundingMarket[]
  feeds?: Partial<Record<LeadSource, {
    updatedAt: number
    source: 'websocket' | 'rest' | null
    stale: boolean
    count: number
  }>>
}

const fundingPlatforms = ['binance', 'okx', 'hyperliquid']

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
        || (row.platform !== undefined && !fundingPlatforms.includes(row.platform))
        || (!(row.platform === 'okx' && row.markPrice === null)
          && (typeof row.markPrice !== 'string' || !/^\d+(?:\.\d+)?$/.test(row.markPrice) || !(Number(row.markPrice) > 0)))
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

export const requestSimulationPnl = (signal: AbortSignal, query: string) =>
  monitorRequest<FundingPnlPage>('/api/monitor/funding-simulations?' + query, {}, signal)

export async function requestFundingSimulations(action: SimulationPlan | AutoSimulation | number | undefined, signal: AbortSignal, backtest = false) {
  const path = '/api/monitor/funding-simulations'
  const response = await monitorRequest<SimulationReport>(
    typeof action === 'number' ? path + '?id=' + action : path + (backtest ? '?backtest=1' : ''),
    typeof action === 'number' ? { method: 'DELETE' } : action ? {
      method: 'enabled' in action ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
    } : {}, signal)
  if (!Array.isArray(response?.rows)) throw new Error('策略记录暂时无法读取。')
  return response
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
  platform: LeadSource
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
        || (event.platform !== undefined && !fundingPlatforms.includes(event.platform))
        || !Object.hasOwn(anomalyLabels, event.kind))) { receive(null); return }
    for (const event of data.events) event.platform ??= 'binance'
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
export interface CloseMailStatus {
  state: CloseMailState
  hyperliquid?: { pending: number; retrying: boolean; authFailed: boolean; lastAcceptedAt: number | null }
}

export async function fetchCloseMailStatus(signal: AbortSignal): Promise<CloseMailStatus> {
  const data = await monitorRequest<CloseMailStatus>('/api/monitor/mail-status', {}, signal)
  if (data?.state === 'enabled' || data?.state === 'disabled' || data?.state === 'invalid') return data
  throw Error('无法读取邮件配置状态。')
}

export async function sendCloseMailTest(signal: AbortSignal) {
  const data = await monitorRequest<{ message: string }>('/api/monitor/test-mail', { method: 'POST' }, signal, 45_000)
  if (typeof data?.message !== 'string') throw Error('无法确认发送结果，请查看收件箱后再试。')
  return data.message
}

function validSavedPortfolios(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(leadSource)
}

export interface SavedMonitorWatchlist {
  portfolioIds: string[] | null
  portfolioNames: Record<string, string>
  portfolioMailModes: Record<string, LeadMailMode>
}

function validSavedNames(names: unknown): names is Record<string, string> {
  return !!names && typeof names === 'object' && !Array.isArray(names) &&
    Object.entries(names).every(([id, name]) => leadSource(id) && typeof name === 'string')
}

function validSavedMailModes(modes: unknown): modes is Record<string, LeadMailMode> {
  return !!modes && typeof modes === 'object' && !Array.isArray(modes) &&
    Object.entries(modes).every(([id, mode]) => leadSource(id) && isLeadMailMode(mode))
}

function watchlistHeaders(token?: string, content = false) {
  const headers = new Headers()
  if (content) headers.set('Content-Type', 'application/json')
  if (token) headers.set('Authorization', 'Bearer ' + token)
  return headers
}

export interface PositionActivityValuation {
  entryPrice: number | null
  priceAsset: string
  pnl: number | null
  pnlAsset: string
}

export function formatPositionActivityPrice(position: PositionActivityValuation | null) {
  if (!position) return '—'
  const { entryPrice, priceAsset } = position
  if (entryPrice == null) return '待更新'
  const value = entryPrice < 1 ? formatTradeAmount(entryPrice) : formatNumber(entryPrice)
  return priceAsset ? `${value} ${priceAsset}` : value
}

export interface OpeningEvent {
  id: string
  portfolioId: string
  source: LeadSource
  symbol: string
  underlying: string
  side: 'LONG' | 'SHORT'
  time: number
  quantity: number | null
  quantityUnit: string
  notional: number | null
  notionalAsset: string
  closed: boolean
  reversal?: boolean
  recovered?: 'signal' | 'position'
  holding: (PositionActivityValuation & { quantity: number; sampledAt: number }) | null
}

export interface OpeningActivity {
  startTime: number
  endTime: number
  portfolios: { id: string; source: LeadSource; incomplete: boolean; truncated?: boolean }[]
  events: OpeningEvent[]
}

export async function fetchOpeningActivity(token: string, signal: AbortSignal) {
  const data = await monitorRequest<OpeningActivity>('/api/monitor/opening-activity', { headers: watchlistHeaders(token) }, signal)
  if (!Array.isArray(data?.events) || !Array.isArray(data.portfolios) ||
    !Number.isSafeInteger(data.startTime) || !Number.isSafeInteger(data.endTime)) throw Error('建仓异动数据格式异常。')
  return data
}

export interface MonitorHoldings {
  portfolioId: string
  source: LeadSource
  checkedAt: number | null
  fresh: boolean
  positions: { id: string; symbol: string; underlying: string; side: 'LONG' | 'SHORT' | null
    quantity: number | null; unit: string; entry: number | null }[]
}

export async function fetchMonitorHoldings(token: string, signal: AbortSignal) {
  const data = await monitorRequest<{ portfolios: MonitorHoldings[] }>('/api/monitor/current-positions',
    { headers: watchlistHeaders(token) }, signal)
  if (!Array.isArray(data?.portfolios)) throw Error('监控持仓数据格式异常。')
  return data.portfolios
}

export interface PaperCopyFocus {
  portfolioId: string
  symbol: string
  eventId: string
  time: number
  action: 'open' | 'add'
}

export interface PaperCopyReport {
  settings: { notional: number; feeRate: number }
  window: { days: number; start: number; end: number }
  detailPortfolioId: string
  portfolios: {
    portfolioId: string
    name: string
    source: LeadSource
    active: boolean
    since: number | null
    openCount: number
    closedCount: number
    interruptedCount: number
    wins: number
    losses: number
    breakevens: number
    winRate: number | null
    payoffRatio: number | null
    net: number
    candidateCount: number
    filledCount: number
    pendingCount: number
    skippedCount: number
    skipReasons: { reason: string; count: number }[]
    gapCount: number
    coverage: { state: 'waiting' | 'ready' | 'incomplete' | 'stale'; since: number | null; lastGapAt: number | null }
  }[]
  positions: PaperCopyPositionRow[]
  events: PaperCopyEvent[]
  focusedEvents: PaperCopyEvent[]
}

export interface PaperCopyPosition {
  id: number
  portfolioId: string
  symbol: string
  direction: 'long' | 'short'
  openedAt: number
  firstPrice: number | null
  firstQuantity: number | null
  quantity: number
  entryPrice: number
  net: number
  state: 'open' | 'closed' | 'interrupted'
}

export interface PaperCopyPositionRow extends PaperCopyPosition {
  closedAt: number | null
  closePrice: number | null
  fillCount: number
  addCount: number
  reduceCount: number
}

export interface PaperCopyFill {
  id: number
  action: 'open' | 'add' | 'reduce' | 'close'
  time: number
  executedAt: number
  price: number
  quantity: number
  sourcePrice: number | null
  sourceQuantity: number
  entryPrice: number
  remaining: number
  fee: number
  net: number
  cumulativeNet: number
}

export interface PaperCopyDetail {
  position: PaperCopyPosition
  fills: PaperCopyFill[]
  peakCost: number
  gross: number
  fees: number
  exitPrice: number | null
}

export async function fetchPaperCopyDetail(token: string, signal: AbortSignal, { id, portfolioId }: PaperCopyPosition) {
  const params = new URLSearchParams({ portfolioId, positionId: String(id) })
  const data = await monitorRequest<PaperCopyDetail>(`/api/monitor/paper-copy?${params}`, { headers: watchlistHeaders(token) }, signal)
  if (data?.position?.id !== id || data.position.portfolioId !== portfolioId || !Array.isArray(data.fills)
    || !Number.isFinite(data.fees) || !Number.isFinite(data.gross)) throw Error('模拟仓位明细格式异常。')
  return data
}

export interface PaperCopyEvent {
  id: string | number
  portfolioId: string
  symbol: string
  direction: 'long' | 'short'
  action: 'open' | 'add' | 'reduce' | 'close' | 'increase' | 'decrease'
  time: number
  observedAt: number
  executedAt: number | null
  price: number | null
  sourcePrice: number | null
  quantity: number | null
  net: number | null
  status: 'filled' | 'skipped' | 'pending'
  reason: string | null
}

export async function fetchPaperCopy(token: string, signal: AbortSignal, days: number, portfolioId: string, eventId?: string) {
  const params = new URLSearchParams({ days: String(days) })
  if (portfolioId) params.set('portfolioId', portfolioId)
  if (eventId) params.set('eventId', eventId)
  const data = await monitorRequest<PaperCopyReport>(`/api/monitor/paper-copy?${params}`, { headers: watchlistHeaders(token) }, signal)
  if (!Array.isArray(data?.portfolios) || !Array.isArray(data.positions) || !Array.isArray(data.events)
    || !Array.isArray(data.focusedEvents) || typeof data.detailPortfolioId !== 'string'
    || !Number.isSafeInteger(data.window?.start) || !Number.isSafeInteger(data.window.end)
    || !Number.isFinite(data.settings?.notional) || !Number.isFinite(data.settings.feeRate)) throw Error('模拟跟单账本数据格式异常。')
  return data
}

export type PositionAdjustmentFilter = '' | 'added' | 'reduced'

export interface PositionAdjustmentMetric {
  quantity: number
  endedAt: number
  notional: number | null
  notionalUsdc: number | null
  fillCount: number
  orderCount: number
  fillsWithoutOrderId: number
}

export function formatAdjustmentCount(metric: Pick<PositionAdjustmentMetric, 'fillCount' | 'orderCount' | 'fillsWithoutOrderId'>) {
  const fills = metric.fillCount.toLocaleString('zh-CN') + ' 笔成交'
  if (!metric.orderCount) return fills + ' · 订单号缺失'
  return fills + ' · ' + (metric.fillsWithoutOrderId ? '已识别 ' : '') + metric.orderCount.toLocaleString('zh-CN') + ' 单'
}

export interface PositionAdjustment {
  id: string
  portfolioId: string
  source: 'hyperliquid'
  symbol: string
  underlying: string
  side: 'LONG' | 'SHORT'
  startedAt: number
  endedAt: number
  quantityUnit: string
  notionalAsset: string
  added: PositionAdjustmentMetric | null
  reduced: PositionAdjustmentMetric | null
  currentPosition?: (PositionActivityValuation & {
    state: 'open'
    side: 'LONG' | 'SHORT'
    quantity: number
    notional: number | null
    sampledAt: number
  }) | { state: 'flat'; sampledAt: number } | { state: 'unavailable'; sampledAt: number | null }
}

export function adjustmentPositionValuation(adjustment: PositionAdjustment) {
  const position = adjustment.currentPosition
  return position?.state === 'open' ? position : null
}

export interface PositionAdjustmentGap {
  symbol: string
  previousAt: number
  nextAt: number
}

export interface PositionAdjustmentActivity {
  startTime: number
  endTime: number
  portfolios: { id: string; source: 'hyperliquid'; incomplete: boolean; truncated?: boolean; gaps?: PositionAdjustmentGap[] }[]
  events: PositionAdjustment[]
}

export interface PositionAdjustmentFill {
  id: string
  time: number
  orderId: string | null
  action: 'add' | 'reduce' | 'close'
  quantity: number
  price: number
  notional: number
}

const additionActivityUrl = '/api/monitor/addition-activity'

export async function fetchPositionAdjustmentActivity(token: string, signal: AbortSignal) {
  const data = await monitorRequest<PositionAdjustmentActivity>(additionActivityUrl, { headers: watchlistHeaders(token) }, signal)
  if (!Array.isArray(data?.events) || !Array.isArray(data.portfolios) ||
    !Number.isSafeInteger(data.startTime) || !Number.isSafeInteger(data.endTime)) throw Error('加减仓异动数据格式异常。')
  return data
}

export async function fetchPositionAdjustmentFills(token: string, portfolioId: string, eventId: string, signal: AbortSignal,
  kind: PositionAdjustmentFilter = '', endTime?: number) {
  const params = new URLSearchParams({ portfolioId, eventId })
  if (endTime != null) params.set('endTime', String(endTime))
  const data = await monitorRequest<{ fills: PositionAdjustmentFill[] }>(additionActivityUrl + '?' + params,
    { headers: watchlistHeaders(token) }, signal)
  if (!Array.isArray(data?.fills)) throw Error('加减仓成交明细格式异常。')
  const fills = kind === 'added' ? data.fills.filter(fill => fill.action === 'add')
    : kind === 'reduced' ? data.fills.filter(fill => fill.action === 'reduce' || fill.action === 'close') : data.fills
  return fills.sort((a, b) => b.time - a.time)
}

export function saveMonitoredPortfolios(portfolioIds: string[], token: string | undefined, exchange: 'all',
  portfolioNames: Record<string, string>, portfolioMailModes: Record<string, LeadMailMode>):
  Promise<SavedMonitorWatchlist & { portfolioIds: string[] }>
export function saveMonitoredPortfolios(portfolioIds: string[], token?: string, exchange?: 'binance' | 'okx' | 'all',
  portfolioNames?: Record<string, string>): Promise<string[]>
export async function saveMonitoredPortfolios(portfolioIds: string[], token?: string, exchange?: 'binance' | 'okx' | 'all',
  portfolioNames?: Record<string, string>, portfolioMailModes?: Record<string, LeadMailMode>) {
  const data = await monitorRequest<SavedMonitorWatchlist>('/api/monitor/watchlist', {
    method: 'PUT', headers: watchlistHeaders(token, true),
    body: JSON.stringify({ portfolioIds, exchange, portfolioNames, portfolioMailModes }),
  })
  if (!exchange) return portfolioIds
  if (!validSavedPortfolios(data?.portfolioIds)) throw Error('服务未能确认更新后的监控组合列表。')
  if (portfolioNames && (!validSavedNames(data.portfolioNames) ||
    Object.entries(portfolioNames).some(([id, name]) => data.portfolioNames[id] !== name.trim()))) {
    throw Error('服务未能确认组合备注已保存。')
  }
  if (!portfolioMailModes) return data.portfolioIds
  if (!validSavedMailModes(data.portfolioMailModes) ||
    Object.entries(portfolioMailModes).some(([id, mode]) => data.portfolioMailModes[id] !== mode)) {
    throw Error('服务未能确认邮件推送模式已保存。')
  }
  return { ...data, portfolioIds: data.portfolioIds }
}

async function readMonitorWatchlist(path: string, init: RequestInit, signal: AbortSignal) {
  const data = await monitorRequest<SavedMonitorWatchlist>(path, init, signal)
  if ((data?.portfolioIds !== null && !validSavedPortfolios(data?.portfolioIds)) || !validSavedNames(data?.portfolioNames) ||
    !validSavedMailModes(data?.portfolioMailModes)) {
    throw Error('服务返回的监控组合列表无效。')
  }
  return data
}

export function fetchMonitoredPortfolios(token: string, signal: AbortSignal) {
  return readMonitorWatchlist('/api/monitor/watchlist?scope=all', { headers: watchlistHeaders(token) }, signal)
}

export function importMonitorNames(portfolioNames: Record<string, string>, token: string, signal: AbortSignal) {
  return readMonitorWatchlist('/api/monitor/watchlist', {
    method: 'PATCH', headers: watchlistHeaders(token, true), body: JSON.stringify({ portfolioNames }),
  }, signal)
}

export interface HyperliquidCandidate {
  id: string
  name: string
  equity: number
  volume: number
  pnl: number | null
  roi: number | null
}

export async function fetchHyperliquidLeaderboard(signal: AbortSignal) {
  const result = await monitorRequest<{ whales: HyperliquidCandidate[]; smart: HyperliquidCandidate[];
    asOf: number | null; fetchedAt: number; error: string }>('/api/monitor/hyperliquid/leaderboard', {}, signal, 40_000)
  if (!Array.isArray(result?.whales) || !Array.isArray(result?.smart) ||
    [...result.whales, ...result.smart].some(row => !hyperliquidAddress(row?.id))) {
    throw Error('Hyperliquid 榜单格式异常。')
  }
  return result
}

export interface HyperliquidFill {
  id: string
  symbol: string
  time: number
  side: 'A' | 'B'
  direction: string
  start: number
  price: number
  quantity: number
  notional: number
  pnl: number | null
  fee: number | null
  feeAsset: string
}

interface HyperliquidReductionTotals {
  closedVolume: number
  closingPnl: number | null
  missingPnl: boolean
}

export async function fetchHyperliquidFills(portfolioId: string, symbol: string, signal: AbortSignal, side?: 'LONG' | 'SHORT') {
  const query = new URLSearchParams({ portfolioId, symbol })
  if (side) query.set('positionSide', side)
  const result = await monitorRequest<{ rows: HyperliquidFill[]; sampledAt: number | null; cappedAt: number | null;
    streaming: boolean; error: string;
    positionReductions?: (HyperliquidReductionTotals & { linked: boolean; partial: boolean }) | null }>(
    '/api/monitor/hyperliquid/fills?' + query, {}, signal)
  if (!Array.isArray(result?.rows) || result.rows.some(row => typeof row?.id !== 'string')
    || (side && result.positionReductions === undefined)) throw Error('钱包成交格式异常。')
  return result
}

export { hyperliquidFillAction } from '../shared/lead-portfolios.js'

export interface ClosedPosition {
  source?: LeadSource
  positionId: string
  portfolioId: string
  symbol: string
  side: string
  asset: string
  opened: number | null
  closed: number | null
  observedAt?: number | null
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

export async function fetchClosedPositions(portfolioIds: string[], signal?: AbortSignal) {
  const data = await monitorRequest<{ rows: ClosedPosition[]; total: number }>('/api/monitor/positions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds, all: true }),
  }, signal)
  if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    data.rows.length !== data.total ||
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
