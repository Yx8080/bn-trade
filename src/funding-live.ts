import { computed, onUnmounted, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { fundingLiveRequest } from './futures'
import type { SimulationSettings } from './funding-arbitrage'
import type { ExpectedProfit } from '../shared/funding-expectation.js'
import type { FundingPnl } from './funding-pnl'
import type { ExchangeClock } from './trades'

export type OrderChannel = 'ws' | 'rest'
export interface OrderTrace {
  startedAt: number
  inspectedAt?: number
  leverageAt?: number
  recheckAt?: number
  preparedAt?: number
  triggeredAt?: number
  warm?: {
    startedAt: number
    connectAt?: number
    openedAt?: number
    sentAt?: number
    readyAt?: number
    failedAt?: number
  }
  restWarm?: { startedAt: number; readyAt?: number; failedAt?: number }
  fallback?: 'connecting' | 'disconnected' | 'buffered' | 'checking' | 'unverified' | 'expired' | 'unavailable'
  signAt?: number
  signedAt?: number
  journaledAt?: number
  dispatchedAt?: number
  writtenAt?: number
  headersAt?: number
  createdAt?: number
  exchangeAt?: number
  responseAt?: number
  failedAt?: number
  lookupAt?: number
  lookupDoneAt?: number
  lookups?: number
  verifyAt?: number
}
export type ContinuousSelection = 'fixed' | 'auto'
export type FundingRanking = 'profit' | 'rate'
export type LiveAction =
  | ({ action: 'preview'; orderChannel: OrderChannel; rankBy?: FundingRanking } & Omit<SimulationSettings, 'leverage'> & (
    | { mode: 'manual'; symbol: string; scheduledAt: number; side: 'LONG' | 'SHORT'; leverage: number }
    | { mode: 'auto'; rounds: number; maxLossUsdt?: number; leverage: number }
    | ({ mode: 'continuous'; maxLossUsdt: number; edit?: { id: string; version: number } } & (
      | { selection: 'fixed'; symbol: string; scheduledAt: number; leverage: number }
      | { selection: 'auto'; leverageMode: 'max'; leverage: null }
      | { selection: 'auto'; leverageMode: 'fixed'; leverage: number }
    ))
  ))
  | { action: 'confirm'; challenge: string; confirmLive: true; confirmContinuous?: boolean }
  | { action: 'cancel'; id: string }
  | { action: 'stopAuto' }
  | { action: 'stopContinuous'; seriesId: string }
  | { action: 'income'; id: string }
  | { action: 'resolve'; id: string; confirmFlat: true }
export type LiveCommand = LiveAction & { environment: 'live' }

interface LivePlan extends Omit<SimulationSettings, 'leverage'> {
  automatic: boolean
  rankBy?: FundingRanking
  leverageMode?: 'max' | 'fixed'
  leverage: number | null
  orderChannel?: OrderChannel
  continuous?: boolean
  selection?: ContinuousSelection
  maxLossUsdt?: number
  rounds: number | null
  scheduledAt: number
  lastAt: number | null
  openAt: number
  closeAt: number
  symbol?: string
  side?: 'LONG' | 'SHORT'
  estimatedQuantity?: string
  margin: number | null
  notional: number | null
  rate?: number
}
export interface LivePreview extends LivePlan {
  challenge: string
  uid: string
  expiresAt: number
  editing?: boolean
  previousSymbol?: string
  previousSelection?: ContinuousSelection
}
interface Receipt { orderId: string; executedQty: string; avgPrice: string; status: string; exchangeAt?: number }
export interface OccupiedContract { symbol: string; reason: '仓位' | '挂单' | '条件单' }
export const liveLabels = { waiting: '等待执行', preparing: '开仓检查中', opening: '开仓待确认', open: '已开仓', failed: '开仓失败',
  closing: '平仓待确认', retrying: '正在重试平仓', verifying: '核对空仓中', closed: '已平仓',
  review: '请立即核对', resolved: '已人工核对', skipped: '已跳过', cancelled: '已取消' }
export interface LiveRow extends LivePlan {
  expectation?: ExpectedProfit & { symbol: string; rate: number; leverage: number; notional: number; quantity: string }
  candidateCount?: number
  pnl?: FundingPnl
  state: keyof typeof liveLabels
  id: string
  version: number
  seriesId?: string
  task?: boolean
  awaitingNext?: boolean
  roundNumber?: number
  roundCount?: number
  skippedSymbols?: OccupiedContract[]
  limit?: { netUsdt: number | null; settledRounds: number | null; pending?: string; reached: boolean }
  stoppedByLoss?: boolean
  openId?: string
  closeId?: string
  entrySentAt?: number
  exitSentAt?: number
  entryChannel?: OrderChannel
  exitChannel?: OrderChannel
  entryTiming?: OrderTrace
  exitTiming?: OrderTrace
  timingCheckAt?: number
  exitForOrderId?: string
  entryAckAt?: number
  exitAckAt?: number
  flatAt?: number
  remainingQty?: string
  attempts?: number
  retries?: number
  closeIssues?: { at: number; reason: string; channel?: OrderChannel; clientOrderId?: string; orderId?: string; executedQty?: string; timing?: OrderTrace }[]
  entryRate?: number
  entry?: Receipt
  exit?: Receipt
  income?: { checkedAt: number; entries: { time: number; asset: string; income: string }[] }
  reason?: string
}
export interface OrderConnection {
  state: 'idle' | 'warming' | 'ready' | 'unavailable' | 'limited'
  checkedAt?: number
  rttMs?: number
}
export interface LiveReport {
  uid: string
  rows: LiveRow[]
  storageError: boolean
  clock?: ExchangeClock
  orderConnections?: { entry?: OrderConnection; exit?: OrderConnection }
}

export function useFundingLive(token: Ref<string>) {
  const report = shallowRef<LiveReport>()
  const preview = shallowRef<LivePreview>()
  const error = ref('')
  const unavailable = ref('')
  const saving = ref(false)
  let timer: number
  let request: AbortController | undefined
  const rows = computed(() => report.value?.rows ?? [])
  const exchangeNow = () => Date.now() + (report.value?.clock?.offsetMs ?? 0)
  const urgent = computed(() => rows.value.filter(r => r.state === 'review' || r.state === 'retrying'
    || (['opening', 'open', 'closing', 'verifying'].includes(r.state)
      && (r.reason || unavailable.value || exchangeNow() > r.closeAt + 1000))))
  const active = computed(() => rows.value.filter(r => ['waiting','preparing','opening','open','closing','retrying','verifying'].includes(r.state)))
  const continuous = computed(() => rows.value.find(r => r.state === 'waiting' && r.continuous && r.seriesId))
  const continuousLabel = computed(() => continuous.value?.selection === 'auto' ? '自动切换' : continuous.value?.symbol)
  const activeCount = computed(() => new Set(active.value.map(r => r.continuous ? r.seriesId : r.id)).size)
  const pendingAuto = computed(() => rows.value.filter(r => r.state === 'waiting' && r.automatic && !r.continuous).length)
  function reset() {
    window.clearTimeout(timer)
    request?.abort()
    report.value = preview.value = undefined
    error.value = unavailable.value = ''
    saving.value = false
  }
  async function update(action?: LiveAction) {
    if (!token.value || saving.value) return false
    window.clearTimeout(timer)
    request?.abort()
    const current = new AbortController()
    request = current
    if (action) {
      saving.value = true
      error.value = ''
      preview.value = undefined
    }
    try {
      const result = await fundingLiveRequest(token.value, current.signal, action && { ...action, environment: 'live' })
      if (current.signal.aborted) return false
      if ('challenge' in result) {
        if (action?.action === 'preview' && action.rankBy && result.rankBy !== action.rankBy) {
          throw new Error('选币规则与实盘预览不符，未提交确认。请刷新后重新预览。')
        }
        if (action?.action === 'preview' && action.mode === 'continuous') {
          const matches = action.selection === 'auto'
            ? result.automatic && result.selection === 'auto' && !result.symbol
              && result.leverageMode === action.leverageMode && result.leverage === action.leverage
            : !result.automatic && (result.selection ?? 'fixed') === 'fixed'
              && result.symbol === action.symbol && result.scheduledAt === action.scheduledAt
          if (!result.continuous || !matches || !!result.editing !== !!action.edit) {
            throw new Error('实盘服务返回的持续任务与所选方式或合约不一致，请刷新后重新预览。')
          }
        }
        preview.value = result
      } else {
        report.value = result
        unavailable.value = result.storageError ? '实盘执行异常，请立即核对币安订单和仓位。' : ''
      }
      return true
    } catch (cause) {
      if (current.signal.aborted) return false
      const detail = cause instanceof Error ? cause.message : '读取实盘计划失败。'
      if (action) error.value = detail
      else unavailable.value = detail
      return false
    } finally {
      if (!current.signal.aborted) {
        saving.value = false
        const near = active.value.some(r => r.state !== 'waiting' || (!r.awaitingNext && r.openAt - exchangeNow() < 15000))
        timer = window.setTimeout(() => update(), near ? 500 : active.value.length || action ? 3000 : 15000)
      }
    }
  }
  watch(token, () => { reset(); void update() }, { immediate: true })
  onUnmounted(reset)
  return reactive({ report, preview, error, unavailable, saving, rows, urgent, active, activeCount, continuous, continuousLabel, pendingAuto, update })
}

export type FundingLiveController = ReturnType<typeof useFundingLive>
