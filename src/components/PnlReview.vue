<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { getPnlReview, type CopyAmount, type PnlReview, type PnlReviewRange, type PnlReviewSource } from '../futures'
import { formatPnlAmount, shanghaiDate } from '../trades'

const props = defineProps<{ token: string; revision: number }>()
const sourceNames = { manual: '手动合约', copy: '合约跟单', spot: '历史现货' } as const
const ranges: { value: PnlReviewRange; label: string }[] = [
  { value: '7d', label: '近 7 天' }, { value: '30d', label: '近 30 天' }, { value: 'all', label: '全部历史' },
]
const range = ref<PnlReviewRange>('30d')
const source = ref<PnlReviewSource | 'futures'>('futures')
const preferredAsset = ref('USDT')
const sort = ref<'loss' | 'gain'>('loss')
const showAll = ref(false)
const pickedDay = ref('')
const report = shallowRef<PnlReview | null>(null)
const loading = ref(false)
const error = ref('')

watch([() => props.token, range, () => props.revision], async ([token, period], _, cleanup) => {
  error.value = ''
  report.value = null
  loading.value = Boolean(token)
  if (!token) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const data = await getPnlReview(token, period, controller.signal)
    if (!controller.signal.aborted) report.value = data
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取盈亏复盘失败。'
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}, { immediate: true })

function includesSource(value: PnlReviewSource) {
  return source.value === 'futures' ? value !== 'spot' : value === source.value
}

const totals = computed(() => report.value?.totals.filter(row => includesSource(row.source)) ?? [])
const assets = computed(() => [...new Set(totals.value.map(row => row.asset))].sort((a, b) =>
  Number(b === 'USDT') - Number(a === 'USDT') || a.localeCompare(b)))
const asset = computed(() => assets.value.includes(preferredAsset.value) ? preferredAsset.value : assets.value[0])
const sourceTotals = computed(() => (report.value?.totals ?? []).filter(row =>
  row.asset === asset.value && (source.value === 'spot' ? row.source === 'spot' : row.source !== 'spot')))
const summary = computed(() => totals.value.filter(row => row.asset === asset.value).reduce((sum, row) => ({
  realized: sum.realized + row.realized, fees: sum.fees + row.fees, net: sum.net + row.net,
}), { realized: 0, fees: 0, net: 0 }))

const signed = (value: number) => formatPnlAmount(value, true)
const tone = (value: number) => value > 0 ? 'gain' : value < 0 ? 'loss' : ''
const zero = () => ({ realized: 0, fees: 0, net: 0 })
const add = (total: ReturnType<typeof zero>, row: CopyAmount) => {
  total.realized += row.realized
  total.fees += row.fees
  total.net += row.net
}

const monthly = computed(() => range.value === 'all')
const periodLabel = computed(() => {
  if (!report.value) return ''
  const end = shanghaiDate(report.value.through)
  return (report.value.from == null ? '截至 ' : shanghaiDate(report.value.from) + ' 至 ') + end + '（北京时间）'
})
const buckets = computed(() => {
  const data = report.value
  if (!data || !asset.value) return []
  const amounts = new Map<string, ReturnType<typeof zero>>()
  for (const row of data.series) {
    if (row.asset !== asset.value || !includesSource(row.source)) continue
    const key = monthly.value ? row.day.slice(0, 7) : row.day
    const total = amounts.get(key) ?? zero()
    add(total, row)
    amounts.set(key, total)
  }
  const keys: string[] = []
  if (!monthly.value && data.from != null) {
    for (let time = data.from; time <= data.through; time += 86_400_000) keys.push(shanghaiDate(time))
  } else if (amounts.size) {
    const [year, month] = [...amounts.keys()].sort()[0].split('-').map(Number)
    const end = shanghaiDate(data.through).slice(0, 7)
    for (const date = new Date(Date.UTC(year, month - 1, 1)); ; date.setUTCMonth(date.getUTCMonth() + 1)) {
      const key = date.toISOString().slice(0, 7)
      if (key > end) break
      keys.push(key)
    }
  }
  return keys.map(key => ({ key, value: amounts.get(key) }))
})
const selected = computed(() => buckets.value.find(point => point.key === pickedDay.value)
  ?? buckets.value.filter(point => point.value).at(-1) ?? buckets.value.at(-1))
