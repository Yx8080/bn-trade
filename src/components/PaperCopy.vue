<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { ArrowDown, ArrowRight, ArrowUp, Refresh } from '@element-plus/icons-vue'
import { leadSourceNames, portfolioDisplayId, portfolioDisplayName, type MonitorPortfolio } from '../portfolios'
import { fetchPaperCopy, formatNumber, formatPnlAmount, formatPnlPrice, formatTradeTime, type PaperCopyFocus, type PaperCopyPositionRow, type PaperCopyReport } from '../trades'

const PaperCopyDetails = defineAsyncComponent(() => import('./PaperCopyDetails.vue'))

const props = defineProps<{ token: string; entries: MonitorPortfolio[]; focus?: PaperCopyFocus }>()
const emit = defineEmits<{ manage: []; clearFocus: []; news: [symbol: string] }>()

const report = shallowRef<PaperCopyReport>()
const loading = ref(false)
const error = ref('')
const heading = ref<HTMLElement>()
const ledger = ref<HTMLElement>()
const inspecting = shallowRef<PaperCopyPositionRow>()
const positionFilter = ref<'all' | 'carry' | PaperCopyPositionRow['state']>('all')
const positionPage = ref(0)
const pageSize = 25
const selected = ref(props.focus?.portfolioId ?? '')
const days = ref(1)
const minimum = ref(5)
type PortfolioSummary = PaperCopyReport['portfolios'][number]
const columns = [
  { key: 'closedCount', label: '已平仓' },
  { key: 'winRate', label: '胜率' },
  { key: 'payoffRatio', label: '盈亏比' },
  { key: 'net', label: '已平仓净盈亏（USD）' },
] as const
type SortKey = (typeof columns)[number]['key']
const sort = ref<SortKey>('net')
const ascending = ref(false)
const actionNames = { open: '开仓', add: '加仓', reduce: '减仓', close: '平仓', increase: '增仓', decrease: '减仓' } as const
const actionStatuses = { filled: '已模拟', skipped: '已跳过', pending: '待模拟' } as const
const positionStatuses = { all: '全部', closed: '已平仓', open: '持仓中', interrupted: '已中断', carry: '窗口前开仓仍持有' } as const
const sourceStatuses = { ready: '采集正常', waiting: '待核验采集', stale: '采集已过期', incomplete: '采集不完整' } as const
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const feePercent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 4 })
const multiple = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

const names = computed(() => {
  const entries = new Map(report.value?.portfolios.map(row => [row.portfolioId, row.name === row.portfolioId ? '' : row.name]))
  for (const entry of props.entries) entries.set(entry.id, entry.name || entries.get(entry.id) || '')
  return entries
})
const portfolioName = (id: string) => portfolioDisplayName({ id, name: names.value.get(id) ?? '' })
const tone = (amount: number | null) => (amount ?? 0) > 0 ? 'gain' : (amount ?? 0) < 0 ? 'loss' : ''
function compare(a: PortfolioSummary, b: PortfolioSummary) {
  const left = a[sort.value]
  const right = b[sort.value]
  if (left == null || right == null) {
    if (left != null) return -1
    if (right != null) return 1
  } else if (left !== right) {
    return ascending.value ? left - right : right - left
  }
  return b.closedCount - a.closedCount || portfolioName(a.portfolioId).localeCompare(portfolioName(b.portfolioId), 'zh-CN')
}

function holdReason(row: PortfolioSummary, start: number) {
  if (!row.active) return '已移除监控'
  if (row.coverage.state !== 'ready') return sourceStatuses[row.coverage.state]
  if (row.gapCount || row.interruptedCount) return '窗口内存在断档'
  if (row.since == null || row.since > start || row.coverage.since == null || row.coverage.since > start) return '观察覆盖不足'
  if (row.pendingCount) return '有待模拟的信号'
  if (!row.closedCount) return '等待完整平仓'
  return row.closedCount < minimum.value ? '平仓样本不足' : ''
}

