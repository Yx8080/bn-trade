<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { LeadSource } from '../../shared/lead-portfolios.js'
import { leadSourceNames } from '../portfolios'
import { formatFundingRate, formatMarketPrice, formatTradeTime, subscribeFundingSnapshots,
  type FundingAnomalyFeed, type FundingMarket, type FundingSnapshot } from '../trades'
import { formatFundingCountdown } from '../position-funding'
import FundingAnomalyPanel from './FundingAnomalyPanel.vue'
import FundingProfitTable from './FundingProfitTable.vue'
import type { LiveRow } from '../funding-live'

const props = defineProps<{ anomalies?: FundingAnomalyFeed; anomaliesOffline: boolean; token: string; plan?: LiveRow }>()
const view = defineModel<'rates' | 'anomalies'>('view', { required: true })
const platforms: LeadSource[] = ['binance', 'okx', 'hyperliquid']
const platform = defineModel<LeadSource | 'all'>('platform', { required: true })
const thresholdKey = 'bn-trade:funding-minimum-percent'

function validMinimum(value: number) {
  return value >= 0.0001 && value <= 100
}

function savedMinimum() {
  try {
    const saved = localStorage.getItem(thresholdKey)
    if (saved && validMinimum(Number(saved))) return saved
  } catch {}
  return '0.10'
}

const minimumInput = ref<string | number>(savedMinimum())
const minimum = computed(() => Number(minimumInput.value))
const onlyHourly = ref(false)
const compare = ref(false)
watch(platform, value => { if (value !== 'all' && value !== 'binance') compare.value = false })
const snapshot = shallowRef<FundingSnapshot>()
const now = ref(Date.now())
const clockLabels = { synced: '已校时', verified: '已核对', shared: '沿用币安时间', coarse: '秒级估时', holdover: '沿用上次校时', local: '等待校时' }
const timedPlatforms = ['binance', 'hyperliquid'] as const
function venueTime(id: LeadSource = 'binance') {
  return now.value + (id === 'okx' ? 0 : snapshot.value?.clocks?.[id]?.offsetMs ?? 0)
}
function countdown(row: FundingMarket) {
  const at = venueTime(row.platform)
  return row.nextFundingTime > at ? formatFundingCountdown(row.nextFundingTime, at) : '待更新'
}
const failed = ref(false)
const feeds = computed(() => platforms.map(id => {
  const feed = snapshot.value?.feeds?.[id]
  const time = feed?.updatedAt || (id === 'binance' && !snapshot.value?.feeds ? snapshot.value?.updatedAt : 0)
  const stale = !time || failed.value || (feed?.stale ?? snapshot.value?.stale)
    || venueTime(id) - time >= (id === 'okx' ? 110_000 : 15_000)
  return { id, stale, time, source: feed?.source, count: feed?.count ?? 0 }
}))
const activeFeeds = computed(() => feeds.value.filter(f => platform.value === 'all' || platform.value === f.id))
const stale = computed(() => !!snapshot.value && activeFeeds.value.every(f => f.stale))
const lastUpdate = computed(() => Math.max(...activeFeeds.value.map(f => f.time ?? 0)))
const feedLabel = computed(() => {
  if (!snapshot.value) return failed.value ? '行情暂不可用' : '连接行情中'
  if (activeFeeds.value.length > 1) return activeFeeds.value.filter(f => !f.stale).length + ' / 3 平台正常'
  if (stale.value) return '行情待更新'
  return activeFeeds.value[0].source === 'rest' ? 'REST 备用行情' : 'WS 已连接'
})
const filteredAnomalies = computed(() => {
  if (!props.anomalies || platform.value === 'all') return props.anomalies
  return { ...props.anomalies, events: props.anomalies.events.filter(row => row.platform === platform.value) }
})
const isHourly = (row: FundingMarket) => row.intervalHours === 1
const matches = computed(() => {
  if (!snapshot.value || !validMinimum(minimum.value)) return []
  // Parse the shifted decimal so rates equal to the threshold always match.
  const cutoff = Number(minimum.value + 'e-2')
  const venue = compare.value ? 'binance' : platform.value
  return snapshot.value.rows.filter(row => (venue === 'all' || (row.platform ?? 'binance') === venue)
    && Math.abs(row.rate) >= cutoff)
    .sort((left, right) => Number(isHourly(right)) - Number(isHourly(left))
      || Math.abs(right.rate) - Math.abs(left.rate) || left.symbol.localeCompare(right.symbol))
})
const hourly = computed(() => matches.value.filter(isHourly))
const visibleRows = computed(() => onlyHourly.value ? hourly.value : matches.value)
const emptyMessage = computed(() => {
  if (!validMinimum(minimum.value)) return '请输入 0.0001 到 100 之间的最低费率。'
  if (!snapshot.value) return failed.value ? '暂无可用行情，正在自动重试。' : '正在读取资金费率…'
  if (stale.value) return '正在等待平台更新行情。'
  return onlyHourly.value ? '当前没有达标的每小时结算合约。' : '当前没有达到阈值的合约。'
})