const chartMax = computed(() => Math.max(0, ...buckets.value.map(point => Math.abs(point.value?.net ?? 0))))
const axisLabels = computed(() => {
  const points = buckets.value
  return [...new Set([points[0]?.key, points[Math.floor(points.length / 2)]?.key, points.at(-1)?.key]
    .filter((key): key is string => key != null))]
})
const pointLabel = (key: string) => monthly.value ? key : key.slice(5)

const ranked = computed(() => {
  const items = new Map<string, ReturnType<typeof zero> & { symbol: string; orders: number }>()
  for (const row of report.value?.symbols ?? []) {
    if (row.asset !== asset.value || !includesSource(row.source)) continue
    const item = items.get(row.symbol) ?? { ...zero(), symbol: row.symbol, orders: 0 }
    add(item, row)
    item.orders += row.orders
    items.set(row.symbol, item)
  }
  const direction = sort.value === 'loss' ? 1 : -1
  return [...items.values()].sort((a, b) => direction * (a.net - b.net) || a.symbol.localeCompare(b.symbol))
})
const visibleRanks = computed(() => showAll.value ? ranked.value : ranked.value.slice(0, 6))

watch([range, source, asset], () => {
  showAll.value = false
  pickedDay.value = ''
})

function movePoint(event: KeyboardEvent, direction: number) {
  const button = event.currentTarget as HTMLButtonElement
  const next = direction < 0 ? button.previousElementSibling : button.nextElementSibling
  if (next instanceof HTMLButtonElement) next.focus()
}
</script>

