<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import { leadSource, type LeadSource } from '../../shared/lead-portfolios.js'
import { leadSourceNames, portfolioDisplayName, type LeadPortfolio } from '../portfolios'
import { adjustmentPositionValuation, fetchMonitorHoldings, fetchOpeningActivity, fetchPositionAdjustmentActivity, fetchPositionAdjustmentFills,
  formatAdjustmentCount, formatNumber, formatPositionActivityPrice, formatTradeAmount, formatTradeTime, monitorDetailUrl,
  type MonitorHoldings, type OpeningActivity, type OpeningEvent, type PaperCopyFocus, type PositionAdjustment,
  type PositionAdjustmentActivity as AdjustmentActivity, type PositionAdjustmentFill, type PositionAdjustmentFilter } from '../trades'
import PositionAdjustmentActivity from './PositionAdjustmentActivity.vue'
import PositionAdjustmentHolding from './PositionAdjustmentHolding.vue'
import PositionActivityPnl from './PositionActivityPnl.vue'
import ScrollingTable from './ScrollingTable.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const tabs = [{ id: 'adjustment', label: '加减仓' }, { id: 'opening', label: '建仓' }, { id: 'all', label: '全部' }] as const
const props = defineProps<{ token: string; entries: LeadPortfolio[]; initialTab?: (typeof tabs)[number]['id'] }>()
const emit = defineEmits<{ paperCopy: [focus: PaperCopyFocus] }>()
const hasAdjustments = computed(() => props.entries.some(entry => leadSource(entry.id) === 'hyperliquid'))
const tab = ref<(typeof tabs)[number]['id']>(props.initialTab ?? (hasAdjustments.value ? 'adjustment' : 'all'))
const data = shallowRef<OpeningActivity>()
const adjustmentData = shallowRef<AdjustmentActivity>()
const source = ref<LeadSource | ''>('')
const minimum = ref(1)
const holdingOnly = ref(false)
const selected = ref('')
const holdings = shallowRef<MonitorHoldings[]>()
const holdingsError = ref('')
const matchingHoldings = computed(() => holdings.value?.flatMap(portfolio => portfolio.fresh
  ? portfolio.positions.filter(position => position.underlying === selected.value)
    .map(position => ({ ...position, portfolioId: portfolio.portfolioId, source: portfolio.source, checkedAt: portfolio.checkedAt }))
  : []) ?? [])
const holderCount = computed(() => new Set(matchingHoldings.value.map(row => row.portfolioId)).size)
const staleHoldings = computed(() => holdings.value?.filter(portfolio => !portfolio.fresh).length ?? 0)
const selectedAdjustment = shallowRef<PositionAdjustment>()
const selectedAdjustmentRow = computed(() => {
  const event = selectedAdjustment.value
  if (!event) return
  return adjustmentData.value?.events.find(row => row.id === event.id && row.portfolioId === event.portfolioId)
    ?? { ...event, currentPosition: undefined }
})
const selectedAdjustmentValuation = computed(() => selectedAdjustmentRow.value ? adjustmentPositionValuation(selectedAdjustmentRow.value) : null)
const adjustmentKind = ref<PositionAdjustmentFilter>('')
const adjustmentFills = shallowRef<PositionAdjustmentFill[]>()
const adjustmentGaps = computed(() => {
  const event = selectedAdjustment.value
  const portfolio = adjustmentData.value?.portfolios.find(row => row.id === event?.portfolioId)
  return portfolio?.gaps?.filter(gap => gap.symbol === event?.symbol) ?? []
})
const adjustmentTimeRange = computed(() => {
  const fills = adjustmentFills.value
  if (!fills?.length) return ''
  const first = formatTradeTime(fills[fills.length - 1].time)
  const last = formatTradeTime(fills[0].time)
  return first === last ? first : `${first} 至 ${last}`
})
const adjustmentDetailError = ref('')
const loading = ref(false)
const error = ref('')
const adjustmentError = ref('')
const names = computed(() => new Map(props.entries.map(entry => [entry.id, portfolioDisplayName(entry)])))
const sources = computed(() => [
  ...(data.value?.portfolios ?? []),
  ...(tab.value === 'all' ? adjustmentData.value?.portfolios ?? [] : []),
].filter(row => !source.value || row.source === source.value))
const incomplete = computed(() => [...new Set(sources.value.filter(row => row.incomplete).map(row => row.id))])
const truncated = computed(() => sources.value.some(row => row.truncated))
const filtersActive = computed(() => Boolean(source.value) || minimum.value > 1 || (tab.value === 'opening' && holdingOnly.value))
const activityWindow = computed(() => data.value ?? (tab.value === 'all' ? adjustmentData.value : undefined))
const activityPageSize = 150
const activityLimit = ref(activityPageSize)
const adjustmentLimit = ref(activityPageSize)

