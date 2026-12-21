<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { ArrowRight, Pointer, Refresh, Timer } from '@element-plus/icons-vue'
import LeverageControl from './LeverageControl.vue'
import FundingLiveRecords from './FundingLiveRecords.vue'
import FundingExitReference from './FundingExitReference.vue'
import FundingSettlements from './FundingSettlements.vue'
import { ms, timingGroup } from '../funding-timing'
import FundingStrategyReview from './FundingStrategyReview.vue'
import { useFundingLatency } from '../useFundingLatency'
import FundingSimulationSettings from './FundingSimulationSettings.vue'
import FundingPnlDetails from './FundingPnlDetails.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'
import type { ContinuousSelection, FundingLiveController, FundingRanking, OrderChannel } from '../funding-live'
import { useFundingProfit } from '../useFundingProfit'
import { profitSettingsError, rankFundingProfits } from '../funding-arbitrage'
import { getFundingOccupancy, tradingEnvironment, type FuturesSession } from '../futures'
import { useFuturesLeverage } from '../useFuturesLeverage'
import { automaticSettingsError, meetsFundingMinimum, simulationMaxLeverage, simulationSizing } from '../../shared/funding-simulation.js'
import { backtestSummary, defaultSimulation, estimateSimulation, fundingLeverageLimit, settingsError, simulationHistory, simulationMarkets, type AutoSimulation,
  type SimulationReport, type SimulationSettings } from '../funding-arbitrage'
import { formatAmount, formatFundingRate, formatNumber, formatPnlAmount, formatTradeTime, requestFundingSimulations, subscribeFundingSnapshots,
  type FundingMarket, type FundingSnapshot } from '../trades'
import { formatFundingCountdown } from '../position-funding'

const labels = { waiting: '待开仓', open: '持仓中', closed: '已平仓', incomplete: '平仓缺失', skipped: '已跳过', cancelled: '已取消' }
const props = defineProps<{ live: FundingLiveController; session: FuturesSession | null; token: string }>()
const { data: latency, error: latencyError } = useFundingLatency(() => props.token, 15000)
const timing = computed(() => !latencyError.value && !latency.value?.storageError ? latency.value?.timing : undefined)
const reviewRevision = computed(() => props.live.rows.filter(r => r.state === 'closed' && r.income && r.pnl?.totals)
  .map(r => r.id + '/' + r.pnl?.totals?.[0]?.net).join(','))
const nextPlan = computed(() => props.live.active.filter(r => r.state === 'waiting' && !r.awaitingNext)
  .sort((a, b) => a.scheduledAt - b.scheduledAt)[0])
defineEmits<{ positions: [] }>()
const tab = ref<'live' | 'executions' | 'timing' | 'history'>(props.live.active.length || props.live.urgent.length ? 'executions' : 'live')
const mode = ref<'manual' | 'auto' | 'continuous'>('manual')
const continuous = computed(() => mode.value === 'continuous')
const selection = ref<ContinuousSelection>('fixed')
const rotating = computed(() => continuous.value && selection.value === 'auto')
const leverageMode = ref<'max' | 'fixed'>('max')
const dynamicLeverage = computed(() => rotating.value && leverageMode.value === 'max')
const editing = ref<{ id: string; version: number }>()
const showForm = computed(() => tab.value === 'live' && (!props.live.continuous || !!editing.value))
const orderChannel = ref<OrderChannel>('ws')
const rounds = ref(1)
const maxLossUsdt = ref<number | ''>('')
const automatic = computed(() => tab.value === 'live' && (mode.value === 'auto' || rotating.value))
const ranking = ref<FundingRanking>('profit')
const byProfit = computed(() => automatic.value && ranking.value === 'profit')
const inputs = ref<SimulationSettings>({ ...defaultSimulation, amount: 0 })
function changeSizing(mode: SimulationSettings['sizingMode']) {
  if (mode === inputs.value.sizingMode) return
  const amount = size.value ? Number(size.value[mode].toFixed(8)) : inputs.value.amount
  inputs.value = { ...inputs.value, sizingMode: mode, amount }
}

const data = shallowRef<FundingSnapshot>()
const report = shallowRef<SimulationReport>()
const selected = ref<{ symbol: string; scheduledAt: number; picked: boolean }>()
const search = ref('')
const listMinimum = ref<number | ''>(defaultSimulation.minimumPercent)
const sorting = ref<'rate' | 'time'>('rate')
const offline = ref(false)
const saving = ref(false)
const error = ref('')
const requestError = ref('')
const wall = ref(Date.now())
const exchangeClock = computed(() => data.value?.clocks?.binance ?? props.live.report?.clock)
const now = computed(() => wall.value + (exchangeClock.value?.offsetMs ?? report.value?.clock?.offsetMs ?? 0))
const clockReady = computed(() => exchangeClock.value ? exchangeClock.value.state === 'synced' : !!report.value?.clock)
const autoPeriod = computed(() => Math.ceil((now.value + (Number(inputs.value.openBeforeMs) || 0) + 15000) / 3600000) * 3600000)
const markets = computed(() => offline.value ? [] : simulationMarkets(data.value, now.value, continuous.value))
const eligibleTime = computed(() => markets.value.filter(r => r.nextFundingTime === autoPeriod.value))
const validMinimum = computed(() => Number.isFinite(inputs.value.minimumPercent) && inputs.value.minimumPercent >= 0 && inputs.value.minimumPercent <= 100)
const candidates = computed(() => {
  if (automatic.value) return validMinimum.value ? eligibleTime.value.filter(r => meetsFundingMinimum(r.rate, inputs.value.minimumPercent)) : []
  const term = search.value.trim().toUpperCase()
  const rows = markets.value.filter(row => row.symbol.includes(term)
    && (!listMinimum.value || meetsFundingMinimum(row.rate, Number(listMinimum.value))))
  return sorting.value === 'time' ? rows.sort((a, b) => a.nextFundingTime - b.nextFundingTime) : rows
})
// The editor snapshot is advisory. The server reads the account again for
// each round, independently of this preview and of whether the page is open.
const rotationToken = computed(() => showForm.value && rotating.value && !byProfit.value && props.session ? props.token : '')
const refreshOccupancy = ref(0)
const occupancy = shallowRef<{ at: number; held: Set<string> }>()
const occupancyError = ref(false)
watch([rotationToken, refreshOccupancy], async ([token], _, cleanup) => {
  occupancy.value = undefined
  occupancyError.value = false
  if (!token) return
  const request = new AbortController()
  cleanup(() => request.abort())
  try {
    const result = await getFundingOccupancy(token, request.signal)
    if (!request.signal.aborted) occupancy.value = {
      at: result.checkedAt, held: new Set(result.symbols.filter(r => r.reason === '仓位').map(r => r.symbol)),
    }
  } catch {
    if (!request.signal.aborted) occupancyError.value = true
  }
}, { immediate: true })
const { snapshot: profitSnapshot, loading: profitLoading, refresh: refreshProfit, error: profitError, expired: profitExpired } =
  useFundingProfit(() => showForm.value && byProfit.value && props.session ? props.token : '', () => now.value)
const profitSettings = computed(() => ({ ...inputs.value, leverage: dynamicLeverage.value ? null : inputs.value.leverage,
  leverageMode: dynamicLeverage.value ? 'max' as const : 'fixed' as const }))
const ranked = computed(() => {
  const snapshot = profitSnapshot.value
  if (!byProfit.value || !snapshot || profitExpired.value || profitSettingsError(profitSettings.value)) return []
  return rankFundingProfits(candidates.value, profitSettings.value, snapshot.limits, snapshot.held, 'net', snapshot.profiles)
})
const displayed = computed(() => ranked.value.length ? ranked.value : candidates.value.map(row => ({ row, estimate: undefined })))
const filtered = computed(() => displayed.value.map(x => x.row))
const best = computed(() => {
  const first = ranked.value[0]
  return first && !('reason' in first.estimate) && first.estimate.net > 0 ? first.estimate : undefined
})
const chosen = computed(() => {
  if (byProfit.value) return best.value ? ranked.value[0].row : undefined
  if (automatic.value) {
    if (!rotating.value) return filtered.value[0]
    const snapshot = occupancy.value
    return snapshot && filtered.value.find(r => !snapshot.held.has(r.symbol))
  }
  return markets.value.find(r => r.symbol === selected.value?.symbol
    && (continuous.value ? selected.value.picked : r.nextFundingTime === selected.value.scheduledAt))
})
const ticketTitle = computed(() => {
  const symbol = chosen.value?.symbol
  if (rotating.value) return symbol ? '当前可选 · ' + symbol : '等待可选合约'
  if (automatic.value) return symbol ? '当前第一 · ' + symbol : '等待达标合约'
  if (continuous.value) return symbol ? '固定合约 · ' + symbol : '请选择固定合约'
  return symbol ?? '请选择达标合约'
})
const belowMinimum = computed(() => chosen.value && validMinimum.value && !meetsFundingMinimum(chosen.value.rate, inputs.value.minimumPercent))
const manualLive = computed(() => tab.value === 'live' && mode.value === 'manual')
const leverageSymbol = computed(() => showForm.value && !byProfit.value ? chosen.value?.symbol ?? '' : '')
const { info, publicMaxLeverage, loading: leverageLoading, error: leverageError, refresh: refreshLeverage } =
  useFuturesLeverage(() => leverageSymbol.value, () => tab.value === 'live' ? props.session : null,
    () => tab.value === 'live' ? props.token : '', () => tradingEnvironment)
