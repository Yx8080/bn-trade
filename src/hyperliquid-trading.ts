import { ref, shallowRef, watch, type Ref } from 'vue'

export type HyperliquidNetwork = 'mainnet' | 'testnet'
export type HyperliquidSide = 'buy' | 'sell'
export type HyperliquidOrderType = 'market' | 'limit'
export type HyperliquidMarginMode = 'cross' | 'isolated'

export interface HyperliquidTarget {
  network: HyperliquidNetwork
  address: string
  wallet?: string
}

export interface HyperliquidWallet {
  address: string
  name: string
  managed: boolean
  requiresPassword: boolean
  hasAgent: boolean
  unlocked: boolean
}

export interface HyperliquidWalletList {
  defaultNetwork: HyperliquidNetwork
  creationProtection: 'windows' | 'password'
  wallets: HyperliquidWallet[]
}

export interface HyperliquidAccountChoice {
  address: string
  name: string
}

export interface HyperliquidReferral {
  referredBy: { code: string; referrer: string } | null
  ownCode: string | null
}

export interface HyperliquidSettings {
  network: HyperliquidNetwork
  address: string | null
  canTrade: boolean
  message: string | null
}

export interface HyperliquidMarket {
  coin: string
  sizeDecimals: number
  maxLeverage: number
  isolatedOnly: boolean
  midPrice: string | null
  markPrice: string | null
  funding: string | null
}

export interface HyperliquidMarketList {
  network: HyperliquidNetwork
  markets: HyperliquidMarket[]
}

export interface HyperliquidLeverage {
  mode: HyperliquidMarginMode
  leverage: number
}

export interface HyperliquidPosition extends HyperliquidLeverage {
  coin: string
  side: 'long' | 'short'
  size: string
  entryPrice: string
  unrealizedPnl: string
  liquidationPrice: string | null
}

export interface HyperliquidOrder {
  coin: string
  orderId: string
  side: HyperliquidSide
  type: string
  price: string
  size: string
  originalSize: string
  reduceOnly: boolean
  time: number
}

export interface HyperliquidAccount {
  mode: 'default' | 'disabled' | 'standard' | 'dexAbstraction' | 'unifiedAccount' | 'portfolioMargin'
  equity: string | null
  marginUsed: string | null
  withdrawable: string | null
  usdcBalance: string | null
  usdcAvailable: string | null
  asOf: number
  positions: HyperliquidPosition[]
  orders: HyperliquidOrder[]
}

export interface HyperliquidFill {
  id: string
  coin: string
  side: HyperliquidSide
  size: string
  price: string
  closedPnl: string
  fee: string
  feeAsset: string
  time: number
}

export interface HyperliquidCopyConfig {
  portfolioIds: string[]
  symbols: string[]
  leverage: number | null
  amount: number
  stopLoss: number
  maxPositions: number
  maxSlippagePercent: number
  maxDelaySeconds: number
}

export function hyperliquidSymbols(value: string) {
  return [...new Set(value.toUpperCase().split(/[\s,，、]+/).filter(Boolean))]
}

export interface HyperliquidCopyState {
  enabled: boolean
  ready: boolean
  config: HyperliquidCopyConfig | null
  positions: { symbol: string; direction: 'LONG' | 'SHORT'; portfolioId: string; quantity: number; entryPrice: number; exit?: string }[]
  pending: { symbol: string; clientOrderId: string } | null
  events: { time: number; message: string }[]
  error: string
  lastCheck: number | null
  unrealized?: number | null
  rows: { clientOrderId: string; symbol: string; direction: 'LONG' | 'SHORT'; kind: 'open' | 'close';
    portfolioId: string; time: number; quantity: number; price: number }[]
}

export interface HyperliquidIntent extends HyperliquidTarget {
  coin: string
  type: HyperliquidOrderType
  side: HyperliquidSide
  size: string
  price: string
  reduceOnly: boolean
}

export interface HyperliquidPreview extends HyperliquidIntent {
  clientOrderId: string
  expiresAt: number
  referencePrice: string
  notional: string
  currentPosition: string
  projectedPosition: string
}

export type HyperliquidReceipt =
  | { state: 'pending'; clientOrderId: string }
  | { state: 'open'; clientOrderId: string; orderId: string }
  | { state: 'filled'; clientOrderId: string; orderId: string; filledSize: string; averagePrice: string }

export type HyperliquidOrderStatus =
  | { state: 'pending'; clientOrderId: string }
  | (HyperliquidOrder & { state: string; clientOrderId: string })

export class HyperliquidRequestError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

export function hyperliquidAccountPath(path: string, account: HyperliquidTarget | null, extra?: Record<string, string>) {
  return account ? path + '?' + new URLSearchParams({ network: account.network, address: account.address,
    ...(account.wallet && { wallet: account.wallet }), ...extra }) : null
}

export async function requestHyperliquid<T>(path: string, options: { data?: object; signal?: AbortSignal } = {}): Promise<T> {
  const { data, signal } = options
  const response = await fetch('/api/hyperliquid/trading/' + path, {
    method: data ? 'POST' : 'GET', signal, cache: 'no-store',
    ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || result === null) throw new HyperliquidRequestError(result?.message ?? 'Hyperliquid 交易接口暂时不可用。', result?.code)
  return result as T
}

export function hyperliquidMessage(error: unknown) {
  return error instanceof HyperliquidRequestError ? error.message : '无法连接 Hyperliquid 交易服务，请刷新后重试。'
}

export function useHyperliquidRead<T>(path: () => string | null, revision: Ref<number>) {
  const value = shallowRef<T>()
  const error = ref('')
  const loading = ref(false)
  watch([path, revision], async ([url], [previous], onCleanup) => {
    if (url !== previous) {
      value.value = undefined
      error.value = ''
    }
    loading.value = Boolean(url)
    if (!url) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    try {
      const result = await requestHyperliquid<T>(url, { signal: controller.signal })
      if (!controller.signal.aborted) {
        value.value = result
        error.value = ''
      }
    } catch (cause) {
      if (!controller.signal.aborted) error.value = hyperliquidMessage(cause)
    } finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }, { immediate: true })
  return { value, error, loading }
}
