<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { formatFundingRate, formatMarketPrice, formatTradeTime, subscribeFundingSnapshots,
  type FundingAnomalyFeed, type FundingMarket, type FundingSnapshot } from '../trades'
import { formatFundingCountdown } from '../position-funding'
import FundingAnomalyPanel from './FundingAnomalyPanel.vue'

defineProps<{ anomalies?: FundingAnomalyFeed; anomaliesOffline: boolean }>()
const view = defineModel<'rates' | 'anomalies'>('view', { required: true })
const staleMs = 15_000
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
const snapshot = shallowRef<FundingSnapshot>()
const now = ref(Date.now())
const failed = ref(false)
const stale = computed(() => !!snapshot.value &&
  (snapshot.value.stale || failed.value || now.value - snapshot.value.updatedAt >= staleMs))
const feedLabel = computed(() => {
  if (stale.value) return '行情已延迟'
  if (snapshot.value) return snapshot.value.source === 'websocket' ? 'WS 每秒推送' : 'REST 备用行情'
  return failed.value ? '行情暂不可用' : '连接行情中'
})

const isHourly = (row: FundingMarket) => row.intervalHours === 1
const matches = computed(() => {
  if (!snapshot.value || !validMinimum(minimum.value)) return []
  // Parse the shifted decimal so rates equal to the threshold always match.
  const cutoff = Number(minimum.value + 'e-2')
  return snapshot.value.rows.filter(row => Math.abs(row.rate) >= cutoff)
    .sort((left, right) => Number(isHourly(right)) - Number(isHourly(left))
      || Math.abs(right.rate) - Math.abs(left.rate) || left.symbol.localeCompare(right.symbol))
})
const hourly = computed(() => matches.value.filter(isHourly))
const visibleRows = computed(() => onlyHourly.value ? hourly.value : matches.value)
const emptyMessage = computed(() => {
  if (!validMinimum(minimum.value)) return '请输入 0.0001 到 100 之间的最低费率。'
  if (!snapshot.value) return failed.value ? '暂无可用行情，正在自动重试。' : '正在读取 Binance 资金费率…'
  if (stale.value) return '上次更新时没有符合条件的合约。'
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
      <p>Binance U 本位永续 · 每小时结算的合约优先显示</p>
    </div>
    <div class="funding-feed">
      <span class="status" :class="{ active: snapshot && !stale, delayed: stale }" role="status">
        <i aria-hidden="true"></i>{{ feedLabel }}
      </span>
      <span v-if="snapshot" :title="formatTradeTime(snapshot.updatedAt) + ' UTC+8'">
        更新于 {{ formatTradeTime(snapshot.updatedAt).slice(11) }}
      </span>
    </div>
  </header>

  <nav class="trade-tabs funding-views" aria-label="资金费率监控视图">
    <button type="button" :aria-pressed="view === 'rates'" @click="view = 'rates'">高费率</button>
    <button type="button" :aria-pressed="view === 'anomalies'" @click="view = 'anomalies'">异动记录</button>
  </nav>
  <FundingAnomalyPanel v-if="view === 'anomalies'" :feed="anomalies" :offline="anomaliesOffline" />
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
      <label class="field funding-threshold">
        <span>最低绝对费率</span>
        <span class="funding-input">
          <input v-model="minimumInput" type="number" inputmode="decimal" min="0.0001" max="100"
            step="any" required aria-label="最低绝对费率（百分比）" :aria-invalid="!validMinimum(minimum)" />
          <span aria-hidden="true">%</span>
        </span>
      </label>
    </div>
    <p v-if="stale" class="notice warning">行情更新延迟，当前显示上次获取的数据。</p>
    <div v-if="visibleRows.length" class="table-scroll" tabindex="0" role="region" aria-label="达标合约列表">
      <table>
        <thead>
          <tr>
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
          <tr v-for="row in visibleRows" :key="row.symbol">
            <td class="funding-symbol">{{ row.symbol }}</td>
            <td class="numeric funding-rate" :class="row.rate < 0 ? 'loss' : 'gain'">{{ formatFundingRate(row.rate) }}</td>
            <td><span class="funding-period" :class="{ hourly: isHourly(row) }">{{ row.intervalHours ? row.intervalHours + ' 小时' : '—' }}</span></td>
            <td class="numeric">{{ formatMarketPrice(row.markPrice) }}</td>
            <td>{{ row.rate < 0 ? '空头付多头' : '多头付空头' }}</td>
            <td class="time-cell" :title="formatTradeTime(row.nextFundingTime)">{{ formatTradeTime(row.nextFundingTime).slice(5, 16) }}</td>
            <td class="numeric funding-countdown">
              {{ row.nextFundingTime > now ? formatFundingCountdown(row.nextFundingTime, now) : '待更新' }}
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
.funding-views { margin-bottom: 13px; }
.funding-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; padding: 15px 22px; }
.funding-periods { display: flex; gap: 3px; padding: 3px; border: 1px solid var(--line); border-radius: 8px; background: #f3f6f2; }
.funding-periods button { border: 0; border-radius: 5px; padding: 6px 10px; color: var(--muted); background: transparent; font-size: 13px; }
.funding-periods button[aria-pressed='true'] { color: var(--ink); background: white; box-shadow: 0 1px 3px #12352a19; font-weight: 650; }
.funding-periods button span { margin-left: 3px; color: var(--green); font-variant-numeric: tabular-nums; }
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
  .funding-toolbar { gap: 8px; padding-inline: 11px; }
  .funding-periods button { padding-inline: 7px; }
  .funding-threshold { gap: 5px; }
  .funding-input input { width: 68px; }
}
</style>