watch(minimum, value => {
  if (!validMinimum(value)) return
  try { localStorage.setItem(thresholdKey, String(value)) } catch {}
})

let unsubscribe: (() => void) | undefined
let clockTimer: number

onMounted(() => {
  unsubscribe = subscribeFundingSnapshots((value, unavailable) => {
    if (value) snapshot.value = value
    failed.value = unavailable || (!value && !!snapshot.value)
    now.value = Date.now()
  })
  clockTimer = window.setInterval(() => { now.value = Date.now() }, 1000)
})
onUnmounted(() => {
  window.clearInterval(clockTimer)
  unsubscribe?.()
})
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>资金费率监控</h1>
      <p v-if="view === 'anomalies'">各平台独立监控费率放大、方向翻转与结算周期变化</p>
      <p v-else-if="compare">按币安账户可用杠杆和市价数量步长试算 · 仅供比较，不影响实盘选币</p>
      <p v-else>按单次结算费率筛选 · 每小时结算的合约优先显示</p>
    </div>
    <div class="funding-feed">
      <span class="status" :class="{ active: snapshot && activeFeeds.every(f => !f.stale), delayed: snapshot && activeFeeds.some(f => f.stale) }" role="status">
        <i aria-hidden="true"></i>{{ feedLabel }}
      </span>
      <span v-if="lastUpdate" :title="formatTradeTime(lastUpdate) + ' UTC+8'">
        更新于 {{ formatTradeTime(lastUpdate).slice(11) }}
      </span>
    </div>
  </header>

  <nav class="trade-tabs funding-views" aria-label="资金费率监控视图">
    <button type="button" :aria-pressed="view === 'rates'" @click="view = 'rates'">高费率</button>
    <button type="button" :aria-pressed="view === 'anomalies'" @click="view = 'anomalies'">异动记录</button>
  </nav>
  <div class="funding-periods funding-platforms" role="group" aria-label="按平台筛选">
    <button type="button" :aria-pressed="platform === 'all'" @click="platform = 'all'">全部平台</button>
    <button v-for="feed in feeds" :key="feed.id" type="button" :aria-pressed="platform === feed.id"
      :title="feed.time ? leadSourceNames[feed.id] + ' · ' + feed.count + ' 个合约 · ' + formatTradeTime(feed.time) : '等待行情'"
      @click="platform = feed.id">
      {{ leadSourceNames[feed.id] }}
      <span v-if="feed.stale" class="feed-warning">{{ feed.time ? '延迟' : '等待' }}</span>
      <span v-else>{{ feed.count }}</span>
    </button>
  </div>
  <div v-if="snapshot?.clocks" class="venue-clocks" aria-label="交易所时钟（北京时间）">
    <span v-for="id in timedPlatforms" :key="id"
      :title="id === 'binance' ? '币安合约服务器时间相对本机的偏移' : '使用 Hyperliquid 响应时间核对 UTC，账本时间只用于检查快照是否过期'">
      {{ leadSourceNames[id] }}
      <small>{{ clockLabels[snapshot.clocks[id].state] }}
        <template v-if="snapshot.clocks[id].state !== 'local'"> · {{ snapshot.clocks[id].offsetMs > 0 ? '+' : '' }}{{ snapshot.clocks[id].offsetMs }} ms</template>
      </small>
    </span>
  </div>
  <FundingAnomalyPanel v-if="view === 'anomalies'" :feed="filteredAnomalies" :offline="anomaliesOffline" />
  <section v-else class="panel ledger-card" aria-label="高资金费率合约">
    <div class="funding-toolbar">
      <div class="funding-periods" role="group" aria-label="按结算周期筛选">
        <button type="button" :aria-pressed="!onlyHourly" @click="onlyHourly = false">
          全部 <span v-if="snapshot">{{ matches.length }}</span>
        </button>
        <button type="button" :aria-pressed="onlyHourly" @click="onlyHourly = true">
          1 小时 <span v-if="snapshot">{{ hourly.length }}</span>
        </button>
      </div>
      <div v-if="platform === 'all' || platform === 'binance'" class="funding-periods" role="group" aria-label="高费率展示方式">
        <button type="button" :aria-pressed="!compare" @click="compare = false">费率列表</button>
        <button type="button" :aria-pressed="compare" @click="compare = true">币安加权净收益</button>
      </div>
      <label class="field funding-threshold">
        <span>最低绝对费率</span>
        <span class="funding-input">
          <input v-model="minimumInput" type="number" inputmode="decimal" min="0.0001" max="100"
            step="any" required aria-label="最低绝对费率（百分比）" :aria-invalid="!validMinimum(minimum)" />
          <span aria-hidden="true">%</span>
        </span>
      </label>
    </div>
    <p v-if="snapshot && activeFeeds.some(f => f.stale)" class="notice warning">
      {{ activeFeeds.filter(f => f.stale).map(f => leadSourceNames[f.id]).join('、') }} 行情待更新，数据可能延迟或不完整。
    </p>
    <FundingProfitTable v-if="compare" :token="token" :plan="plan" :markets="visibleRows"
      :now="venueTime()" :stale="feeds[0].stale" :empty-message="emptyMessage" />
    <div v-else-if="visibleRows.length" class="table-scroll" tabindex="0" role="region" aria-label="达标合约列表">
      <table>
        <thead>
          <tr>
            <th scope="col">平台</th>
            <th scope="col">合约</th>
            <th scope="col" class="numeric">预计费率</th>
            <th scope="col">结算周期</th>
            <th scope="col" class="numeric">标记价格</th>
            <th scope="col">付费方向</th>
            <th scope="col">下次结算（UTC+8）</th>
            <th scope="col" class="numeric">倒计时</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in visibleRows" :key="(row.platform ?? 'binance') + ':' + row.symbol">
            <td>{{ leadSourceNames[row.platform ?? 'binance'] }}</td>
            <td class="funding-symbol">{{ row.symbol }}</td>
            <td class="numeric funding-rate" :class="row.rate < 0 ? 'loss' : 'gain'">{{ formatFundingRate(row.rate) }}</td>
            <td><span class="funding-period" :class="{ hourly: isHourly(row) }">{{ row.intervalHours ? row.intervalHours + ' 小时' : '—' }}</span></td>
            <td class="numeric">{{ row.markPrice ? formatMarketPrice(row.markPrice) : '—' }}</td>
            <td>{{ row.rate < 0 ? '空头付多头' : '多头付空头' }}</td>
            <td class="time-cell" :title="formatTradeTime(row.nextFundingTime)">{{ formatTradeTime(row.nextFundingTime).slice(5, 16) }}</td>
            <td class="numeric funding-countdown">
              {{ countdown(row) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state"><strong>{{ emptyMessage }}</strong></div>
  </section>
</template>

<style scoped>
.funding-feed { display: grid; gap: 5px; justify-items: end; flex-shrink: 0; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.funding-feed i { width: 6px; height: 6px; border-radius: 50%; }
.funding-feed .delayed { color: #74591f; background: #faf3dd; }
.funding-feed .delayed i { background: #a77826; }
.venue-clocks { display: flex; flex-wrap: wrap; gap: 5px 24px; margin-bottom: 13px; font-size: 12px; font-variant-numeric: tabular-nums; }
.venue-clocks small { color: var(--muted); margin-left: 5px; font-size: 11px; }
.funding-views { margin-bottom: 13px; }
.funding-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding: 15px 22px; }
.funding-periods { display: flex; gap: 3px; padding: 3px; border: 1px solid var(--line); border-radius: 8px; background: #f3f6f2; }
.funding-periods button { border: 0; border-radius: 5px; padding: 6px 10px; color: var(--muted); background: transparent; font-size: 13px; }
.funding-periods button[aria-pressed='true'] { color: var(--ink); background: white; box-shadow: 0 1px 3px #12352a19; font-weight: 650; }
.funding-periods button span { margin-left: 3px; color: var(--green); font-variant-numeric: tabular-nums; }
.funding-platforms { flex-wrap: wrap; width: fit-content; max-width: 100%; margin-bottom: 13px; }
.funding-platforms button .feed-warning { color: #906215; }
.funding-threshold { flex-direction: row; align-items: center; gap: 8px; }
.funding-input { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
.funding-input input { width: 84px; height: 35px; }
.funding-input input[aria-invalid='true'] { border-color: #ab493e; }
.funding-symbol, .funding-rate { font-weight: 650; }
.funding-period { color: var(--muted); }
.funding-period.hourly { border-radius: 5px; padding: 4px 7px; background: #e7f2df; color: #285d42; font-weight: 650; }
.funding-countdown { font-variant-numeric: tabular-nums; }
.table-scroll:focus-visible { outline: 2px solid #71af9a; outline-offset: -2px; }
@media (max-width: 820px) {
  .funding-toolbar { padding-inline: 16px; }
}
@media (max-width: 420px) {
  .funding-views button { padding-inline: 9px; }
  .funding-toolbar { gap: 8px; padding-inline: 11px; }
  .funding-periods button { padding-inline: 7px; }
  .funding-threshold { gap: 5px; }
  .funding-input input { width: 68px; }
}
</style>