<template>
  <div class="review" :aria-busy="loading">
    <div class="review-filters">
      <nav class="trade-tabs range-tabs" aria-label="盈亏统计时段">
        <button v-for="item in ranges" :key="item.value" type="button"
          :aria-pressed="range === item.value" @click="range = item.value">{{ item.label }}</button>
      </nav>
      <div class="review-selects">
        <label class="field"><span>来源</span>
          <select v-model="source">
            <option value="futures">全部合约</option>
            <option v-for="(name, key) in sourceNames" :key="key" :value="key">{{ name }}</option>
          </select>
        </label>
        <label v-if="assets.length" class="field"><span>结算币种</span>
          <select :value="asset" @change="preferredAsset = ($event.target as HTMLSelectElement).value">
            <option v-for="name in assets" :key="name">{{ name }}</option>
          </select>
        </label>
      </div>
    </div>

    <p v-if="error" class="notice error" role="alert">{{ error }}</p>
    <section v-else-if="!asset" class="panel empty-state" role="status">
      <strong>{{ loading ? '正在读取成交账本…' : '这个时段内暂无该来源的已核实盈亏' }}</strong>
    </section>
    <template v-else>
      <dl class="review-metrics">
        <div class="panel net-metric">
          <dt>净盈亏</dt>
          <dd :class="tone(summary.net)">{{ signed(summary.net) }} <small>{{ asset }}</small></dd>
          <dd class="metric-caption">{{ periodLabel }}</dd>
        </div>
        <div class="panel">
          <dt>已实现盈亏</dt>
          <dd :class="tone(summary.realized)">{{ signed(summary.realized) }} <small>{{ asset }}</small></dd>
        </div>
        <div class="panel">
          <dt>手续费</dt>
          <dd>{{ formatPnlAmount(summary.fees) }} <small>{{ asset }}</small></dd>
          <dd class="metric-caption">已计入净盈亏</dd>
        </div>
      </dl>
      <div class="review-grid">
        <section class="panel review-trend">
          <div class="review-heading">
            <h2>{{ monthly ? '月度净盈亏' : '每日净盈亏' }}</h2>
            <div v-if="selected" class="picked-day" aria-live="polite">
              <time>{{ selected.key }}</time>
              <strong v-if="selected.value" :class="tone(selected.value.net)">{{ signed(selected.value.net) }} {{ asset }}</strong>
              <span v-else>无账本记录</span>
            </div>
          </div>
          <div v-if="buckets.length" class="chart-scroll">
            <div class="chart" :style="{ minWidth: Math.max(0, buckets.length - 1) * 9 + 'px' }">
              <div class="chart-y" aria-hidden="true">
                <span>{{ chartMax ? signed(chartMax) : '' }}</span>
                <span>0</span>
                <span>{{ chartMax ? signed(-chartMax) : '' }}</span>
              </div>
              <div class="chart-plot" role="group" aria-label="净盈亏图，可用左右方向键查看其他日期">
                <button v-for="point in buckets" :key="point.key" type="button" class="chart-point"
                  :class="{ selected: point.key === selected?.key }" :tabindex="point.key === selected?.key ? 0 : -1"
                  :aria-pressed="point.key === selected?.key"
                  :aria-label="point.key + ' ' + (point.value ? signed(point.value.net) + ' ' + asset : '无账本记录')"
                  :title="point.key + ' · ' + (point.value ? signed(point.value.net) + ' ' + asset : '无账本记录')"
                  @click="pickedDay = point.key" @focus="pickedDay = point.key"
                  @keydown.left.prevent="movePoint($event, -1)" @keydown.right.prevent="movePoint($event, 1)">
                  <span v-if="point.value" class="chart-bar" :class="tone(point.value.net)"
                    :style="{ height: chartMax ? Math.abs(point.value.net) / chartMax * 45 + '%' : '0%' }"></span>
                </button>
              </div>
              <div v-if="axisLabels.length" class="chart-axis" aria-hidden="true">
                <span v-for="key in axisLabels" :key="key">{{ pointLabel(key) }}</span>
              </div>
            </div>
          </div>
          <p v-else class="scope-note">暂无可用日期。</p>
        </section>
        <section v-if="source !== 'spot'" class="panel review-sources">
          <div class="review-heading"><h2>手动与跟单对比</h2><span class="muted">{{ asset }}</span></div>
          <div class="table-scroll">
            <table>
              <thead><tr><th scope="col">来源</th><th scope="col" class="numeric">手续费</th><th scope="col" class="numeric">净盈亏</th></tr></thead>
              <tbody>
                <tr v-for="item in sourceTotals" :key="item.source">
                  <th scope="row"><button class="text-button" type="button" :aria-pressed="source === item.source"
                    @click="source = source === item.source ? 'futures' : item.source">{{ sourceNames[item.source] }}</button></th>
                  <td class="numeric">{{ formatPnlAmount(item.fees) }}</td>
                  <td class="numeric pnl-cell" :class="tone(item.net)">{{ signed(item.net) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
      <section class="panel review-ranking">
        <div class="review-heading">
          <h2>标的贡献 <small>{{ asset }}</small></h2>
          <nav class="trade-tabs range-tabs" aria-label="标的净盈亏排序">
            <button type="button" :aria-pressed="sort === 'loss'" @click="sort = 'loss'">亏损优先</button>
            <button type="button" :aria-pressed="sort === 'gain'" @click="sort = 'gain'">盈利优先</button>
          </nav>
        </div>
        <div class="table-scroll" tabindex="0" role="region" aria-label="标的贡献明细">
          <table>
            <thead><tr><th scope="col">交易对</th><th scope="col" class="numeric">净盈亏</th>
              <th scope="col" class="numeric">已实现盈亏</th><th scope="col" class="numeric">手续费</th>
              <th scope="col" class="numeric">有金额记录的订单</th></tr></thead>
            <tbody>
              <tr v-for="row in visibleRanks" :key="row.symbol">
                <th scope="row">{{ row.symbol }}</th>
                <td class="numeric pnl-cell" :class="tone(row.net)">{{ signed(row.net) }}</td>
                <td class="numeric">{{ signed(row.realized) }}</td>
                <td class="numeric">{{ formatPnlAmount(row.fees) }}</td>
                <td class="numeric">{{ row.orders }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <button v-if="ranked.length > 6" class="text-button show-ranks" type="button" :aria-expanded="showAll" @click="showAll = !showAll">
          {{ showAll ? '收起' : '查看全部 ' + ranked.length + ' 个交易对' }}
        </button>
      </section>
    </template>
    <p v-if="report" class="scope-note">
      净盈亏为已实现盈亏减去同币种手续费，资金费单独在币安资金流水核对。手动按成交日期，跟单按订单提交日期。
      <span v-if="report.pendingCount">此时段各来源共 {{ report.pendingCount }} 笔订单待结算。</span>
    </p>
  </div>
</template>

<style scoped>
.review { display: grid; gap: 16px; min-width: 0; }
.review-filters, .review-selects, .review-heading { display: flex; align-items: center; gap: 10px 16px; flex-wrap: wrap; }
.review-filters, .review-heading { justify-content: space-between; }
.review-selects .field { flex-direction: row; align-items: center; white-space: nowrap; }
.review-selects select { width: auto; }
.range-tabs { margin: 0; }
.review-metrics { display: grid; grid-template-columns: minmax(0, 1.25fr) repeat(2, minmax(0, 1fr)); gap: 12px; }
.review-metrics > div { padding: 16px 18px; }
.review-metrics .net-metric { background: #eef6f1; border-color: #cdded4; }
.review-metrics dt { color: var(--muted); font-size: 12px; }
.review-metrics dd { margin: 4px 0; font-size: clamp(20px, 2.6vw, 30px); font-weight: 700; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.review-metrics .metric-caption { margin: 0; color: var(--muted); font-size: 12px; font-weight: 400; }
.review-metrics dd small, .review-heading small { color: var(--muted); font-size: 12px; font-weight: 500; }
.review-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(290px, .55fr); gap: 16px; align-items: start; }
.review-trend:only-child { grid-column: 1 / -1; }
.review-heading { padding: 16px 18px 10px; }
.review-heading .muted, .picked-day { font-size: 12px; }
.picked-day { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; color: var(--muted); }
.chart-scroll { overflow-x: auto; margin: 8px 18px 16px; padding: 3px; }
.chart { display: grid; grid-template-columns: minmax(36px, max-content) minmax(0, 1fr); column-gap: 6px; }
.chart-y { display: flex; flex-direction: column; justify-content: space-between; padding-block: 3px; text-align: right; }
.chart-y, .chart-axis { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.chart-plot { position: relative; display: flex; min-height: 148px; isolation: isolate; }
.chart-plot::before { position: absolute; inset: 50% 0 auto; border-top: 1px solid #abc0b5; content: ''; }
.chart-axis { grid-column: 2; display: flex; justify-content: space-between; margin-top: 4px; }
.chart-point { position: relative; flex: 1; min-width: 0; padding: 0; border: 0; border-radius: 3px; background: transparent; }
.chart-point:hover, .chart-point.selected { background: #dfeee580; }
.chart-bar { position: absolute; inset: auto 18% 50%; min-height: 2px; border-radius: 3px 3px 0 0; background: #9bada5; }
.chart-bar.gain { background: #19815a; }
.chart-bar.loss { inset-block: 50% auto; border-radius: 0 0 3px 3px; background: #ba574c; }
.review-ranking, .review-sources { overflow: hidden; }
.review-sources tbody th, .review-ranking tbody th { background: transparent; color: var(--ink); }
.show-ranks { margin: 12px 18px; }
.scope-note { color: var(--muted); font-size: 12px; line-height: 1.65; padding: 0 2px; }
.review-trend > .scope-note { margin: 8px 18px 16px; }
@media (max-width: 950px) {
  .review-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 570px) {
  .review { gap: 12px; }
  .review-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .review-metrics > div { padding: 12px; }
  .net-metric { grid-column: 1 / -1; }
  .chart-scroll { margin-inline: 10px; }
}
</style>