interface AssetOpenings {
  underlying: string
  long: number
  short: number
  portfolios: Set<string>
  events: OpeningEvent[]
}

const groups = computed(() => {
  const byAsset = new Map<string, AssetOpenings>()
  const events = data.value?.events.filter(event => !source.value || event.source === source.value) ?? []
  events.sort((a, b) => b.time - a.time)
  for (const event of events) {
    const { underlying, portfolioId } = event
    const group = byAsset.get(underlying) ?? { underlying, long: 0, short: 0, portfolios: new Set(), events: [] }
    if (event.side === 'LONG') group.long++
    else group.short++
    group.portfolios.add(portfolioId)
    group.events.push(event)
    byAsset.set(underlying, group)
  }
  return byAsset
})
const ranked = computed(() => [...groups.value.values()].filter(group => group.events.length >= minimum.value
    && (!holdingOnly.value || group.events.some(event => event.holding)))
  .map(group => ({ ...group, latest: group.events[0], held: group.events.filter(event => event.holding).length }))
  .sort((a, b) => b.events.length - a.events.length || b.latest.time - a.latest.time || a.underlying.localeCompare(b.underlying)))
const openingCount = computed(() => ranked.value.reduce((total, group) => total + group.events.length, 0))
const holdingCount = computed(() => ranked.value.reduce((total, group) => total + group.held, 0))
const details = computed(() => groups.value.get(selected.value)?.events ?? [])
const openingDirection = (event: OpeningEvent) => (event.reversal ? '反手' : '') + (event.side === 'LONG' ? '开多' : '开空')

function adjustmentNotional(event: PositionAdjustment) {
  const added = event.added?.notional
  const reduced = event.reduced?.notional
  return added == null && reduced == null ? null : (added ?? 0) + (reduced ?? 0)
}

const activity = computed(() => {
  const rows = [
    ...(data.value?.events ?? []).map(event => ({ ...event, kind: 'opening' as const, valuation: event.holding })),
    ...(adjustmentData.value?.events ?? []).map(event => ({ ...event, kind: 'adjustment' as const, time: event.endedAt,
      notional: adjustmentNotional(event), valuation: adjustmentPositionValuation(event) })),
  ].filter(row => !source.value || row.source === source.value)
  const count = new Map<string, number>()
  for (const row of rows) {
    const changes = row.kind === 'opening' ? 1 : (row.added?.fillCount ?? 0) + (row.reduced?.fillCount ?? 0)
    count.set(row.underlying, (count.get(row.underlying) ?? 0) + changes)
  }
  return rows.filter(row => (count.get(row.underlying) ?? 0) >= minimum.value).sort((a, b) => b.time - a.time)
})
const restored = computed(() => tab.value === 'all'
  ? activity.value.filter(row => row.kind === 'opening' && row.recovered).length
  : ranked.value.reduce((total, group) => total + group.events.filter(row => row.recovered).length, 0))
const shortTime = (time: number) => formatTradeTime(time).slice(5, 16)
const measured = (value: number | null, unit: string) => value == null ? '—' : `${formatNumber(value)} ${unit}`.trimEnd()
const portfolioName = (id: string) => names.value.get(id) ?? portfolioDisplayName({ id, name: '' })

function resetFilters() {
  source.value = ''
  minimum.value = 1
  holdingOnly.value = false
}

watch(selected, (asset, _previous, onCleanup) => {
  holdings.value = undefined
  holdingsError.value = ''
  if (!asset) return
  const controller = new AbortController()
  const { signal } = controller
  let fetching = false
  async function refreshHoldings() {
    if (fetching || document.hidden) return
    fetching = true
    try {
      const result = await fetchMonitorHoldings(props.token, signal)
      if (!signal.aborted) {
        holdings.value = result
        holdingsError.value = ''
      }
    } catch (cause) {
      if (!signal.aborted) {
        holdings.value = undefined
        holdingsError.value = cause instanceof Error ? cause.message : '暂时无法读取当前持仓。'
      }
    } finally { fetching = false }
  }
  void refreshHoldings()
  const interval = window.setInterval(refreshHoldings, 15_000)
  document.addEventListener('visibilitychange', refreshHoldings)
  onCleanup(() => {
    controller.abort()
    window.clearInterval(interval)
    document.removeEventListener('visibilitychange', refreshHoldings)
  })
})