const comparison = computed(() => {
  const snapshot = report.value
  if (!snapshot) return { ranked: 0, rows: [] }
  const rows = snapshot.portfolios.map(portfolio => ({ portfolio, reason: holdReason(portfolio, snapshot.window.start) }))
  const comparable = rows.filter(row => !row.reason).sort((a, b) => compare(a.portfolio, b.portfolio))
  const observing = rows.filter(row => row.reason)
  return { ranked: comparable.length, rows: [...comparable, ...observing] }
})
const detailsReady = computed(() => report.value?.detailPortfolioId === selected.value && report.value?.window.days === days.value)
const positions = computed(() => detailsReady.value ? report.value?.positions ?? [] : [])
const inspected = computed(() => inspecting.value && (positions.value.find(p => p.id === inspecting.value?.id) ?? inspecting.value))
const selection = computed(() => report.value?.portfolios.find(p => p.portfolioId === selected.value))
function positionStatus(p: PaperCopyPositionRow) {
  return p.state === 'open' && p.openedAt < (report.value?.window.start ?? 0) ? 'carry' : p.state
}
const positionGroups = computed(() => {
  const groups: Record<keyof typeof positionStatuses, PaperCopyPositionRow[]> = {
    all: positions.value, closed: [], open: [], interrupted: [], carry: [],
  }
  for (const p of positions.value) groups[positionStatus(p)].push(p)
  groups.closed.sort((a, b) => b.net - a.net)
  return groups
})
const filtered = computed(() => positionGroups.value[positionFilter.value])
const lastPage = computed(() => Math.max(0, Math.ceil(filtered.value.length / pageSize) - 1))
const pagePositions = computed(() => filtered.value.slice(positionPage.value * pageSize, (positionPage.value + 1) * pageSize))
watch([selected, days, positionFilter], () => { positionPage.value = 0 })
watch(lastPage, page => { positionPage.value = Math.min(positionPage.value, page) })
const actions = computed(() => detailsReady.value ? report.value?.events ?? [] : [])
const focusEmpty = computed(() => {
  if (loading.value) return '正在核对这条异动…'
  const focus = props.focus
  const since = report.value?.portfolios.find(row => row.portfolioId === focus?.portfolioId)?.since
  return focus && since != null && focus.time < since
    ? '这条异动早于当前观察起点，账本里暂无对应模拟。'
    : '暂未找到对应的模拟信号。公开成交归档和模拟账本分别更新。'
})