const accountLeverage = computed(() => info.value?.leverage)
const symbolMax = computed(() => info.value?.symbolMaxLeverage ?? publicMaxLeverage.value)
const orderMax = computed(() => {
  // 固定倍数是对所有候选的要求，不能用当前第一名的选择值限制输入。
  if (byProfit.value) return dynamicLeverage.value ? best.value?.leverage ?? null : simulationMaxLeverage
  if (info.value?.symbol === leverageSymbol.value) return fundingLeverageLimit(info.value, inputs.value, dynamicLeverage.value)
  return dynamicLeverage.value ? null : symbolMax.value
})
// A manual choice belongs to one contract. Reading a candidate's account
// setting must never change an automatic plan.
const override = ref<number | null>()
watch(() => selected.value?.symbol, () => { override.value = undefined })
const leverage = computed<number | null>({
  get() {
    if (dynamicLeverage.value) return orderMax.value || null
    if (!manualLive.value) return inputs.value.leverage || null
    return override.value === undefined ? accountLeverage.value ?? null : override.value
  },
  set(value) {
    if (manualLive.value) override.value = value
    else inputs.value.leverage = value ?? 0
  },
})
const configured = computed(() => ({ ...inputs.value, leverage: leverage.value ?? 0 }))
const aboveLimit = computed(() => orderMax.value != null && (leverage.value ?? 0) > orderMax.value)
const validation = computed(() => {
  if (dynamicLeverage.value) return automaticSettingsError(inputs.value)
  if (!automatic.value && !props.session) return '请先连接币安合约账户。'
  if (!automatic.value && !leverageSymbol.value) return continuous.value ? '请点选一个固定合约，后续各轮只执行此合约。' : '请从合约列表选择实盘标的。'
  if (!automatic.value && leverageLoading.value) return '正在读取币安杠杆档位。'
  if (!automatic.value && orderMax.value === 0) return '仓位超过合约档位上限，请减小金额。'
  if (!Number.isInteger(leverage.value) || (leverage.value ?? 0) < 1) return '请输入有效的整数杠杆倍数。'
  if (!automatic.value && aboveLimit.value) return leverageSymbol.value + ' 当前金额最高可用 ' + orderMax.value + ' 倍杠杆，请调整。'
  return settingsError(configured.value)
})
const size = computed(() => validation.value || (dynamicLeverage.value && settingsError(configured.value))
  ? undefined : simulationSizing(configured.value))
const estimate = computed(() => chosen.value && size.value ? estimateSimulation(chosen.value, configured.value) : undefined)
const timeline = computed(() => {
  const at = automatic.value ? autoPeriod.value : chosen.value?.nextFundingTime
  const { openBeforeMs, closeAfterMs } = inputs.value
  if (!at || !Number.isInteger(openBeforeMs) || openBeforeMs < 1 || openBeforeMs >= 3600000
    || !Number.isInteger(closeAfterMs) || closeAfterMs < 0 || closeAfterMs >= 3600000) return
  return { at, open: at - openBeforeMs, close: at + closeAfterMs }
})
const days = ref(30)
const settingsOpen = ref(false)
const history = computed(() => simulationHistory(report.value, days.value, now.value))
const summary = computed(() => backtestSummary(history.value))
const runs = computed(() => history.value.filter(row => row.state !== 'skipped'))
const pnlId = ref<number>()
const detailId = ref<number>()
const pnlRow = computed(() => runs.value.find(row => row.id === pnlId.value))
function select(row: FundingMarket, picked = true) {
  if (automatic.value) return
  if (row.symbol === selected.value?.symbol && !leverageLoading.value) refreshLeverage()
  selected.value = { symbol: row.symbol, scheduledAt: row.nextFundingTime, picked }
  error.value = ''
}
watch(filtered, rows => {
  if (!manualLive.value) return
  if (!selected.value || !selected.value.symbol.includes(search.value.trim().toUpperCase())) {
    if (rows[0]) select(rows[0], false)
    else selected.value = undefined
  }
})
const blocked = computed(() => {
  if (validation.value) return validation.value
  if (!props.session) return '请先连接币安合约账户。'
  if (!props.live.report || props.live.unavailable) return '正在等待实盘服务。'
  if (!clockReady.value) return '等待币安校时，暂不能设置实盘计划。'
  if (props.live.urgent.length || props.live.report?.storageError) return '请先核对实盘记录和持仓。'
  if (editing.value && (editing.value.id !== props.live.continuous?.id || editing.value.version !== props.live.continuous.version)) {
    return '任务已更新或停止，请返回实盘记录重新核对。'
  }
  if (props.live.continuous && !editing.value) return '已有持续任务，可直接编辑。'
  if (automatic.value || continuous.value) {
    if (continuous.value && !editing.value && props.live.active.some(r => r.state === 'waiting')) return '请先完成或取消等待中的实盘计划，再启用持续执行。'
    if ((continuous.value || maxLossUsdt.value !== '') && (!Number.isFinite(maxLossUsdt.value) || Number(maxLossUsdt.value) < 0.00000001)) {
      return '请填写累计净亏损上限，最小 0.00000001 USDT。'
    }
    if (!continuous.value && (!Number.isInteger(rounds.value) || rounds.value < 1 || rounds.value > 24)) return '执行轮数须为 1 至 24 的整数。'
    if ((continuous.value || rounds.value > 1) && inputs.value.openBeforeMs + inputs.value.closeAfterMs + 10000 >= 3600000) return '开平仓时段与下一轮开仓检查重叠，请缩短持仓时间。'
    if (automatic.value) return ''
  }
  if (estimate.value && estimate.value.openAt <= now.value + 10000) return '需要提前 10 秒准备实盘开仓，请重新选择。'
  if (!markets.value.length) return '正在等待币安更新行情。'
  if (!estimate.value || !chosen.value) return selected.value ? '该轮结算已结束或行情中断，请重新选择。' : '请从合约列表选择实盘标的。'
  if (estimate.value.openAt <= now.value) return '本轮开仓时间已过，请调整提前量或重新选择合约。'
  if (!continuous.value && belowMinimum.value) return '所选合约低于本计划的最低绝对费率。'
  return ''
})
const sign = (value: number) => value > 0 ? 'gain' : value < 0 ? 'loss' : ''
const moment = (at: number) => formatTradeTime(at).slice(11) + '.' + String(at % 1000).padStart(3, '0')
const dayTime = (at: number) => formatTradeTime(at).slice(5, 16)
const direction = (side: string) => side === 'LONG' ? '开多' : '开空'
const usdt = (v: number) => formatAmount(v, true) + ' U'
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', signDisplay: 'exceptZero', minimumFractionDigits: 2, maximumFractionDigits: 3 })
const cost = computed(() => (inputs.value.feePercent + inputs.value.slippagePercent) * 2 / 100)
const showEstimate = (row: FundingMarket) => size.value && (!dynamicLeverage.value || chosen.value === row)
  && (!rotating.value || (occupancy.value && !occupancy.value.held.has(row.symbol)))