function openSimulation(event: OpeningEvent) {
  emit('paperCopy', { portfolioId: event.portfolioId, symbol: event.symbol, eventId: event.id,
    time: event.time, action: 'open' })
}

function openAdditionSimulation(adjustment: PositionAdjustment, fill: PositionAdjustmentFill) {
  emit('paperCopy', { portfolioId: adjustment.portfolioId, symbol: adjustment.symbol, eventId: fill.id,
    time: fill.time, action: 'add' })
}

const fillLabels = { add: '加仓', reduce: '减仓', close: '平仓' } as const
let adjustmentDetailsRequest: AbortController | undefined

function closeAdjustmentDetails() {
  adjustmentDetailsRequest?.abort()
  selectedAdjustment.value = undefined
  adjustmentFills.value = undefined
  adjustmentDetailError.value = ''
}

async function openAdjustmentDetails(row: PositionAdjustment, kind: PositionAdjustmentFilter = '') {
  adjustmentDetailsRequest?.abort()
  selectedAdjustment.value = row
  adjustmentKind.value = kind
  adjustmentLimit.value = activityPageSize
  adjustmentFills.value = undefined
  adjustmentDetailError.value = ''
  const current = new AbortController()
  adjustmentDetailsRequest = current
  try {
    const result = await fetchPositionAdjustmentFills(props.token, row.portfolioId, row.id, current.signal, kind, adjustmentData.value?.endTime)
    if (!current.signal.aborted) adjustmentFills.value = result
  } catch (cause) {
    if (!current.signal.aborted) adjustmentDetailError.value = cause instanceof Error ? cause.message : '暂时无法读取加减仓成交明细。'
  } finally {
    if (adjustmentDetailsRequest === current) adjustmentDetailsRequest = undefined
  }
}

function navigateTabs(event: KeyboardEvent) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const index = tabs.findIndex(item => item.id === tab.value)
  const offset = event.key === 'ArrowLeft' ? -1 : 1
  const next = event.key === 'Home' ? tabs[0].id : event.key === 'End' ? tabs[tabs.length - 1].id
    : tabs[(index + offset + tabs.length) % tabs.length].id
  tab.value = next
  const list = event.currentTarget as HTMLElement
  list.querySelector<HTMLButtonElement>('#position-activity-' + next)?.focus()
}