function observationDuration(row: PortfolioSummary, end: number) {
  if (!row.active) return '已移除监控'
  if (row.since == null) return '观察起点待确认'
  const minutes = Math.max(0, Math.floor((end - row.since) / 60_000))
  if (minutes >= 1440) return `已观察 ${Math.floor(minutes / 1440)} 天 ${Math.floor(minutes / 60) % 24} 小时`
  if (minutes >= 60) return `已观察 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  return minutes ? `已观察 ${minutes} 分钟` : '刚开始观察'
}

function outcome(row: PortfolioSummary) {
  if (!row.candidateCount) return row.active ? '暂无候选，等待新的公开成交' : '窗口内无候选记录'
  if (!row.filledCount) return row.pendingCount ? '等待模拟处理' : '窗口内候选均已跳过'
  if (row.closedCount) return ''
  if (row.openCount) return '等待模拟仓位平仓'
  if (row.interruptedCount) return '模拟仓位已中断'
  return '窗口内暂无完整开平仓'
}

function selectPortfolio(id: string) {
  selected.value = id
  positionFilter.value = 'all'
  if (props.focus && props.focus.portfolioId !== id) emit('clearFocus')
}

let awaitingLedger = false
function showLedger(id: string, closed: boolean) {
  selectPortfolio(id)
  positionFilter.value = closed ? 'closed' : 'all'
  positionPage.value = 0
  awaitingLedger = !detailsReady.value
  if (!awaitingLedger) void nextTick(focusLedger)
}

function focusLedger() {
  awaitingLedger = false
  ledger.value?.focus({ preventScroll: true })
  ledger.value?.scrollIntoView({ block: 'start' })
}
watch(loading, busy => { if (!busy && awaitingLedger) focusLedger() }, { flush: 'post' })

function sortBy(key: SortKey) {
  ascending.value = sort.value === key && !ascending.value
  sort.value = key
}

let request: AbortController | undefined
let timer: number | undefined
async function refresh() {
  if (request || document.hidden) return
  const current = new AbortController()
  request = current
  loading.value = true
  try {
    const { focus } = props
    const data = await fetchPaperCopy(props.token, current.signal, days.value, selected.value,
      focus?.portfolioId === selected.value ? focus.eventId : undefined)
    if (current.signal.aborted) return
    report.value = data
    error.value = ''
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取模拟跟单。'
  } finally {
    if (request === current) {
      request = undefined
      loading.value = false
    }
  }
}

watch(() => props.focus, focus => { if (focus) selected.value = focus.portfolioId })
watch([() => props.token, () => props.entries, () => props.focus, days, selected], () => {
  request?.abort()
  request = undefined
  loading.value = false
  void refresh()
})
onMounted(() => {
  if (props.focus) heading.value?.focus({ preventScroll: true })
  void refresh()
  timer = window.setInterval(refresh, 10_000)
  document.addEventListener('visibilitychange', refresh)
})
onUnmounted(() => {
  request?.abort()
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
})
</script>

<template>
  <div class="paper-copy">
    <header class="page-heading paper-heading">
      <div>
        <h1 ref="heading" tabindex="-1">策略验证</h1>
        <p>观察候选信号的模拟结果，并在同一时间窗口比较完整平仓表现。</p>
      </div>
      <div class="paper-controls">
        <button class="btn" type="button" @click="$emit('manage')">管理监控</button>
        <button class="btn" type="button" :disabled="loading" @click="refresh"><Refresh aria-hidden="true" />刷新</button>
      </div>
    </header>

    <p v-if="error" class="notice error" role="alert">{{ error }}<span v-if="report"> 当前显示上次读取的结果。</span></p>
    <p v-if="!report && loading" class="notice" role="status">正在读取模拟跟单账本…</p>

    <template v-if="report">
      <section v-if="focus" class="panel focus-event" aria-label="所选异动的模拟结果">
        <div class="paper-panel-header">
          <div>
            <h2>{{ focus.symbol }} · {{ focus.action === 'add' ? '加仓' : '建仓' }}模拟</h2>
            <p class="muted">{{ portfolioName(focus.portfolioId) }} · {{ formatTradeTime(focus.time) }}（北京时间）</p>
          </div>
          <div class="paper-controls">
            <button class="text-button" type="button" @click="emit('news', focus.symbol)">查看相关资讯</button>
            <button class="text-button" type="button" @click="emit('clearFocus')">关闭异动详情</button>
          </div>
        </div>
        <ul v-if="report.focusedEvents.length" class="focus-outcomes">
          <li v-for="event in report.focusedEvents" :key="event.id">
            <strong>{{ actionStatuses[event.status] }}</strong>
            <span v-if="event.executedAt">成交价 {{ formatPnlPrice(event.price) }}</span>
            <span v-if="event.reason">{{ event.reason }}</span>
            <span class="muted">{{ formatTradeTime(event.time) }}</span>
          </li>
        </ul>
        <p v-else-if="!error" class="paper-empty muted" role="status">
          {{ focusEmpty }}
        </p>
      </section>
      <section class="panel ledger-card">
        <div class="paper-panel-header">
          <h2>组合观察与比较</h2>
          <div class="paper-controls">
            <label class="field filter"><span>观察窗口</span>
              <select v-model.number="days">
                <option :value="1">最近 24 小时</option>
                <option :value="7">最近 7 天</option>
                <option :value="30">最近 30 天</option>
              </select>
            </label>
            <label class="field filter"><span>入榜最少平仓</span>
              <select v-model.number="minimum">
                <option :value="1">1 笔</option>
                <option :value="5">5 笔</option>
                <option :value="10">10 笔</option>
                <option :value="20">20 笔</option>
              </select>
            </label>
          </div>
        </div>
        <p class="paper-window muted" role="status">
          {{ formatTradeTime(report.window.start) }} 至 {{ formatTradeTime(report.window.end) }}（北京时间） ·
          {{ comparison.ranked ? comparison.ranked + ' 个组合可比较' : '暂无可排名组合' }}
          <span v-if="loading && report.window.days !== days"> · 正在切换窗口</span>
        </p>
        <div v-if="comparison.rows.length" class="table-scroll" tabindex="0" role="region" aria-label="组合验证与排名">
          <table class="comparison-table">
            <thead><tr>
              <th scope="col">排名</th>
              <th scope="col">带单员</th>
              <th scope="col">候选信号</th>
              <th scope="col">数据覆盖</th>
              <th v-for="column in columns" :key="column.key" class="numeric" scope="col"
                :aria-sort="sort === column.key ? (ascending ? 'ascending' : 'descending') : undefined">
                <button class="sort-button" type="button" @click="sortBy(column.key)">
                  {{ column.label }}
                  <component :is="ascending ? ArrowUp : ArrowDown" v-if="sort === column.key" aria-hidden="true" />
                </button>
              </th>
            </tr></thead>
            <tbody>
              <tr v-for="({ portfolio: row, reason }, index) in comparison.rows" :key="row.portfolioId"
                :class="{ selected: selected === row.portfolioId }">
                <td>{{ reason ? '—' : index + 1 }}</td>
                <th scope="row">
                  <button class="text-button portfolio-name" type="button" :title="portfolioName(row.portfolioId) + ' · ' + portfolioDisplayId(row.portfolioId)"
                    @click="showLedger(row.portfolioId, false)">
                    {{ portfolioName(row.portfolioId) }}
                  </button>
                  <small class="portfolio-note muted">{{ leadSourceNames[row.source] }} · {{ observationDuration(row, report.window.end) }}</small>
                  <small v-if="row.since != null" class="portfolio-note muted">起点 {{ formatTradeTime(row.since) }}</small>
                  <button v-if="row.closedCount || row.openCount || row.interruptedCount" type="button"
                    class="text-button mobile-ledger" @click="showLedger(row.portfolioId, !!row.closedCount)">
                    {{ row.closedCount ? formatPnlAmount(row.net, true) + ' · 盈亏明细' : '仓位明细' }} <ArrowRight aria-hidden="true" />
                  </button>
                </th>
                <td>
                  <strong>{{ row.candidateCount }}</strong>
                  <small v-if="row.candidateCount" class="sample-breakdown muted">
                    已模拟 {{ row.filledCount }} · 跳过 {{ row.skippedCount }} · 待模拟 {{ row.pendingCount }}
                  </small>
                  <small v-if="outcome(row)" class="event-reason muted">{{ outcome(row) }}</small>
                  <small v-for="item in row.skipReasons.slice(0, 2)" :key="item.reason" class="event-reason muted">
                    {{ item.reason }}（{{ item.count }}）
                  </small>
                </td>
                <td>
                  <span>{{ reason || '可比较' }}</span>
                  <small v-if="row.active && row.coverage.since != null" class="sample-breakdown muted">
                    连续采集自 {{ formatTradeTime(row.coverage.since) }}
                  </small>
                  <small v-if="row.active && row.coverage.lastGapAt != null && row.coverage.lastGapAt >= report.window.start"
                    class="event-reason muted">检测到断档 {{ formatTradeTime(row.coverage.lastGapAt) }}</small>
                  <small v-if="row.gapCount" class="event-reason muted">模拟缺口 {{ row.gapCount }} 条</small>
                </td>
                <td class="numeric">
                  {{ row.closedCount }}
                  <small v-if="row.closedCount" class="sample-breakdown">
                    盈 {{ row.wins }} · 亏 {{ row.losses }}<template v-if="row.breakevens"> · 平 {{ row.breakevens }}</template>
                  </small>
                  <small class="sample-breakdown muted">持仓中 {{ row.openCount }} · 已中断 {{ row.interruptedCount }}</small>
                </td>
                <td class="numeric">{{ row.winRate == null ? '—' : percent.format(row.winRate) }}</td>
                <td class="numeric">
                  {{ row.payoffRatio != null ? multiple.format(row.payoffRatio) + ' 倍' : row.wins && !row.losses ? '暂无亏损' : '—' }}
                </td>
                <td class="numeric pnl-cell">
                  <button v-if="row.closedCount || row.openCount || row.interruptedCount" type="button" class="text-button breakdown"
                    :aria-label="portfolioName(row.portfolioId) + (row.closedCount ? '的已平仓盈亏明细' : '的仓位明细')"
                    @click="showLedger(row.portfolioId, !!row.closedCount)">
                    <strong v-if="row.closedCount" :class="tone(row.net)">{{ formatPnlAmount(row.net, true) }}</strong>
                    <span>{{ row.closedCount ? '盈亏明细' : '仓位明细' }}<ArrowRight aria-hidden="true" /></span>
                  </button>
                  <template v-else>—</template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="paper-empty muted" role="status">
          暂无监控组合。加入组合后，策略验证会观察后续公开成交。
        </p>
        <p class="paper-note">
          候选按源事件时间统计，包含开仓、加仓、减仓和平仓。排名要求覆盖同一窗口，收益仅统计窗口内建立且完整平仓的模拟仓位。
          胜率为盈利仓位占比，盈亏比为平均盈利除以平均亏损绝对值。
        </p>
      </section>
      <p class="simulation-rule muted">
        每次首次开仓模拟 {{ formatPnlAmount(report.settings.notional) }} USD，加减仓按带单员仓位变动比例计算。
        按收到信号后的买一或卖一价模拟成交。净额计入成交价差和单边 {{ feePercent.format(report.settings.feeRate) }} 的模拟手续费。
        实际跟单还会受资金费与盘口深度影响。
      </p>

      <section ref="ledger" class="panel ledger-card position-ledger" tabindex="-1" aria-label="模拟明细">
        <div class="paper-panel-header">
          <h2>{{ selected ? portfolioName(selected) + '的模拟明细' : '模拟明细' }}</h2>
          <div class="paper-controls">
            <button v-if="selected" class="text-button" type="button" @click="selectPortfolio('')">查看全部带单员</button>
            <button type="button" class="text-button" @click="heading?.focus()">返回组合比较 <ArrowUp aria-hidden="true" /></button>
          </div>
        </div>
        <p v-if="!detailsReady" class="paper-empty muted" role="status">{{ loading ? '正在读取所选组合…' : error || '暂未取得所选组合的模拟明细。' }}</p>
        <template v-else>
        <div class="paper-panel-header position-toolbar">
          <div class="paper-controls" role="group" aria-label="筛选模拟仓位">
            <button v-for="(label, state) in positionStatuses" :key="state" type="button" class="position-tab"
              :aria-pressed="positionFilter === state" @click="positionFilter = state">
              {{ label }} {{ positionGroups[state].length }}
            </button>
          </div>
          <span v-if="selection?.closedCount">已平仓净盈亏
            <strong :class="tone(selection.net)">{{ formatPnlAmount(selection.net, true) }} USD</strong>
          </span>
        </div>
        <div v-if="pagePositions.length" class="table-scroll" tabindex="0" role="region" aria-label="模拟持仓">
          <table>
            <thead><tr>
              <th scope="col">合约 / 方向</th><th scope="col" class="numeric">首次开仓价 / 时间</th>
              <th scope="col" class="numeric">持仓均价 / 剩余数量</th>
              <th scope="col" class="numeric">加仓 / 减仓</th>
              <th scope="col" class="numeric">最终平仓价 / 时间</th>
              <th scope="col" class="numeric">已实现净额（USD）</th><th scope="col">逐笔成交</th>
            </tr></thead>
            <tbody>
              <tr v-for="position in pagePositions" :key="position.id">
                <td>
                  <button class="text-button" type="button" @click="inspecting = position">{{ position.symbol }}
                    <span class="direction" :class="position.direction">{{ position.direction === 'long' ? '多' : '空' }}</span>
                    <ArrowRight class="mobile-ledger" aria-hidden="true" />
                  </button>
                  <small v-if="!selected">{{ portfolioName(position.portfolioId) }}</small>
                </td>
                <td class="numeric">{{ formatNumber(position.firstPrice) }}<small>{{ formatTradeTime(position.openedAt) }}</small></td>
                <td class="numeric" :title="formatNumber(position.entryPrice)">{{ formatPnlPrice(position.entryPrice) }}<small>{{ formatNumber(position.quantity) }}</small></td>
                <td class="numeric">{{ position.addCount }} / {{ position.reduceCount }} 次</td>
                <td class="numeric">{{ formatNumber(position.closePrice) }}
                  <small v-if="position.closedAt">{{ formatTradeTime(position.closedAt) }}</small>
                </td>
                <td class="numeric">
                  <strong :class="tone(position.net)">{{ formatPnlAmount(position.net, true) }}</strong>
                  <small>{{ positionStatuses[positionStatus(position)] }}</small>
                </td>
                <td><button type="button" class="text-button" :aria-label="position.symbol + ' 查看明细 ' + formatTradeTime(position.openedAt)"
                  @click="inspecting = position">查看明细 · {{ position.fillCount }} 笔 <ArrowRight aria-hidden="true" /></button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="paper-empty muted">当前筛选下暂无模拟仓位。</p>
        <div class="paper-panel-header position-footer">
          <span class="muted">北京时间 · {{ positionFilter === 'closed' ? '按净盈亏从高到低排列' : '仅在窗口内开仓且已平仓的仓位计入净盈亏' }}
            <template v-if="!selected && positions.length >= 200"> · 总览最多 200 个仓位，选择带单员可查看完整记录</template>
          </span>
          <div v-if="lastPage" class="paper-controls">
            <button type="button" class="text-button" :disabled="!positionPage" @click="positionPage--">上一页</button>
            {{ positionPage + 1 }} / {{ lastPage + 1 }}
            <button type="button" class="text-button" :disabled="positionPage === lastPage" @click="positionPage++">下一页</button>
          </div>
        </div>
        <h3>最近操作 <small class="muted">北京时间</small></h3>
        <div v-if="actions.length" class="table-scroll" tabindex="0" role="region" aria-label="最近模拟操作">
          <table>
            <thead><tr>
              <th scope="col">信号时间</th><th scope="col">带单员</th><th scope="col">合约</th><th scope="col">操作</th>
              <th scope="col">执行状态</th><th class="numeric" scope="col">模拟成交价</th>
              <th class="numeric" scope="col">已实现净额（USD）</th>
            </tr></thead>
            <tbody>
              <tr v-for="event in actions" :key="event.id">
                <td class="time-cell" :title="'监控发现 ' + formatTradeTime(event.observedAt)">
                  {{ formatTradeTime(event.time) }}
                  <small v-if="event.executedAt" class="execution-time">模拟 {{ formatTradeTime(event.executedAt) }}</small>
                </td>
                <td>{{ portfolioName(event.portfolioId) }}</td>
                <td>{{ event.symbol }}</td>
                <td>{{ actionNames[event.action] }}{{ event.direction === 'long' ? '多' : '空' }}仓</td>
                <td>
                  <span>{{ actionStatuses[event.status] }}</span>
                  <span v-if="event.reason" class="event-reason muted">{{ event.reason }}</span>
                </td>
                <td class="numeric">{{ formatPnlPrice(event.price) }}</td>
                <td class="numeric pnl-cell" :class="tone(event.net)">{{ formatPnlAmount(event.net, true) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="paper-empty muted">此窗口暂无模拟操作。</p>
        <p v-if="actions.length >= 200" class="paper-note">最近操作只显示 200 条信号。点击仓位的「查看明细」可查看从首次开仓起的全部模拟成交。</p>
        </template>
      </section>
      <PaperCopyDetails v-if="inspected" :key="inspected.id" :row="inspected" :token="token"
        :name="portfolioName(inspected.portfolioId)" @close="inspecting = undefined" />
    </template>
  </div>
</template>

<style scoped>
.paper-copy { display: grid; gap: 16px; min-width: 0; }
.paper-heading { margin-bottom: 3px; align-items: flex-start; flex-wrap: wrap; }
.paper-controls, .paper-panel-header { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; }
.paper-panel-header { justify-content: space-between; padding: 16px 22px 12px; }
.filter { flex-direction: row; align-items: center; white-space: nowrap; }
.filter select { width: auto; height: 34px; }
.sort-button { display: inline-flex; align-items: center; gap: 4px; border: 0; padding: 0; background: transparent; }
.sort-button:hover { text-decoration: underline; text-underline-offset: 3px; }
.sort-button svg { width: 12px; height: 12px; }
tbody th { border: 0; border-bottom: 1px solid #e9eee7; background: transparent; }
tr.selected { background: #edf5ed; }
.portfolio-name { display: inline-block; max-width: 230px; overflow: hidden; text-overflow: ellipsis; vertical-align: middle; }
.portfolio-note { display: block; margin-top: 3px; font-size: 11px; font-weight: 400; }
.breakdown { flex-direction: column; gap: 3px; align-items: flex-end; padding-block: 2px; }
.breakdown span { display: inline-flex; align-items: center; gap: 2px; font-size: 12px; }
.breakdown svg, .position-ledger .text-button svg { width: 12px; height: 12px; }
.mobile-ledger { display: none; }
.position-ledger { scroll-margin-top: 16px; }
.position-ledger td small { display: block; margin-top: 4px; font-size: 11px; }
.position-toolbar { padding-block: 0 14px; font-size: 13px; }
.position-toolbar .paper-controls { gap: 4px; }
.position-tab { border: none; background: none; font-size: 12px; padding: 7px 10px; border-radius: 6px; color: var(--muted); }
.position-tab:hover, .position-tab[aria-pressed="true"] { background: #e5f1eb; color: var(--green); font-weight: 650; }
.position-footer { padding-block: 10px; font-size: 12px; border-bottom: 1px solid var(--line); }
.sample-breakdown, .execution-time { display: block; margin-top: 3px; }
.event-reason { display: block; margin-top: 3px; font-size: 11px; white-space: normal; }
.paper-window { margin: 0; padding: 0 22px 10px; font-size: 12px; }
.focus-event .paper-panel-header p { margin-top: 6px; font-size: 12px; }
.focus-outcomes { display: grid; gap: 6px; margin: 0; padding: 0 22px 16px; list-style: none; }
.focus-outcomes li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; font-size: 13px; }
.simulation-rule { padding-inline: 3px; font-size: 12px; line-height: 1.6; }
.paper-empty, .paper-note { padding: 12px 22px 16px; font-size: 13px; line-height: 1.6; }
.paper-note { color: var(--muted); font-size: 12px; }
h3 { margin: 0; padding: 11px 22px; font-size: 13px; font-weight: 650; }
h3 small { margin-left: 6px; font-weight: 450; }
@media (max-width: 1400px) {
  .comparison-table :is(td, th) { padding-inline: 8px; }
}
@media (max-width: 1240px) {
  .mobile-ledger { display: inline-flex; }
}
@media (max-width: 570px) {
  .paper-copy { gap: 12px; }
  .paper-panel-header, .paper-empty, .paper-note, .paper-window, .focus-outcomes, h3 { padding-inline: 14px; }
  .position-toolbar .paper-controls { gap: 2px; }
  .position-tab { padding: 6px; }
}
</style>