let unsubscribe: (() => void) | undefined
let timer: number
let poll: number
let controller: AbortController | undefined
let stopped = false
async function update(action?: AutoSimulation | number) {
  window.clearTimeout(poll)
  controller?.abort()
  const current = new AbortController()
  controller = current
  if (action !== undefined) { saving.value = true; error.value = '' }
  try {
    const result = await requestFundingSimulations(action, current.signal, tab.value === 'history')
    if (current.signal.aborted) return
    report.value = result
    requestError.value = ''
    if (action && typeof action !== 'number') settingsOpen.value = false
  } catch (cause) {
    if (current.signal.aborted) return
    const message = cause instanceof Error ? cause.message : '暂时无法访问策略记录服务。'
    if (action !== undefined) error.value = message
    else requestError.value = message
  } finally {
    if (!stopped && controller === current) {
      saving.value = false
      const near = resultNear() || (tab.value === 'history' && !requestError.value && report.value?.nextSignal?.loadingLeverage)
      poll = window.setTimeout(() => update(), near ? 400 : 5000)
    }
  }
}
function resultNear() {
  return report.value?.rows.some(row => (row.state === 'waiting' || row.state === 'open')
        && Math.abs(now.value - (row.state === 'open' ? row.closeAt : row.openAt)) < 10_000)
}
function create() {
  if (tab.value !== 'live' || saving.value || blocked.value || props.live.saving) return
  if (continuous.value) {
    const plan = { action: 'preview', orderChannel: orderChannel.value, ...configured.value,
      mode: 'continuous', maxLossUsdt: Number(maxLossUsdt.value), edit: editing.value } as const
    if (dynamicLeverage.value) void props.live.update({ ...plan, selection: 'auto', rankBy: ranking.value, leverageMode: 'max', leverage: null })
    else if (automatic.value) void props.live.update({ ...plan, selection: 'auto', rankBy: ranking.value, leverageMode: 'fixed' })
    else if (chosen.value) void props.live.update({ ...plan, selection: 'fixed',
      symbol: chosen.value.symbol, scheduledAt: chosen.value.nextFundingTime })
  } else if (automatic.value) {
    void props.live.update({ action: 'preview', orderChannel: orderChannel.value, ...inputs.value,
      mode: 'auto', rankBy: ranking.value, rounds: rounds.value, maxLossUsdt: maxLossUsdt.value === '' ? undefined : maxLossUsdt.value })
  } else if (estimate.value) {
    void props.live.update({ action: 'preview', mode: 'manual', orderChannel: orderChannel.value, ...estimate.value.plan })
  }
}
function editContinuous() {
  const task = props.live.continuous
  if (!task || props.live.saving) return
  const { sizingMode, amount, leverage, openBeforeMs, closeAfterMs, minimumPercent, feePercent, slippagePercent } = task
  editing.value = { id: task.id, version: task.version }
  mode.value = 'continuous'
  selection.value = task.selection ?? 'fixed'
  ranking.value = task.automatic ? task.rankBy ?? 'rate' : 'profit'
  leverageMode.value = task.selection === 'auto' ? task.leverageMode ?? 'fixed' : 'max'
  tab.value = 'live'
  inputs.value = { sizingMode, amount, leverage: leverage ?? 0, openBeforeMs, closeAfterMs, minimumPercent, feePercent, slippagePercent }
  orderChannel.value = task.orderChannel ?? 'rest'
  maxLossUsdt.value = task.maxLossUsdt ?? ''
  listMinimum.value = ''
  search.value = ''
  selected.value = task.symbol ? { symbol: task.symbol, scheduledAt: task.scheduledAt, picked: true } : undefined
}
function closeForm() {
  tab.value = 'executions'
  editing.value = undefined
  inputs.value = { ...defaultSimulation, amount: 0 }
  mode.value = 'manual'
  selection.value = 'fixed'
  ranking.value = 'profit'
  leverageMode.value = 'max'
  rounds.value = 1
  maxLossUsdt.value = ''
  orderChannel.value = 'ws'
  override.value = undefined
  selected.value = undefined
}
async function stopContinuous() {
  const seriesId = props.live.continuous?.seriesId
  if (seriesId && await props.live.update({ action: 'stopContinuous', seriesId })) closeForm()
}
const preview = computed(() => props.live.preview)
const acknowledged = ref(false)
async function confirmLive() {
  const check = props.live.preview
  if (!check || !acknowledged.value || props.live.saving) return
  const confirmed = await props.live.update({ action: 'confirm', challenge: check.challenge, confirmLive: true,
    confirmContinuous: check.continuous === true })
  if (confirmed) closeForm()
}
watch(preview, () => { acknowledged.value = false })
watch(tab, value => {
  settingsOpen.value = false
  pnlId.value = undefined
  detailId.value = undefined
  error.value = ''
  if (value === 'history' && !saving.value) void update()
  if (value === 'executions') void props.live.update()
})
onMounted(() => {
  void update()
  unsubscribe = subscribeFundingSnapshots((snapshot, failed) => {
    offline.value = failed
    data.value = snapshot ?? undefined
    wall.value = Date.now()
  })
  timer = window.setInterval(() => { wall.value = Date.now() }, 1000)
})
onUnmounted(() => {
  props.live.preview = undefined
  stopped = true
  controller?.abort()
  unsubscribe?.()
  window.clearInterval(timer)
  window.clearTimeout(poll)
})
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>资金费套利</h1>
      <p>币安 USDT 永续 · {{ tab === 'timing' ? '开平仓历史对比' : tab === 'history' ? '仅估算，不下单。资金费不保证到账。' : '实盘按确认的时间自动市价开平仓' }}</p>
    </div>
    <div class="clock">
      <span class="status" :class="{ active: markets.length }">{{ markets.length ? '行情在线' : '等待行情' }} · {{ markets.length }} 个{{ continuous ? '' : '非零费率' }}合约</span>
      <span>北京时间 {{ formatTradeTime(now).slice(11) }} · {{ clockReady ? '币安校时' : exchangeClock?.state === 'holdover' ? '沿用上次校时' : '等待校时' }}</span>
    </div>
  </header>
  <nav class="trade-tabs" aria-label="资金费套利视图">
    <button type="button" :aria-pressed="tab === 'live'" @click="live.continuous && !editing ? editContinuous() : tab = 'live'">实盘计划</button>
    <button type="button" :aria-pressed="tab === 'executions'" @click="tab = 'executions'">实盘记录{{ live.activeCount ? ' · ' + live.activeCount : '' }}</button>
    <button type="button" :aria-pressed="tab === 'timing'" @click="tab = 'timing'">币种检测</button>
    <button type="button" :aria-pressed="tab === 'history'" @click="tab = 'history'">策略分析与记录</button>
  </nav>
  <p v-if="live.urgent.length" class="notice warning" role="alert">
    有 {{ live.urgent.length }} 笔实盘订单或持仓需要立即核对，已拦截新的开仓。请直接在币安核实剩余仓位。
    <button type="button" class="text-button" @click="tab = 'executions'">查看实盘记录</button>
  </p>
  <p v-if="(tab !== 'history' || live.continuous) && (live.error || live.unavailable)" class="notice warning" role="alert">{{ live.error || live.unavailable }}</p>
  <p v-if="tab === 'history' && live.continuous && (!live.continuousLabel || live.continuous.limit?.pending || live.continuous.limit?.reached)" class="notice warning" role="alert">
    实盘任务已暂停 · {{ !live.continuousLabel ? '请选择选币方式' : live.continuous.limit?.pending || '已达亏损上限' }}
    <button type="button" class="text-button" @click="tab = 'executions'">查看实盘记录</button>
  </p>
  <section v-if="live.continuous && tab !== 'history'" class="panel continuous-plan" aria-label="当前持续任务">
    <div class="task-info">
      <h2>{{ live.continuousLabel || '待指定合约' }} · 持续任务
        <span class="status" :class="{ active: live.continuousLabel && !live.continuous.limit?.pending && !live.continuous.limit?.reached }">
          {{ !live.continuousLabel ? '暂停，需编辑选币' : live.continuous.limit?.reached ? '已达亏损上限' : live.continuous.limit?.pending ? '暂停新开仓' : '运行中' }}
        </span>
      </h2>
      <p v-if="!live.continuousLabel" class="loss">旧版任务未指定合约，已暂停新开仓。编辑任务并确认选币方式后继续。</p>
      <p v-else><b>{{ live.continuous.awaitingNext ? '等待币安更新下次结算时间' : '下次结算 ' + dayTime(live.continuous.scheduledAt) }}</b>
        <template v-if="live.continuous.selection === 'auto'"> · {{ live.continuous.rankBy === 'profit' ? '预期净利润优先，仅选正收益' : '绝对费率优先' }}</template>
        · 提前 {{ live.continuous.openBeforeMs }} ms 开仓 · 延后 {{ live.continuous.closeAfterMs }} ms 平仓 · {{ live.continuous.orderChannel === 'ws' ? '开平仓独立 WS 优先' : '仅 REST' }}
      </p>
      <p v-if="tab !== 'timing'">最低绝对费率 {{ live.continuous.minimumPercent }}% ·
        <template v-if="live.continuous.leverageMode === 'max'">每轮{{ live.continuous.sizingMode === 'margin' ? '保证金' : '名义仓位' }} {{ formatNumber(live.continuous.amount) }} U · 最高可用杠杆</template>
        <template v-else>每轮名义仓位 {{ formatNumber(live.continuous.notional) }} U · 保证金 {{ formatNumber(live.continuous.margin) }} U · {{ live.continuous.leverage }}×</template>
      </p>
      <p v-if="live.continuous.limit && (tab !== 'timing' || live.continuous.limit.pending || live.continuous.limit.reached)">
        <template v-if="live.continuous.limit.netUsdt != null">
          已核算 {{ live.continuous.limit.settledRounds }} 轮 · 计划累计净盈亏
          <b :class="sign(live.continuous.limit.netUsdt)">{{ formatPnlAmount(live.continuous.limit.netUsdt, true) }} USDT</b> ·
        </template>
        净亏损达到 {{ live.continuous.maxLossUsdt }} USDT 停止
        <span v-if="live.continuous.limit.pending" class="block-reason"> · {{ live.continuous.limit.pending }}</span>
      </p>
      <p v-if="tab !== 'timing'">修改和停止只影响后续轮次，已进入开仓检查的当轮按原设置执行。</p>
    </div>
    <div class="task-actions">
      <button v-if="editing && tab === 'live'" type="button" class="btn small" :disabled="live.saving" @click="closeForm">取消编辑</button>
      <button v-else type="button" class="btn small primary" :disabled="live.saving" @click="editContinuous">编辑任务</button>
      <button type="button" class="btn small loss" :disabled="live.saving" @click="stopContinuous">停止持续执行</button>
    </div>
  </section>
  <section v-if="showForm" class="panel plan-settings" aria-label="实盘计划设置">
    <div class="mode-bar">
      <h2>{{ editing ? '编辑持续任务' : '新增实盘计划' }}</h2>
      <div v-if="!editing" class="plan-modes" role="group" aria-label="执行方式">
        <button type="button" :aria-pressed="mode === 'manual'" @click="mode = 'manual'"><Pointer />单次执行</button>
        <button type="button" :aria-pressed="mode === 'auto'" @click="mode = 'auto'"><Timer />按轮执行</button>
        <button type="button" :aria-pressed="continuous" @click="mode = 'continuous'"><Refresh />持续执行</button>
      </div>
      <span class="mode-hint" v-if="editing">确认前仍按原设置运行。修改后沿用同一任务，累计盈亏保留。</span>
      <span class="mode-hint" v-else-if="continuous">持续执行到手动停止或达到亏损上限。</span>
      <span class="mode-hint" v-else-if="automatic">每个整点自动选一个合约，执行 1–24 轮，跳过不顺延。</span>
      <span class="mode-hint" v-else>只执行所选合约的下一次结算。按轮或持续执行可设累计净亏损上限。</span>
      <span class="env live">币安实盘 · {{ live.report ? 'UID ' + live.report.uid : '等待连接' }}</span>
    </div>
    <div v-if="continuous" class="mode-bar selection-bar">
      <b>选币方式</b>
      <div class="size-mode" role="group" aria-label="选币方式">
        <button type="button" :aria-pressed="selection === 'fixed'" @click="selection = 'fixed'">固定标的</button>
        <button type="button" :aria-pressed="selection === 'auto'" @click="selection = 'auto'">自动切换</button>
      </div>
      <span class="mode-hint">{{ automatic ? '每个整点从本轮达标的空仓合约中选择。' : '手选一个合约，按该合约每次结算执行。费率未达标只跳过当轮。' }}</span>
    </div>
    <div v-if="automatic" class="mode-bar selection-bar">
      <b>自动选币</b>
      <div class="size-mode" role="group" aria-label="自动选币排名">
        <button type="button" :aria-pressed="byProfit" @click="ranking = 'profit'">预期净利润</button>
        <button type="button" :aria-pressed="!byProfit" @click="ranking = 'rate'">绝对费率</button>
      </div>
      <span v-if="byProfit" class="mode-hint">只选预计盈利最多的合约。没有同方向实盘样本或预期净利润不为正时跳过。</span>
    </div>
  </section>
  <p v-if="error || requestError || report?.storageError" class="notice warning" role="alert">
    {{ error || requestError || '策略记录暂时无法保存，请核对服务状态。' }}
  </p>
  <template v-if="tab === 'executions' || (tab === 'live' && !showForm)">
    <FundingExitReference v-if="timing && nextPlan" class="pending-reference" :timing="timing" :symbol="nextPlan.symbol"
      :at="nextPlan.scheduledAt" :channel="nextPlan.orderChannel ?? 'rest'" :delay="nextPlan.closeAfterMs" />
    <FundingLiveRecords :live="live" :token="token" :connected="!!session" :now="now" @positions="$emit('positions')" />
  </template>
  <div v-else-if="showForm" class="simulation-grid">
    <section class="panel scanner ledger-card">
      <div class="arb-heading">
        <h2>{{ automatic ? '当轮候选合约' : continuous ? '选择固定合约' : '选择合约' }} <small>{{ filtered.length }} 个</small></h2>
        <span v-if="automatic" class="sort">{{ dayTime(autoPeriod) }} 结算 · {{ byProfit ? '按预期净利润' : '按绝对费率' }}</span>
        <label v-else class="sort">排序<select v-model="sorting" aria-label="合约排序">
          <option value="rate">绝对费率优先</option><option value="time">最早结算优先</option>
        </select></label>
      </div>
      <div v-if="!automatic" class="fields contract-search">
        <label class="field">合约搜索<input v-model.trim="search" type="search" placeholder="输入币种或合约" /></label>
        <label class="field">列表筛选 · 绝对费率 ≥（%）<input v-model.number="listMinimum" type="number" min="0" max="100" step="any" placeholder="不限" /></label>
      </div>
      <div v-else-if="byProfit" class="selection-note">
        <p>开仓前 10 秒读取账户档位，按实际可开数量比较。同币同方向少于 5 笔时参考近 30 天其他同方向实盘，最多回看 100 笔。</p>
        <p class="occupancy" role="status">
          <span v-if="profitLoading">正在核对账户档位与实盘历史…</span>
          <span v-else-if="profitError" class="loss">{{ profitError }}</span>
          <span v-else-if="profitExpired">账户快照已过期，请重新核对。</span>
          <span v-else-if="profitSnapshot">核对于 {{ formatTradeTime(profitSnapshot.checkedAt).slice(11) }}
            <template v-if="ranked.length && !chosen"> · 当前没有可开仓的正收益合约</template>
          </span>
          <span v-else>请先连接币安合约账户。</span>
          <button type="button" class="text-button" :disabled="!session || profitLoading" @click="refreshProfit++">重新核对</button>
        </p>
      </div>
      <div v-else-if="rotating" class="selection-note">
        <p>开仓前 10 秒选首个达标且空仓的合约，无可选合约则跳过本轮。挂单和条件单不影响选币，策略不撤单、不改单。</p>
        <p v-if="!rotationToken">连接币安合约账户后可查看当前可选合约。</p>
        <p v-else class="occupancy" role="status">
          <span v-if="occupancy">上次核对 {{ formatTradeTime(occupancy.at).slice(11) }}<template v-if="filtered.length && !chosen"> · 达标合约当前均有仓位</template></span>
          <span v-else-if="occupancyError" class="loss">未能核对持仓，暂不显示可选标的。</span>
          <span v-else>正在核对持仓…</span>
          <button type="button" class="text-button" :disabled="!occupancy && !occupancyError" @click="refreshOccupancy++">重新核对</button>
        </p>
      </div>
      <p v-else class="selection-note">开仓前 10 秒选择绝对费率最高的合约，发单时仍须排名第一、费率达标且方向不变。</p>
      <p v-if="!automatic && chosen && !filtered.includes(chosen)" class="selection-note">当前筛选隐藏了已选合约 {{ chosen.symbol }}，计划保持不变。</p>
      <div v-if="filtered.length" class="table-scroll" :class="{ rotating }" role="region" aria-label="币安资金费率合约" tabindex="0">
        <table>
          <thead><tr><th>合约 / 方向</th><th class="numeric">本期费率</th><th>下次结算</th><th class="numeric">预估净额</th></tr></thead>
          <tbody>
            <tr v-for="{ row, estimate: item } in displayed" :key="row.symbol" :class="{ selected: chosen === row, fixed: automatic }" @click="select(row)">
              <td>
                <b v-if="automatic">{{ row.symbol }}</b>
                <button v-else type="button" :aria-pressed="chosen === row" class="contract" @click.stop="select(row)">{{ row.symbol }}</button>
                <small v-if="rotating && occupancy?.held.has(row.symbol)" class="occupied">已有仓位 · 跳过</small>
                <small v-else :class="row.rate === 0 ? '' : row.rate < 0 ? 'gain' : 'loss'">{{ row.rate === 0 ? '零费率跳过' : row.rate < 0 ? '开多' : '开空' }}{{ row.intervalHours ? ' · ' + row.intervalHours + 'h' : '' }}</small>
              </td>
              <td class="numeric" :class="sign(row.rate)">{{ formatFundingRate(row.rate) }}</td>
              <td>{{ dayTime(row.nextFundingTime) }}
                <small v-if="timing?.symbols[row.symbol]?.[timingGroup(row.nextFundingTime).key]?.ledger.count">
                  流水中位 +{{ ms(timing.symbols[row.symbol]![timingGroup(row.nextFundingTime).key].ledger.p50) }}
                </small>
              </td>
              <td v-if="byProfit" class="numeric pnl-cell">
                <span v-if="!item">—</span>
                <small v-else-if="'reason' in item">{{ item.reason }}</small>
                <template v-else>
                  <b :class="sign(item.net)">{{ formatPnlAmount(item.net, true) }} U</b>
                  <small>{{ item.leverage }}× · 拿费 {{ ((item.probability ?? 0) * 100).toFixed(1) }}% · 同币 {{ item.samples }} 笔</small>
                </template>
              </td>
              <td v-else class="numeric pnl-cell" :class="showEstimate(row) && sign(Math.abs(row.rate) - cost)">
                {{ size && showEstimate(row) ? usdt((Math.abs(row.rate) - cost) * size.notional) : '—' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty-state"><strong>{{ markets.length ? (automatic ? '本轮暂无达到费率门槛的合约' : '暂无匹配合约') : '等待币安行情' }}</strong>
        <p v-if="markets.length && automatic">开仓检查时仍无符合条件的合约，将跳过本轮。</p>
        <p v-if="markets.length && !automatic">可调整列表筛选或修改搜索条件。</p>
        <button v-if="markets.length && !automatic && listMinimum" type="button" class="text-button" @click="listMinimum = ''">清除列表筛选</button>
      </div>
      <p v-if="byProfit" class="helper">预计资金费按历史拿费概率折算，已扣双边手续费、滑点及超出滑点的历史逆向价差。发单时复核费率、方向、排名与正收益条件。</p>
      <p v-else class="helper">{{ automatic ? '排名和预估仅供参考，实际标的以选币时为准。' : '' }}净额假设价格不变且计入本期资金费，已扣双边手续费和额外滑点。开仓前会复核费率门槛与方向。</p>
    </section>
    <form class="panel ticket" :class="{ automatic }" :aria-label="editing ? '编辑持续任务' : '新增实盘计划'" @submit.prevent="create">
      <div class="arb-heading">
        <h2>{{ ticketTitle }}
          <span v-if="chosen?.rate" class="side" :class="chosen.rate < 0 ? 'gain' : 'loss'">{{ continuous ? '当前' : '' }}{{ chosen.rate < 0 ? '开多' : '开空' }}</span>
        </h2>
        <span v-if="chosen" class="countdown"><Timer />距结算 {{ formatFundingCountdown(chosen.nextFundingTime, now) }}</span>
      </div>
      <div class="plan-fields">
        <div class="field">
          <label for="live-min-rate">本计划最低绝对费率（%）</label>
          <div class="rate-input">
            <input id="live-min-rate" v-model.number="inputs.minimumPercent" type="number" min="0" max="100" step="any"
              required aria-describedby="live-rate-hint" :aria-invalid="!validMinimum" />
            <button v-for="rate in [0.2, 0.5, 1]" :key="rate" type="button"
              :aria-pressed="inputs.minimumPercent === rate" @click="inputs.minimumPercent = rate">{{ rate }}%</button>
          </div>
          <small id="live-rate-hint" :class="{ loss: !validMinimum || belowMinimum }">
            <template v-if="!validMinimum">请输入 0 到 100 之间的百分数。</template>
            <template v-else-if="chosen && !automatic">当前 {{ formatFundingRate(chosen.rate) }}，{{ belowMinimum ? (continuous ? '未达标时跳过当轮' : '未达标，不能开仓') : '开仓时低于门槛则跳过' }}</template>
            <template v-else>绝对值低于 {{ inputs.minimumPercent }}% 跳过本轮</template>
          </small>
        </div>
        <div class="field">
          <span>开仓和平仓通道</span>
          <div class="channels" role="group" aria-label="开仓和平仓通道">
            <button type="button" :aria-pressed="orderChannel === 'ws'" @click="orderChannel = 'ws'">独立 WS 优先</button>
            <button type="button" :aria-pressed="orderChannel === 'rest'" @click="orderChannel = 'rest'">仅 REST</button>
          </div>
          <small>{{ orderChannel === 'ws' ? '开仓、平仓分别预热连接，发送前未就绪时走 REST' : '开仓和平仓均通过 HTTPS 提交' }}</small>
        </div>
        <div v-if="automatic || continuous" class="field">
          <label for="live-max-loss">累计净亏损上限（USDT）<span v-if="continuous" class="loss"> *</span></label>
          <input id="live-max-loss" v-model.number="maxLossUsdt" type="number" min="0.00000001" step="any"
            :required="continuous" aria-describedby="live-loss-hint" :placeholder="continuous ? '必填，输入正数' : '选填，留空不限制'" />
          <small id="live-loss-hint">仅累计本计划的盈亏，达到上限停止新开仓</small>
        </div>
        <label v-if="mode === 'auto'" class="field">执行轮数
          <input v-model.number="rounds" type="number" min="1" max="24" step="1" required />
          <small>每小时一轮，最多 24 轮</small>
        </label>
        <p v-if="continuous" class="limit-note">{{ automatic ? '每个整点重新选币。' : '只交易选定的合约。' }}负费率开多，正费率开空。各轮独立记录，累计净亏损达到上限时停止。</p>
      </div>
      <div class="fields">
        <label class="field">开仓提前（毫秒）<input v-model.number="inputs.openBeforeMs" type="number" min="1" max="3599999" step="1" required /></label>
        <label class="field">平仓发单延后（毫秒）<input v-model.number="inputs.closeAfterMs" type="number" min="0" max="3599999" step="1" required /></label>
      </div>
      <div v-if="timeline" class="timeline">
        <div><small>开仓</small><b>{{ moment(timeline.open) }}</b></div><ArrowRight />
        <div><small>{{ dayTime(timeline.at).slice(0, 5) }} 结算</small><b>{{ moment(timeline.at) }}</b></div><ArrowRight />
        <div><small>平仓发单</small><b>{{ moment(timeline.close) }}</b></div>
      </div>
      <FundingExitReference v-if="timing && timeline" :timing="timing" :at="timeline.at"
        :symbol="automatic ? undefined : chosen?.symbol" :channel="orderChannel" :delay="inputs.closeAfterMs"
        editable @apply="inputs.closeAfterMs = $event" />
      <p v-else-if="latencyError || latency?.storageError" class="block-reason">结算监控暂不可用，已隐藏发单参考。</p>
      <div class="size-options">
        <div class="size-mode" role="group" aria-label="仓位计算方式">
          <button type="button" :aria-pressed="inputs.sizingMode === 'margin'" @click="changeSizing('margin')">按保证金</button>
          <button type="button" :aria-pressed="inputs.sizingMode === 'notional'" @click="changeSizing('notional')">按名义仓位</button>
        </div>
        <div v-if="rotating" class="size-mode" role="group" aria-label="杠杆方式">
          <button type="button" :aria-pressed="dynamicLeverage" @click="leverageMode = 'max'">最高可用杠杆</button>
          <button type="button" :aria-pressed="!dynamicLeverage" @click="leverageMode = 'fixed'">固定倍数</button>
        </div>
      </div>
      <div class="fields sizing">
        <label class="field">{{ inputs.sizingMode === 'margin' ? '保证金（U）' : '名义仓位（U）' }}
          <input v-model.number="inputs.amount" type="number" min="0.00000001" max="10000000" step="any" required />
        </label>
        <div v-if="dynamicLeverage" class="field">
          <span>本轮预估杠杆</span>
          <b class="dynamic-multiple">{{ !chosen ? '待选币后确定' : leverageLoading ? '读取中…' : !leverage ? '暂不可用' : leverage + ' 倍' }}</b>
        </div>
        <LeverageControl v-else v-model="leverage" label="杠杆倍数" require-max
          :max="automatic && aboveLimit ? undefined : orderMax || undefined"
          :disabled="!automatic && (!session || !leverageSymbol || leverageLoading)"
          :placeholder="leverageLoading ? '读取中' : '请输入'" />
      </div>
      <div v-if="leverageSymbol" class="leverage-info" role="status">
        <template v-if="leverageLoading">正在读取 {{ leverageSymbol }} 杠杆档位…</template>
        <template v-else>
          <span v-if="symbolMax">{{ leverageSymbol }}<template v-if="accountLeverage"> · 账户当前 <b>{{ accountLeverage }}×</b></template>
            · 合约最高 <b>{{ symbolMax }}×</b><template v-if="orderMax && orderMax < symbolMax"> · 本单最高 <b>{{ orderMax }}×</b></template>
          </span>
          <button v-if="manualLive && accountLeverage && override !== undefined" type="button" class="text-button" @click="override = undefined">使用账户当前倍数</button>
          <span v-if="leverageError" class="block-reason">{{ leverageError }}</span>
          <button type="button" class="text-button" @click="refreshLeverage">刷新档位</button>
        </template>
        <span v-if="dynamicLeverage && orderMax === 0" class="block-reason">当前候选已有仓位或超出档位上限，请重新核对持仓和金额。</span>
        <span v-else-if="automatic && !dynamicLeverage" :class="{ 'block-reason': aboveLimit }">
          {{ aboveLimit ? '当前候选超出可用档位，按此设置会跳过。' : '计划倍数固定，执行时按实际选中的合约复核。' }}
        </span>
      </div>
      <p v-if="dynamicLeverage" class="size-line">每轮选币后按账户档位和本单金额确定最高可用倍数。{{ inputs.sizingMode === 'margin' ? '名义仓位随杠杆变化。' : '名义仓位固定，所需保证金随杠杆变化。' }}</p>
      <p v-if="size" class="size-line">
        <template v-if="dynamicLeverage">当前候选预估 · </template>
        保证金 <b>{{ formatNumber(size.margin) }} U</b> × {{ leverage }} 倍
        <span>= 名义仓位 <b>{{ formatNumber(size.notional) }} U</b></span>
      </p>
      <p v-else-if="blocked && !(manualLive && leverageLoading)" class="block-reason" role="status">{{ blocked }}</p>
      <p class="cost-note">市价开平仓 · {{ byProfit ? '以下两项计入选币和跳过判断，不限制成交价。' : '以下两项只用于估算往返成本，不限制成交价。' }}</p>
      <div class="fields">
        <label class="field">单边手续费（%）<input v-model.number="inputs.feePercent" type="number" min="0" max="5" step="any" required /></label>
        <label class="field">单边额外滑点（%）<input v-model.number="inputs.slippagePercent" type="number" min="0" max="5" step="any" required /></label>
      </div>
      <dl v-if="byProfit && best && chosen" class="projection">
        <div><dt>可开数量 / 仓位</dt><dd>{{ best.quantity }} / {{ formatNumber(best.notional) }} U</dd></div>
        <div><dt>同币拿费 / 同向参考笔数</dt><dd>{{ best.hits }} / {{ best.samples }} · 其他 {{ best.peerSamples }} 笔</dd></div>
        <div><dt>预期资金费 · 拿费概率 {{ ((best.probability ?? 0) * 100).toFixed(1) }}%</dt><dd>{{ usdt(best.funding) }}</dd></div>
        <div><dt>额外逆向价差</dt><dd>−{{ formatNumber(best.priceLoss) }} U</dd></div>
        <div><dt>双边手续费 / 滑点</dt><dd>−{{ formatNumber(best.fees) }} / −{{ formatNumber(best.slippage) }} U</dd></div>
        <div class="net"><dt>单轮预期净利润</dt><dd :class="sign(best.net)">{{ formatPnlAmount(best.net, true) }} U</dd></div>
      </dl>
      <dl v-else-if="estimate && chosen" class="projection">
        <div><dt>预估资金费 · {{ formatFundingRate(chosen.rate) }}</dt><dd>{{ usdt(estimate.funding) }}</dd></div>
        <div><dt>开平仓手续费与额外滑点</dt><dd>−{{ formatAmount(estimate.costs) }} U</dd></div>
        <div class="net"><dt>价格不变时预估净额</dt><dd :class="sign(estimate.net)">{{ usdt(estimate.net) }}</dd></div>
        <div><dt>预估保证金收益率</dt><dd :class="sign(estimate.net)">{{ percent.format(estimate.marginReturn) }}</dd></div>
      </dl>
      <p v-if="size && blocked" class="block-reason" role="status">{{ blocked }}</p>
      <button class="btn primary real" type="submit" :disabled="!!blocked || saving || live.saving">
        {{ live.saving || saving ? '处理中…' : editing ? '预览任务修改' : continuous ? '预览持续实盘计划' : '预览实盘计划' }}
      </button>
      <p class="helper">开仓成交后，到点直接按本单成交量市价平仓，不等资金费到账。持仓期间请勿另行交易同一合约的同方向仓位，以免误平。请保持本地服务与网络在线。</p>
    </form>
  </div>
  <template v-else-if="tab === 'timing'">
    <p v-if="latencyError || latency?.storageError" class="notice warning">账户延迟统计暂不可用。</p>
    <FundingSettlements :account="latency" :stale="!!latencyError" :snapshot="offline ? undefined : data"
      :token="token" :series="live.continuous?.seriesId" :revision="reviewRevision"
      :focus-symbol="nextPlan?.symbol || selected?.symbol" />
  </template>
  <section v-else class="panel ledger-card records">
    <div class="arb-heading">
      <div v-if="report" class="sim-state" role="status">
        <span class="status" :class="{ active: report.automatic.enabled }">{{ report.automatic.enabled ? '自动记录中' : '记录已暂停' }}</span>
        <b>{{ report.automatic.sizingMode === 'margin' ? '保证金' : '名义仓位' }} {{ formatNumber(report.automatic.amount) }} U · 最高可用杠杆</b>
        <span>绝对费率 ≥ {{ report.automatic.minimumPercent }}%</span>
      </div>
      <span v-else>正在读取策略记录…</span>
      <div v-if="report" class="sim-controls">
        <button type="button" class="btn small" :class="{ primary: !report.automatic.enabled }" :disabled="saving" @click="update({ ...report.automatic, enabled: !report.automatic.enabled })">{{ report.automatic.enabled ? '暂停记录' : '恢复记录' }}</button>
        <button type="button" class="btn small" :class="{ primary: report.automatic.enabled }" :disabled="saving" @click="error = ''; settingsOpen = true">策略设置</button>
      </div>
    </div>
    <div class="records-heading">
      <h2>{{ days ? '预估盈亏' : '策略记录' }}<small>{{ days ? '已扣手续费和滑点' : '含进行中的计划和最近 100 条记录' }}</small></h2>
      <div class="sim-controls">
        <label class="sort"><select v-model.number="days" aria-label="策略记录范围">
          <option :value="1">近 24 小时</option><option :value="7">近 7 天</option><option :value="30">近 30 天</option>
          <option :value="0">全部近期记录</option>
        </select></label>
      </div>
    </div>
    <div v-if="days" class="metrics">
      <div>净盈亏（含资金费）<b :class="sign(summary.withFunding)">{{ summary.count ? usdt(summary.withFunding) : '—' }}</b></div>
      <div>净盈亏（不含资金费）<b :class="sign(summary.withoutFunding)">{{ summary.count ? usdt(summary.withoutFunding) : '—' }}</b></div>
      <div>胜率（含资金费）<b>{{ summary.count ? (100 * summary.wins / summary.count).toFixed(1) + '%' : '—' }}</b></div>
      <div>已核算<b>{{ summary.count }} 笔</b></div>
    </div>
    <FundingStrategyReview v-if="days && report?.backtest" :rows="history" :timing="timing" :enabled="report.automatic.enabled"
      :next="requestError || report.storageError ? undefined : report.nextSignal" />
    <div v-if="days" class="records-heading">
      <h2>策略记录</h2>
    </div>
    <div v-if="runs.length" class="table-scroll" role="region" aria-label="策略计划与结果" tabindex="0">
      <table>
        <thead><tr><th>合约 / 结算</th><th>状态</th><th>杠杆 / 名义仓位</th><th class="numeric">预估资金费</th>
          <th class="numeric">含资金费净盈亏</th><th class="numeric">不含资金费净盈亏</th><th>操作</th></tr></thead>
        <tbody v-for="row in runs" :key="row.id">
          <tr class="sample">
            <td><b>{{ row.symbol }}</b> <span v-if="row.side" :class="row.side === 'LONG' ? 'gain' : 'loss'">{{ direction(row.side) }}</span>
              <small>{{ dayTime(row.scheduledAt) }}{{ row.automatic ? '' : ' · 手动' }}</small></td>
            <td><span class="status" :class="{ active: row.state === 'open' || row.state === 'waiting' }">{{ labels[row.state] }}</span>
              <small v-if="row.signal" :title="row.signal.reason">{{ row.signal.action === 'candidate' ? '符合条件' : row.signal.action === 'skip' ? '建议跳过' : '仅观察' }}</small>
              <small v-if="row.state === 'waiting'">还有 {{ formatFundingCountdown(row.openAt, now) }}</small>
              <small v-if="row.state === 'open'">剩余 {{ formatFundingCountdown(row.closeAt, now) }}</small>
              <small v-if="row.state === 'open' && row.pnl?.last?.floating != null" :class="sign(row.pnl.last.floating)">浮动 {{ usdt(row.pnl.last.floating) }}</small></td>
            <td><template v-if="row.leverage != null">{{ row.leverage }}×<small>{{ formatNumber(row.notional) }} U</small></template><template v-else>—</template></td>
            <td class="numeric" data-label="预估资金费" :class="sign(row.result?.funding ?? 0)">
              {{ row.result?.funding != null ? usdt(row.result.funding) : row.result ? '待核算' : '—' }}
              <small v-if="row.result?.rate != null">{{ formatFundingRate(row.result.rate) }}</small>
              <small v-else-if="row.rate">{{ row.entry ? '开仓' : '选币' }} {{ formatFundingRate(row.entryRate ?? row.rate) }}</small></td>
            <td class="numeric pnl-cell" data-label="含资金费净盈亏" :class="sign(row.result?.withFunding ?? 0)">{{ row.result?.withFunding != null ? usdt(row.result.withFunding) : '—' }}
              <small v-if="row.result?.returnWithFunding != null">{{ percent.format(row.result.returnWithFunding) }}</small></td>
            <td class="numeric" data-label="不含资金费净盈亏" :class="sign(row.result?.withoutFunding ?? 0)">{{ row.result ? usdt(row.result.withoutFunding) : '—' }}
              <small v-if="row.result">{{ percent.format(row.result.returnWithoutFunding) }}</small></td>
            <td>
              <div class="record-actions">
                <button v-if="row.entry" type="button" class="text-button" @click="pnlId = row.id">盈亏明细</button>
                <button type="button" class="text-button" :aria-expanded="detailId === row.id" :aria-controls="'strategy-run-' + row.id"
                  @click="detailId = detailId === row.id ? undefined : row.id">{{ detailId === row.id ? '收起' : row.entry ? '成交详情' : '计划详情' }}</button>
                <button v-if="row.state === 'waiting'" type="button" class="text-button loss" :disabled="saving" @click="update(row.id)">取消计划</button>
              </div>
            </td>
          </tr>
          <tr v-if="row.reason" class="reason"><td colspan="7">{{ row.reason }}</td></tr>
          <tr v-if="detailId === row.id" :id="'strategy-run-' + row.id" class="details"><td colspan="7">
            <p v-if="row.signal"><b>开仓判断</b> {{ row.signal.reason }} · 可比 {{ row.signal.count }} 笔</p>
            <p><b>选币</b> {{ row.automatic ? row.candidateCount + ' 个候选' : '手动选择' }} · 费率 {{ formatFundingRate(row.rate) }} · 门槛 {{ row.minimumPercent }}%</p>
            <p><b>仓位</b> {{ row.sizingMode === 'margin' ? '保证金' : '名义仓位' }} {{ formatNumber(row.amount) }} U
              <template v-if="row.leverage != null"> · {{ row.leverageMode === 'max' ? '最高可用杠杆' : '杠杆' }} {{ row.leverage }}×
                · {{ row.sizingMode === 'margin' ? '名义仓位' : '保证金' }} {{ formatNumber(row.sizingMode === 'margin' ? row.notional : row.margin) }} U</template>
              <template v-if="row.result"> · 成交保证金 {{ formatNumber(row.result.entryMargin) }} U</template></p>
            <p><b>开仓</b> 计划 {{ moment(row.openAt) }}（提前 {{ row.openBeforeMs }} ms）
              <template v-if="row.entry">成交 {{ moment(row.entry.time) }}（+{{ row.entry.delayMs }} ms）· 均价 {{ row.entry.price }} · {{ row.entry.levels }} 档 · 数量 {{ row.entry.quantity }} · 费率 {{ formatFundingRate(row.entryRate!) }}</template></p>
            <p><b>平仓</b> 计划 {{ moment(row.closeAt) }}（延后 {{ row.closeAfterMs }} ms）
              <template v-if="row.exit">成交 {{ moment(row.exit.time) }}（+{{ row.exit.delayMs }} ms）· 均价 {{ row.exit.price }} · {{ row.exit.levels }} 档</template></p>
            <p><b>成本</b> 单边手续费 {{ row.feePercent }}% · 额外滑点 {{ row.slippagePercent }}%
              <template v-if="row.result"> · 手续费 {{ formatAmount(row.result.fees) }} U · 滑点 {{ formatAmount(row.result.slippage) }} U · 价差盈亏 {{ usdt(row.result.pricePnl) }}</template></p>
            <p v-if="row.result"><b>结算</b>
              <template v-if="row.result.rate !== null">费率 {{ formatFundingRate(row.result.rate) }} · 标记价 {{ row.result.mark }}</template>
              <template v-else>等待币安公布费率和标记价</template></p>
          </td></tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="report" class="empty-state">
      <strong>{{ days ? '这段时间暂无成交记录' : '暂无策略记录' }}</strong>
      <p v-if="report.automatic.enabled">绝对费率达到 {{ report.automatic.minimumPercent }}% 后自动记录。</p>
      <p v-else>恢复记录后自动跟踪下一轮。</p>
    </div>
    <FundingSimulationSettings v-if="settingsOpen && report" :settings="report.automatic" :saving="saving" :error="error"
      @close="settingsOpen = false" @save="update" />
    <FundingPnlDetails v-if="pnlRow" :row="pnlRow" @close="pnlId = undefined" />
  </section>
  <WorkspaceDialog v-if="preview" :key="preview.challenge" :title="preview.editing ? '确认修改持续任务' : preview.continuous ? '确认持续实盘任务' : '确认实盘计划'" @close="live.preview = undefined">
    <div class="confirm-live">
      <div>
        <div class="confirm-contract">
          <strong>
            <span v-if="preview.previousSelection === 'auto' && !preview.automatic">自动切换 → </span>
            <span v-else-if="preview.previousSymbol && preview.previousSymbol !== preview.symbol">{{ preview.previousSymbol }} → </span>
            {{ preview.automatic ? (preview.rankBy === 'profit' ? '自动选币 · 预期净利润最高且为正' : '自动选币 · 绝对费率最高') : preview.symbol }}
            <template v-if="preview.side"> · {{ direction(preview.side) }}</template>
          </strong>
          <span>实盘 · UID {{ preview.uid }}</span>
        </div>
        <p v-if="preview.editing" class="edit-note">从下一轮起生效，保留累计盈亏和历史记录。</p>
      </div>
      <dl class="confirm-summary">
        <dt>每轮仓位</dt>
        <dd v-if="preview.leverageMode === 'max'">
          {{ preview.sizingMode === 'margin' ? '保证金' : '名义仓位' }} <b>{{ formatNumber(preview.amount) }} U · 最高可用杠杆</b>
          <span class="confirm-extra">每轮选币后重新计算，{{ preview.sizingMode === 'margin' ? '名义仓位' : '保证金' }}随杠杆变化</span>
        </dd>
        <dd v-else><b>{{ formatNumber(preview.notional) }} U</b>（保证金 {{ formatNumber(preview.margin) }} U × {{ preview.leverage }} 倍）</dd>
        <dt>北京时间</dt>
        <dd>{{ dayTime(preview.scheduledAt) }}{{ preview.continuous ? (preview.automatic ? ' 起，每个整点执行' : ' 起，每次结算执行') : preview.automatic ? ' 起，共 ' + preview.rounds + ' 轮' : ' 结算，仅一次' }}</dd>
        <dt>开仓条件</dt>
        <dd>绝对费率 ≥ {{ preview.minimumPercent }}%<span v-if="!preview.side" class="confirm-extra">正费率开空，负费率开多</span></dd>
        <template v-if="preview.rankBy === 'profit'">
          <dt>选币成本</dt><dd>单边手续费 {{ preview.feePercent }}% · 单边滑点 {{ preview.slippagePercent }}%</dd>
          <dt>历史依据</dt><dd>拿费概率与额外逆向价差。无同方向样本、利润不为正或发单前排名改变均跳过。收益为估计值。</dd>
        </template>
        <dt>市价发单</dt>
        <dd>提前 {{ preview.openBeforeMs }} ms 开仓<span class="confirm-extra">延后 {{ preview.closeAfterMs }} ms 平仓</span></dd>
        <template v-if="preview.maxLossUsdt">
          <dt>停止条件</dt>
          <dd>累计净亏损达 <b class="loss">{{ preview.maxLossUsdt }} USDT</b> 停止新开仓</dd>
        </template>
        <template v-else-if="preview.automatic && (preview.rounds ?? 0) > 1">
          <dt>亏损上限</dt><dd class="loss">未设置</dd>
        </template>
      </dl>
      <details class="confirm-rules">
        <summary>执行细节与风险 <span>{{ preview.orderChannel === 'ws' ? 'WS 优先' : '仅 REST' }}</span></summary>
        <p>计划发单 {{ moment(preview.openAt) }} → {{ moment(preview.closeAt) }}，成交时间以币安回报为准。
          <template v-if="preview.orderChannel === 'ws'">开仓和平仓各用一条预热的 WS。发送前未就绪才使用 REST，已发送后回执不明只查原单。</template>
        </p>
        <p v-if="preview.continuous">{{ preview.automatic ? '开仓前 10 秒从本轮达标且无持仓的合约中选币，发单时仍须排名第一。' : '仅交易 ' + preview.symbol + '。' }}持续到手动停止或达到亏损上限。重启后继续，错过的轮次不补单。</p>
        <p v-else-if="preview.automatic">每小时一轮，开仓前 10 秒选币，至 {{ dayTime(preview.lastAt!) }} 结束。跳过不顺延。</p>
        <p v-else>预估数量 {{ preview.estimatedQuantity }}，按开仓时价格重新计算。</p>
        <p v-if="preview.continuous && preview.automatic">挂单和条件单不影响选币，策略不会撤销或修改原单。原单若在持仓复查后成交，可能影响本轮仓位、平仓和盈亏。</p>
        <p>费率未达标或方向改变时跳过。每轮只开仓一次，到点按成交量直接平仓，不先查持仓。平仓回执不明先查原单，明确失败再重试，部分成交只平余量。</p>
        <p v-if="preview.maxLossUsdt">已平仓盈亏扣除手续费并计入已核实资金费，未核清前暂停新开仓。单轮亏损可能超过上限。</p>
        <p>进入开仓检查后不能取消当轮。检查时会调整杠杆，即使跳过也不会自动恢复。请勿手动重开同方向仓位，以免定时平仓误平新仓。</p>
        <p class="loss">关闭网页不会停止任务。服务或网络中断可能导致仓位未平。市价交易可能亏损或强平，资金费不保证到账。</p>
      </details>
      <label class="confirm-consent"><input v-model="acknowledged" type="checkbox" />
        <span v-if="preview.leverageMode === 'max'">我确认用真实资金持续交易，每轮自动切换标的并使用最高可用杠杆</span>
        <span v-else>{{ preview.continuous ? (preview.automatic ? '我确认用真实资金持续交易并自动切换标的' : '我确认用真实资金持续交易 ' + preview.symbol) : '我确认用真实资金执行本次计划' }}</span>
      </label>
      <div class="filter-actions">
        <button type="button" class="btn" @click="live.preview = undefined">返回</button>
        <button type="button" class="btn primary real" :disabled="!acknowledged || live.saving || !clockReady || now >= preview.expiresAt" @click="confirmLive">{{ now >= preview.expiresAt ? '确认已过期' : preview.editing ? '确认修改任务' : preview.continuous ? '确认持续执行实盘' : '确认启用实盘' }}</button>
      </div>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.trade-tabs, .mode-bar { flex-wrap: wrap; }
.plan-settings { margin-bottom: 18px; padding: 14px 20px; }
.mode-bar { display: flex; align-items: center; gap: 10px 16px; }
.selection-bar { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); font-size: 13px; }
.mode-bar h2 { font-size: 15px; }
.mode-hint { color: var(--muted); font-size: 12px; line-height: 1.6; }
.mode-bar .env { margin-left: auto; }
.plan-modes, .channels, .rate-input { display: flex; align-items: center; gap: 6px; }
.plan-modes button, .channels button, .rate-input button { display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 36px; padding: 0 14px; white-space: nowrap; color: #405954; border: 1px solid var(--line); background: white;
  border-radius: 7px; font-size: 13px; font-weight: 550; }
.plan-modes svg { width: 15px; height: 15px; }
.plan-modes button:hover, .channels button:hover, .rate-input button:hover { border-color: #67a592; }
.plan-modes button[aria-pressed="true"] { background: var(--green); border-color: var(--green); color: white; }
.plan-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px;
  padding-bottom: 15px; border-bottom: 1px solid var(--line); }
.plan-fields .field { color: var(--ink); font-size: 13px; }
.plan-fields small { color: var(--muted); font-size: 12px; font-weight: 400; line-height: 1.5; }
.limit-note { align-self: center; background: #f4f7f4; border-radius: 7px; padding: 10px 12px; color: #405954; font-size: 12px; line-height: 1.75; }
.rate-input input { flex: 1 1 84px; min-width: 68px; font-weight: 650; }
.rate-input button { height: 39px; padding: 0 6px; font-variant-numeric: tabular-nums; }
.channels button { flex: 1; height: 39px; }
.channels button[aria-pressed="true"], .rate-input button[aria-pressed="true"] {
  color: var(--green); background: #ecf7f1; border-color: #60a68e; }
.plan-fields .loss { color: #a3392e; }
.continuous-plan { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
  margin-bottom: 16px; padding: 14px 20px; font-size: 13px; line-height: 1.7; }
.continuous-plan h2, .task-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.task-info { display: grid; gap: 4px; }
.continuous-plan p { font-size: 13px; color: var(--muted); }
.continuous-plan p:last-child { font-size: 12px; }
.continuous-plan p:not(.loss) > b:not(.loss,.gain) { color: var(--ink); }
.continuous-plan p.loss { color: #a3392e; }
.btn.primary.real { color: white; background: #a3392e; border-color: #a3392e; }
.confirm-live { display: grid; gap: 13px; line-height: 1.55; font-size: 13px; overflow-wrap: anywhere; }
.confirm-contract { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 12px; justify-content: space-between; }
.confirm-contract strong { font-size: 17px; }
.confirm-contract span, .edit-note, .confirm-summary dt, .confirm-rules { color: var(--muted); }
.confirm-contract > span, .edit-note { font-size: 12px; }
.edit-note { margin-top: 3px; }
.confirm-summary { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 9px 18px; padding: 13px 15px;
  background: #f3f7f4; border-radius: 9px; font-variant-numeric: tabular-nums; }
.confirm-summary dd span, .confirm-summary b { white-space: nowrap; }
.confirm-extra::before { content: ' · '; }
@media (max-width: 460px) {
  .confirm-summary { gap: 8px 12px; padding: 12px; }
  .confirm-extra { display: block; }
  .confirm-extra::before { content: none; }
}
.confirm-rules { padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.confirm-rules summary { cursor: pointer; }
.confirm-rules summary span { float: right; font-size: 12px; }
.confirm-rules p { margin-top: 7px; font-size: 12px; }
.confirm-consent { display: flex; align-items: center; gap: 8px; cursor: pointer; font-weight: 600; }
.confirm-consent input { flex: none; margin: 0; width: 16px; height: 16px; accent-color: #a3392e; }
.confirm-live .filter-actions { justify-content: end; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin: 0 20px 16px; background: #f5f8f5; border-radius: 10px; padding: 16px; font-size: 12px; color: var(--muted); }
.metrics b { display: block; font-size: 19px; margin-top: 5px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.metrics b:not(.loss,.gain) { color: var(--ink); }
.scanner tr.fixed { cursor: default; }
.pending-reference { margin-bottom: 14px; }
.trade-tabs { max-width: 100%; flex-wrap: wrap; }
.clock { display: grid; justify-items: end; gap: 7px; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.simulation-grid { display: grid; align-items: start; grid-template-columns: minmax(0, 1.28fr) minmax(375px, 1fr); gap: 18px; }
.arb-heading, .countdown, .sort, .projection > div { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.arb-heading { flex-wrap: wrap; padding: 18px 20px; }
.arb-heading small { color: var(--muted); font-size: 12px; font-weight: normal; margin-left: 6px; }
.sort, .countdown { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.sort select { border: 0; background: white; font-weight: 600; color: var(--green); cursor: pointer; }
.contract-search, .selection-note { padding: 0 20px 15px; }
.selection-note { font-size: 12px; color: var(--muted); line-height: 1.7; }
.occupancy { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; margin-top: 4px; }
.occupancy button { font-size: inherit; }
.occupied { color: #975316; }
.scanner .table-scroll { max-height: 448px; }
.scanner th { position: sticky; top: 0; z-index: 1; }
.scanner tr { cursor: pointer; }
.scanner .selected { background: #edf6ef; box-shadow: inset 3px 0 var(--green); }
.contract { padding: 0; border: none; color: var(--ink); background: none; font-weight: 670; }
.selected .contract { color: var(--green); }
td small { display: block; margin-top: 4px; font-size: 11px; }
.scanner td, .scanner th { padding: 10px 9px; }
.scanner tr > :first-child { padding-left: 20px; }
.scanner tr > :last-child { padding-right: 20px; }
.helper, .block-reason { padding: 13px 20px 16px; font-size: 12px; color: var(--muted); line-height: 1.7; }
.ticket { padding: 20px; display: grid; gap: 17px; container-type: inline-size; }
.ticket .arb-heading, .ticket .helper, .block-reason { padding: 0; }
.ticket .arb-heading { padding-bottom: 15px; border-bottom: 1px solid var(--line); }
.side { margin-left: 5px; font-size: 13px; }
.countdown svg { width: 15px; height: 15px; }
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.size-options { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.dynamic-multiple { display: flex; align-items: center; height: 39px; padding: 0 12px; background: #f0f6f2; color: var(--green); border-radius: 7px; }
.size-mode { display: flex; gap: 3px; border-radius: 7px; padding: 3px; background: #f0f3ef; justify-self: start; }
.size-mode button { border: 0; background: transparent; border-radius: 5px; padding: 5px 12px; font-size: 12px; color: var(--muted); }
.size-mode button[aria-pressed="true"] { background: white; color: var(--green); box-shadow: 0 1px 3px #12352a1a; font-weight: 650; }
.sizing { grid-template-columns: minmax(0, 0.85fr) minmax(160px, 1.15fr); margin-top: -5px; }
.leverage-info { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 12px; font-size: 12px; line-height: 1.7; color: var(--muted); margin-top: -7px; }
.leverage-info b { color: var(--green); }
.leverage-info .text-button { font-size: inherit; padding: 0; }
.cost-note { font-size: 12px; line-height: 1.6; color: var(--muted); margin-bottom: -9px; }
.size-line { color: var(--muted); line-height: 1.7; font-size: 12px; margin-top: -7px; }
.size-line b { color: var(--green); }
.size-line span { display: inline-block; }
.timeline { display: flex; align-items: center; justify-content: space-between; gap: 4px; background: #eff5ef; border-radius: 8px;
  padding: 14px 12px; font-size: 12px; font-variant-numeric: tabular-nums; color: #204939; }
.timeline div { display: grid; gap: 6px; }
.timeline small { color: #537365; font-size: 11px; }
.timeline svg { color: #7b9986; width: 12px; height: 12px; }
.projection { display: grid; gap: 9px; font-variant-numeric: tabular-nums; font-size: 13px; line-height: 1.5; }
.projection dt { color: var(--muted); }
.net { margin-top: 3px; border-top: 1px solid var(--line); padding-top: 12px; font-weight: 650; }
.net dd { font-size: 21px; }
.ticket .btn { min-height: 43px; }
.block-reason { color: #80521f; }
.sim-state, .sim-controls, .records-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; font-size: 13px; color: var(--muted); }
.sim-state b { color: var(--ink); }
.records { container-type: inline-size; }
.records .arb-heading { padding-block: 14px; }
.records-heading { padding: 13px 20px; justify-content: space-between; border-top: 1px solid var(--line); }
.records-heading h2 { color: var(--ink); }
.records-heading h2 small { margin-left: 10px; color: var(--muted); font-size: 12px; font-weight: 400; }
.records-heading select { font-size: 13px; padding: 4px; }
.records td, .records th { padding-block: 11px; }
.records tr > :not(:first-child,:last-child) { padding-inline: 9px; }
.record-actions { display: flex; gap: 12px; align-items: center; }
.record-actions button { font-size: 12px; }
.details td, .reason td { white-space: normal; font-size: 12px; line-height: 1.9; color: var(--muted); background: #f8faf8; overflow-wrap: anywhere; }
.details b { display: inline-block; min-width: 56px; color: var(--ink); }
.reason td { padding-block: 5px; color: #80521f; }
@container (max-width: 870px) {
  .record-actions { flex-direction: column; gap: 0; }
}
@container (max-width: 750px) {
  .records table, .records tbody, .details, .reason, .records td { display: block; }
  .records thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  .records tbody { border-top: 1px solid var(--line); }
  .sample { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); align-items: center; gap: 12px 4px; padding: 14px; }
  .records .sample > td { grid-column: span 4; padding: 0; white-space: normal; border: 0; overflow-wrap: anywhere; }
  .sample td:first-child { grid-column: span 5; }
  .sample td:first-child span { white-space: nowrap; }
  .sample td:nth-child(2) { grid-column: span 3; }
  .sample td:nth-child(2), .sample td:nth-child(5) { text-align: center; }
  .sample td:nth-child(3) { text-align: right; }
  .sample td:nth-child(4) { text-align: left; }
  .sample td[data-label]::before { display: block; content: attr(data-label); color: var(--muted); font-size: 11px; font-weight: 400; margin-bottom: 4px; }
  .sample td:last-child { grid-column: 1 / -1; }
  .record-actions { flex-direction: row; gap: 16px; justify-content: flex-end; }
}
@container (max-width: 660px) {
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); margin-inline: 14px; padding: 12px; }
  .metrics b { font-size: 17px; }
  .records-heading, .records .arb-heading { padding-inline: 14px; }
  .records-heading h2 small { display: block; margin-left: 0; }
  .records .arb-heading .sim-controls { margin-left: auto; }
}
@media (max-width: 1150px) {
  .simulation-grid { grid-template-columns: 1fr; }
  .ticket.automatic { order: -1; }
  .mode-hint { order: 1; flex-basis: 100%; }
  .scanner .table-scroll { max-height: 295px; }
  .timeline { justify-content: space-evenly; }
}
@container (max-width: 450px) {
  .plan-fields { grid-template-columns: 1fr; }
}
@media (max-width: 630px) {
  .clock { justify-items: start; }
  .page-heading { flex-wrap: wrap; }
  .arb-heading { padding: 15px; }
  .ticket { padding: 15px; gap: 14px; }
  .timeline { flex-wrap: wrap; font-size: 11px; padding: 10px 6px; }
  .timeline svg { width: 9px; }
  .contract-search, .selection-note { padding-inline: 15px; }
  .plan-settings { padding: 14px; }
  .plan-modes { order: 1; flex-basis: 100%; }
  .plan-modes button { flex: 1; padding-inline: 4px; gap: 3px; font-size: 12px; }
  .contract-search { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); }
  .scanner .table-scroll { max-height: 180px; }
  .scanner .table-scroll.rotating { max-height: min(340px, 45dvh); }
  .channels button { height: 36px; }
  .trade-tabs button { font-size: 13px; padding-inline: 10px; }
}
</style>