let request: AbortController | undefined
let timer: number | undefined
async function refresh() {
  if (tab.value === 'adjustment' || request || document.hidden) return
  const current = new AbortController()
  const { signal } = current
  request = current
  loading.value = true
  try {
    await Promise.all([
      fetchOpeningActivity(props.token, signal).then(result => {
        if (signal.aborted) return
        data.value = result
        error.value = ''
      }, cause => {
        if (!signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取建仓记录。'
      }),
      tab.value === 'all' && hasAdjustments.value ? fetchPositionAdjustmentActivity(props.token, signal).then(result => {
        if (signal.aborted) return
        adjustmentData.value = result
        adjustmentError.value = ''
      }, cause => {
        if (!signal.aborted) adjustmentError.value = cause instanceof Error ? cause.message : '暂时无法读取加减仓记录。'
      }) : undefined,
    ])
  } finally {
    if (request === current) {
      request = undefined
      loading.value = false
    }
  }
}

watch(tab, () => {
  request?.abort()
  request = undefined
  loading.value = false
  selected.value = ''
  closeAdjustmentDetails()
  void refresh()
})
watch([tab, source, minimum], () => { activityLimit.value = activityPageSize })

onMounted(() => {
  void refresh()
  timer = window.setInterval(refresh, 15_000)
  document.addEventListener('visibilitychange', refresh)
})
onUnmounted(() => {
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
  request?.abort()
  adjustmentDetailsRequest?.abort()
})
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>持仓异动</h1>
      <p>按当前监控名单汇总最近 24 小时的建仓与加减仓。</p>
    </div>
  </header>

  <section class="panel ledger-card" aria-label="持仓异动记录">
    <div class="ledger-heading ledger-tab-header">
      <div class="ledger-tabs" role="tablist" aria-label="异动类型" @keydown="navigateTabs">
        <button v-for="item in tabs" :id="'position-activity-' + item.id" :key="item.id" type="button" role="tab"
          :aria-selected="tab === item.id" :aria-controls="tab === item.id ? 'position-activity-panel-' + item.id : undefined"
          :tabindex="tab === item.id ? 0 : -1" @click="tab = item.id">{{ item.label }}</button>
      </div>
    </div>
    <div v-if="tab !== 'adjustment'" :id="'position-activity-panel-' + tab" role="tabpanel"
      :aria-labelledby="'position-activity-' + tab" :aria-busy="loading">
      <div class="opening-toolbar">
        <div class="opening-filters">
          <label class="field">
            监控来源
            <select v-model="source">
              <option value="">全部来源</option>
              <option v-for="(name, id) in leadSourceNames" :key="id" :value="id">{{ name }}</option>
            </select>
          </label>
          <label class="field">
            {{ tab === 'all' ? '同标的异动次数' : '建仓次数' }}
            <select v-model.number="minimum">
              <option :value="1">全部</option>
              <option :value="2">至少 2 次</option>
              <option :value="3">至少 3 次</option>
            </select>
          </label>
          <label v-if="tab === 'opening'" class="holding-filter"><input v-model="holdingOnly" type="checkbox">仅看仍持有的标的</label>
        </div>
        <div class="opening-status">
          <p v-if="activityWindow" class="opening-window">
            <template v-if="tab === 'all'">{{ activity.length }} 条异动</template>
            <template v-else>{{ ranked.length }} 个标的 · {{ openingCount }} 次建仓 · {{ holdingCount }} 笔仍持有</template> ·
            {{ shortTime(activityWindow.startTime) }} 至 {{ shortTime(activityWindow.endTime) }}（北京时间）<br>
            {{ tab === 'all' ? '建仓按次统计，Hyperliquid 加减仓按成交笔数统计，减仓含平仓。' : '反手按新方向计一次。点击标的可对照监控名单的全部持仓。' }}
          </p>
          <button type="button" class="btn small" :disabled="loading" @click="refresh"><Refresh aria-hidden="true" />刷新</button>
        </div>
      </div>
      <p v-if="error" class="notice warning" role="status">建仓记录：{{ error }}<span v-if="data"> 当前显示上次读取的结果。</span></p>
      <p v-if="tab === 'all' && adjustmentError" class="notice warning" role="status">
        加减仓记录：{{ adjustmentError }}<span v-if="adjustmentData"> 当前显示上次读取的结果。</span>
      </p>
      <p v-if="incomplete.length" class="notice warning" role="status">
        {{ incomplete.slice(0, 3).map(portfolioName).join('、') }}{{ incomplete.length > 3 ? ' 等 ' + incomplete.length + ' 个组合' : '' }}{{ truncated ? '的部分早期成交明细缺失。' : '的成交记录可能不完整。' }}
        <template v-if="restored">已补回 {{ restored }} 次建仓，补回的开仓规模仅计可核实的首笔成交。</template>
        <template v-if="truncated && tab === 'all'">部分早期成交缺少订单号。</template>
      </p>
      <ScrollingTable v-if="tab === 'all' && activity.length" label="按发生时间排序的全部异动"
        :has-more="activityLimit < activity.length" :reset-key="source + ':' + minimum" @more="activityLimit += activityPageSize">
        <table class="opening-table activity-table">
          <thead><tr>
            <th scope="col">合约</th><th scope="col">组合</th><th scope="col">异动</th>
            <th scope="col" class="numeric">披露成交额</th>
            <th scope="col" class="numeric">当前总仓位</th>
            <th scope="col" class="numeric">当前成本价</th>
            <th scope="col" class="numeric">当前浮盈亏</th>
            <th scope="col" class="numeric" aria-sort="descending">发生时间（北京时间）</th>
            <th scope="col">操作</th>
          </tr></thead>
          <tbody>
            <tr v-for="row in activity.slice(0, activityLimit)" :key="row.kind + ':' + row.portfolioId + ':' + row.id">
              <th scope="row">{{ row.symbol }}</th>
              <td>{{ portfolioName(row.portfolioId) }}<small>{{ leadSourceNames[row.source] }}</small></td>
              <td>
                <span class="direction" :class="row.side === 'LONG' ? 'long' : 'short'">
                  {{ row.kind === 'opening' ? openingDirection(row) : (row.side === 'LONG' ? '多仓' : '空仓') }}
                </span>
                <small v-if="row.kind === 'adjustment'">
                  <span v-if="row.added">加仓 {{ row.added.fillCount }} 笔</span>
                  <span v-if="row.added && row.reduced"> · </span>
                  <span v-if="row.reduced">减仓 {{ row.reduced.fillCount }} 笔</span>
                </small>
              </td>
              <td class="numeric">{{ measured(row.notional, row.notionalAsset) }}
                <small v-if="row.kind === 'opening' && row.recovered">{{ row.recovered === 'signal' ? '仅首笔' : '仅确认建仓时间' }}</small>
              </td>
              <td class="numeric">
                <PositionAdjustmentHolding v-if="row.kind === 'adjustment'" :adjustment="row" />
                <template v-else-if="row.holding">
                  <strong>{{ row.side === 'LONG' ? '多' : '空' }} {{ measured(row.holding.quantity, row.quantityUnit) }}</strong>
                  <small :title="formatTradeTime(row.holding.sampledAt) + '（北京时间）'">
                    截至 {{ formatTradeTime(row.holding.sampledAt).slice(5, 19) }}
                  </small>
                </template>
                <span v-else class="muted">{{ row.closed ? '已平仓' : '待确认' }}</span>
              </td>
              <td class="numeric">{{ formatPositionActivityPrice(row.valuation) }}</td>
              <td class="numeric"><PositionActivityPnl :position="row.valuation" :estimated="row.source === 'binance'" /></td>
              <td class="numeric time-cell">{{ formatTradeTime(row.time) }}</td>
              <td>
                <button v-if="row.kind === 'adjustment'" type="button" class="text-button" aria-haspopup="dialog"
                  :aria-label="'查看 ' + portfolioName(row.portfolioId) + ' ' + row.symbol + ' ' + shortTime(row.time) + ' 成交明细'"
                  @click="openAdjustmentDetails(row)">成交明细</button>
                <button v-else-if="row.recovered !== 'position'" type="button" class="text-button"
                  :aria-label="'查看 ' + portfolioName(row.portfolioId) + ' ' + row.symbol + ' ' + shortTime(row.time) + ' 的模拟'"
                  @click="openSimulation(row)">查看模拟</button>
              </td>
            </tr>
          </tbody>
        </table>
      </ScrollingTable>
      <ScrollingTable v-else-if="tab === 'opening' && ranked.length" label="按建仓次数排序的标的">
        <table class="opening-table opening-overview">
          <thead>
            <tr>
              <th scope="col">标的</th>
              <th scope="col" class="numeric" aria-sort="descending">建仓次数</th>
              <th scope="col" class="numeric">开多 / 开空</th>
              <th scope="col">最近建仓组合</th>
              <th scope="col">方向</th>
              <th scope="col" class="numeric">该笔当前仓位</th>
              <th scope="col" class="numeric">当前成本价</th>
              <th scope="col" class="numeric">当前浮盈亏</th>
              <th scope="col" class="numeric">最近建仓时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in ranked" :key="row.underlying">
              <td>
                <button type="button" class="text-button opening-symbol" aria-haspopup="dialog"
                  :aria-label="'查看 ' + row.underlying + ' 建仓明细'" @click="selected = row.underlying">{{ row.underlying }}</button>
              </td>
              <td class="numeric"><strong>{{ row.events.length }}</strong><small>{{ row.portfolios.size }} 个组合</small></td>
              <td class="numeric"><span class="gain">{{ row.long }}</span> <span class="muted">/</span> <span class="loss">{{ row.short }}</span></td>
              <td class="latest-portfolio">{{ portfolioName(row.latest.portfolioId) }}
                <small>{{ leadSourceNames[row.latest.source] }} · {{ row.latest.symbol }}</small>
              </td>
              <td><span class="direction" :class="row.latest.side === 'LONG' ? 'long' : 'short'">{{ openingDirection(row.latest) }}</span></td>
              <td class="numeric">
                <strong v-if="row.latest.holding" :title="'同步于 ' + formatTradeTime(row.latest.holding.sampledAt)">
                  {{ measured(row.latest.holding.quantity, row.latest.quantityUnit) }}
                </strong>
                <span v-else class="muted">{{ row.latest.closed ? '已平仓' : '待确认' }}</span>
                <small v-if="row.held > (row.latest.holding ? 1 : 0)">{{ row.held }} 笔仍持有</small>
              </td>
              <td class="numeric">{{ formatPositionActivityPrice(row.latest.holding) }}</td>
              <td class="numeric"><PositionActivityPnl :position="row.latest.holding" :estimated="row.latest.source === 'binance'" /></td>
              <td class="numeric time-cell">{{ formatTradeTime(row.latest.time).slice(5) }}
                <small v-if="row.latest.recovered">{{ row.latest.recovered === 'signal' ? '成交信号补回' : '持仓历史确认' }}</small>
              </td>
            </tr>
          </tbody>
        </table>
      </ScrollingTable>
      <div v-else-if="activityWindow || (!error && (tab !== 'all' || !adjustmentError))" class="empty-state">
        <strong v-if="!activityWindow || loading" role="status">正在读取异动记录…</strong>
        <template v-else-if="filtersActive">
          <strong role="status">没有符合当前筛选条件的{{ tab === 'all' ? '异动' : '建仓' }}</strong>
          <button type="button" class="text-button" @click="resetFilters">重置筛选</button>
        </template>
        <strong v-else-if="!entries.length" role="status">暂无监控组合</strong>
        <strong v-else-if="error || (tab === 'all' && adjustmentError)" role="status">部分异动暂未加载</strong>
        <strong v-else role="status">最近 24 小时暂无已记录的{{ tab === 'all' ? '异动' : '建仓' }}</strong>
      </div>
    </div>
    <div v-else id="position-activity-panel-adjustment" role="tabpanel" aria-labelledby="position-activity-adjustment">
      <PositionAdjustmentActivity v-model="adjustmentData" :entries="entries" :token="token" @details="openAdjustmentDetails" />
    </div>
  </section>

  <WorkspaceDialog v-if="selected" class="opening-dialog" :title="selected + ' · 建仓明细'" @close="selected = ''">
    <h3>最近 24 小时建仓 · {{ details.length }} 次</h3>
    <p v-if="error && details.length" class="notice warning" role="status">当前显示上次读取的仓位和盈亏。</p>
    <ScrollingTable v-if="details.length" :label="selected + ' 建仓明细（北京时间）'">
      <table class="opening-detail-table">
        <thead>
          <tr>
            <th scope="col">组合 / 合约</th>
            <th scope="col">方向</th>
            <th scope="col" class="numeric">开仓规模</th>
            <th scope="col" class="numeric">当前仓位</th>
            <th scope="col" class="numeric">当前成本价</th>
            <th scope="col" class="numeric">当前浮盈亏</th>
            <th scope="col" class="numeric">建仓时间（北京时间）</th>
            <th scope="col">模拟</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="event in details" :key="event.portfolioId + ':' + event.id">
            <td>
              <a class="trader-link" :href="monitorDetailUrl(event.portfolioId)" target="_blank" rel="noopener noreferrer">
                {{ portfolioName(event.portfolioId) }}
              </a>
              <small>{{ leadSourceNames[event.source] }} · {{ event.symbol }}</small>
            </td>
            <td><span class="direction" :class="event.side === 'LONG' ? 'long' : 'short'">{{ openingDirection(event) }}</span></td>
            <td class="numeric">
              <strong v-if="event.quantity != null">{{ measured(event.quantity, event.quantityUnit) }}</strong>
              <span v-else class="muted">未披露</span>
              <small v-if="event.notional != null">成交额 {{ measured(event.notional, event.notionalAsset) }}</small>
              <small v-if="event.recovered">{{ event.recovered === 'signal' ? '补回记录，仅含首笔' : '持仓历史确认时间' }}</small>
            </td>
            <td class="numeric" :title="event.holding ? '仓位同步于 ' + formatTradeTime(event.holding.sampledAt) : undefined">
              <strong v-if="event.holding">{{ measured(event.holding.quantity, event.quantityUnit) }}</strong>
              <span v-else class="muted">{{ event.closed ? '已平仓' : '待确认' }}</span>
            </td>
            <td class="numeric">{{ formatPositionActivityPrice(event.holding) }}</td>
            <td class="numeric"><PositionActivityPnl :position="event.holding" :estimated="event.source === 'binance'" /></td>
            <td class="numeric time-cell">{{ formatTradeTime(event.time) }}</td>
            <td><button v-if="event.recovered !== 'position'" type="button" class="text-button" @click="openSimulation(event)">查看模拟</button>
              <span v-else class="muted">—</span></td>
          </tr>
        </tbody>
      </table>
    </ScrollingTable>
    <p v-else class="muted footnote">最近 24 小时暂无这个币种的建仓记录。</p>
    <h3>全名单当前持仓<template v-if="matchingHoldings.length"> · {{ holderCount }} 个组合，{{ matchingHoldings.length }} 个仓位</template>
      <span class="muted">含更早建仓，按合约分别列出</span>
    </h3>
    <p v-if="holdingsError" class="notice warning" role="status">{{ holdingsError }}</p>
    <p v-else-if="!holdings" class="muted footnote" role="status">正在核对当前持仓…</p>
    <ScrollingTable v-else-if="matchingHoldings.length" class="holding-comparison" :label="selected + ' 全名单当前持仓'">
      <table class="other-holdings">
        <thead><tr>
          <th scope="col">组合</th><th scope="col">合约</th><th scope="col">方向</th>
          <th scope="col" class="numeric">当前仓位</th><th scope="col" class="numeric">当前成本价</th>
          <th scope="col" class="numeric">同步时间（北京时间）</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in matchingHoldings" :key="row.id">
            <td>{{ portfolioName(row.portfolioId) }}</td>
            <td>{{ row.symbol }}<small>{{ leadSourceNames[row.source] }}</small></td>
            <td><span v-if="row.side" class="direction" :class="row.side === 'LONG' ? 'long' : 'short'">
              {{ row.side === 'LONG' ? '多仓' : '空仓' }}
            </span><span v-else>—</span></td>
            <td class="numeric"><strong>{{ measured(row.quantity, row.unit) }}</strong></td>
            <td class="numeric">{{ formatNumber(row.entry) }}</td>
            <td class="numeric time-cell">{{ row.checkedAt ? formatTradeTime(row.checkedAt) : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </ScrollingTable>
    <p v-else class="muted footnote">暂无已确认的当前持仓。</p>
    <p v-if="staleHoldings" class="muted footnote">{{ staleHoldings }} 个组合持仓待更新，未列入对照。</p>
  </WorkspaceDialog>

  <WorkspaceDialog v-if="selectedAdjustment && selectedAdjustmentRow" class="adjustment-detail"
    :title="portfolioName(selectedAdjustment.portfolioId) + ' · ' + selectedAdjustment.symbol + ' 成交明细'" @close="closeAdjustmentDetails">
    <p class="adjustment-detail-summary">
      {{ selectedAdjustment.side === 'LONG' ? '多仓' : '空仓' }}
      <template v-if="adjustmentTimeRange"> · {{ adjustmentTimeRange }}（北京时间）</template>
      <br>
      <template v-if="adjustmentKind !== 'reduced' && selectedAdjustment.added">加仓 {{ formatAdjustmentCount(selectedAdjustment.added) }}</template>
      <template v-if="!adjustmentKind && selectedAdjustment.added && selectedAdjustment.reduced">　</template>
      <template v-if="adjustmentKind !== 'added' && selectedAdjustment.reduced">减仓 {{ formatAdjustmentCount(selectedAdjustment.reduced) }}</template>
    </p>
    <p v-if="adjustmentGaps.length" class="notice warning" role="status">
      该合约有 {{ adjustmentGaps.length }} 处仓位不连续，以下时段可能缺少成交。
      <span v-for="(gap, index) in adjustmentGaps" :key="index"><br>{{ formatTradeTime(gap.previousAt) }} 至 {{ formatTradeTime(gap.nextAt) }}</span>
    </p>
    <dl class="adjustment-detail-position">
      <div>
        <dt class="muted">当前总仓位</dt>
        <dd><PositionAdjustmentHolding :adjustment="selectedAdjustmentRow" /></dd>
      </div>
      <div>
        <dt class="muted">当前成本价</dt>
        <dd>{{ formatPositionActivityPrice(selectedAdjustmentValuation) }}</dd>
      </div>
      <div>
        <dt class="muted">当前浮盈亏</dt>
        <dd><PositionActivityPnl :position="selectedAdjustmentValuation" /></dd>
      </div>
    </dl>
    <p v-if="adjustmentDetailError" class="notice warning" role="alert">
      {{ adjustmentDetailError }} <button type="button" class="text-button" @click="openAdjustmentDetails(selectedAdjustment, adjustmentKind)">重试</button>
    </p>
    <ScrollingTable v-else-if="adjustmentFills?.length" label="按成交时间倒序排列的逐笔成交"
      :has-more="adjustmentLimit < adjustmentFills.length" @more="adjustmentLimit += activityPageSize">
      <table>
        <thead><tr>
          <th scope="col" aria-sort="descending">成交时间（北京时间）↓</th>
          <th scope="col">操作</th>
          <th scope="col" class="numeric">数量</th>
          <th scope="col" class="numeric">成交价</th>
          <th scope="col" class="numeric">成交额</th>
          <th scope="col" class="numeric">订单号</th>
          <th scope="col">模拟</th>
        </tr></thead>
        <tbody>
          <tr v-for="fill in adjustmentFills.slice(0, adjustmentLimit)" :key="fill.id">
            <td class="time-cell">{{ formatTradeTime(fill.time) }}</td>
            <td>{{ fillLabels[fill.action] }}</td>
            <td class="numeric">{{ formatNumber(fill.quantity) }} {{ selectedAdjustment.quantityUnit }}</td>
            <td class="numeric">{{ formatNumber(fill.price) }}</td>
            <td class="numeric">{{ formatTradeAmount(fill.notional) }} {{ selectedAdjustment.notionalAsset }}</td>
            <td class="numeric time-cell">{{ fill.orderId ?? '—' }}</td>
            <td>
              <button v-if="fill.action === 'add'" type="button" class="text-button"
                :aria-label="'查看 ' + shortTime(fill.time) + ' 这笔加仓的模拟'"
                @click="openAdditionSimulation(selectedAdjustment, fill)">查看模拟</button>
            </td>
          </tr>
        </tbody>
      </table>
    </ScrollingTable>
    <p v-else class="empty-state" role="status">{{ adjustmentFills ? '暂无成交明细' : '正在读取成交明细…' }}</p>
  </WorkspaceDialog>
</template>

<style scoped>
.opening-toolbar { display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 12px 20px; padding: 14px 22px; }
.opening-filters { display: flex; flex-wrap: wrap; gap: 10px; }
.opening-filters select { min-width: 106px; height: 34px; }
.holding-filter { display: flex; align-items: center; align-self: end; height: 34px; gap: 5px; color: var(--green); font-size: 13px; }
.holding-filter input { accent-color: var(--green); }
.opening-window { color: var(--muted); font-size: 12px; line-height: 1.5; font-variant-numeric: tabular-nums; }
.opening-status { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px 16px; }
.ledger-tab-header { padding-block: 0; }
.opening-table td { padding-block: 7px; }
.opening-overview small, .other-holdings small { display: block; margin-top: 3px; font-size: 11px; }
.latest-portfolio { max-width: 220px; white-space: normal; overflow-wrap: anywhere; }
.latest-portfolio small { white-space: nowrap; }
.activity-table th[scope='row'] { font-weight: 650; background: transparent; border-bottom: 1px solid var(--line); }
.activity-table small { display: block; color: var(--muted); }
.activity-table .text-button, .opening-detail-table .text-button { white-space: nowrap; }
.opening-symbol { font-size: 14px; }
.opening-dialog { width: min(1080px, calc(100vw - 24px)); }
.opening-dialog h3 { margin: 16px 0 10px; font-size: 14px; }
.opening-dialog h3 span { margin-left: 6px; font-size: 12px; font-weight: 400; }
.opening-dialog :deep(.scrolling-table) { max-height: min(34vh, 24rem); }
.opening-dialog .holding-comparison { max-height: min(47vh, 25rem); }
.other-holdings :is(td, th) { padding: 9px 8px; }
.adjustment-detail { width: min(850px, calc(100vw - 24px)); }
.adjustment-detail-summary { padding-block: 2px 12px; color: var(--muted); font-size: 13px; }
.adjustment-detail-position { display: flex; flex-wrap: wrap; gap: 12px 24px; margin: 0 0 12px; font-size: 13px; }
.adjustment-detail-position dd { margin: 4px 0 0; }
.adjustment-detail :deep(.scrolling-table) { max-height: min(62vh, 30rem); }
.adjustment-detail td { padding-block: 8px; }
.opening-dialog :deep(.scrolling-table-content) { width: 100%; }
.opening-detail-table { table-layout: fixed; min-width: 850px; }
.opening-detail-table :is(td, th) { white-space: normal; overflow-wrap: anywhere; padding-inline: 8px; }
.opening-detail-table :is(td, th):first-child { width: 17%; }
.opening-detail-table :is(td, th):nth-child(2) { width: 86px; }
.opening-detail-table :is(td, th):nth-child(3) { width: 15%; }
.opening-detail-table :is(td, th):nth-child(6) { width: 16%; }
.opening-detail-table :is(td, th):nth-last-child(2) { width: 153px; }
.opening-detail-table :is(td, th):last-child { width: 72px; }
.opening-detail-table a { font-weight: 600; }
.opening-detail-table small { display: block; margin-top: 3px; color: var(--muted); }
.opening-detail-table .direction { white-space: nowrap; }
@media (max-width: 1400px) {
  .opening-overview :is(td, th) { padding-inline: 8px; }
  .opening-overview :is(td, th):first-child { padding-inline-start: 14px; }
  .opening-overview :is(td, th):last-child { padding-inline-end: 14px; }
}
@media (min-width: 601px) {
  .activity-table :is(td, th):not(:first-child) { padding-inline-start: 11px; }
  .activity-table :is(td, th):not(:last-child) { padding-inline-end: 11px; }
}
@media (max-width: 600px) {
  .ledger-tab-header { padding-inline: 12px; }
  .opening-toolbar { padding-inline: 12px; }
  .opening-table :is(td, th) { padding-inline: 6px; }
  .opening-table :is(td, th):first-child { padding-inline-start: 12px; }
  .opening-table :is(td, th):last-child { padding-inline-end: 12px; }
}
</style>
