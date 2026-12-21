<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { settlementChart, type SettlementBook, type SettlementPnl } from '../funding-pnl'
import { relativeMs as offset } from '../funding-timing'
import { requestExitWindow } from '../futures'
import { formatTradeTimeMs } from '../trades'

const props = defineProps<{ at: number; data: SettlementPnl; id: number | string; token?: string; observing: boolean; confirmedExit: boolean }>()
const prints = shallowRef<SettlementBook[]>([])
const estimating = ref(false)
const error = ref('')
const controller = new AbortController()
const estimated = computed(() => !props.data.continuation.length && !!prints.value.length)
const viewport = ref<HTMLElement>()
const width = ref(900)
watch(viewport, (el, _, cleanup) => {
  if (!el) return
  const observer = new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width) width.value = Math.floor(entry.contentRect.width)
  })
  observer.observe(el)
  cleanup(() => observer.disconnect())
})
const chart = computed(() => settlementChart(props.at, estimated.value ? { ...props.data, continuation: prints.value } : props.data, width.value))
const live = computed(() => typeof props.id === 'string')
const closeLabel = computed(() => !live.value ? '模拟平仓' : props.confirmedExit ? '实际平仓' : '平仓回执')
const timestamp = (time: number) => formatTradeTimeMs(time).slice(11) + '（' + offset(time - props.at) + '）'
const exitVsIncome = computed(() => {
  const { exit, incomeTimes } = props.data
  if (!props.confirmedExit || !exit || incomeTimes?.length !== 1) return
  const diff = exit.time - incomeTimes[0]
  return diff === 0 ? '平仓与记账在同一毫秒' : '平仓比记账' + (diff > 0 ? '晚 ' : '早 ') + Math.abs(diff) + ' ms'
})
async function estimate() {
  if (!props.token || typeof props.id !== 'string' || estimating.value) return
  estimating.value = true
  error.value = ''
  try {
    prints.value = await requestExitWindow(props.token, controller.signal, props.id)
    if (!prints.value.length) error.value = '未查到同向公开成交。'
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '公开成交查询失败。'
  } finally {
    estimating.value = false
  }
}
onUnmounted(() => controller.abort())
const amount = (v: number | null) => v == null ? '—' : (v > 0 ? '+' : '') + Number(v.toFixed(6)) + ' U'
const pointer = ref<number>()
const focus = computed(() => {
  const x = pointer.value
  if (x == null || !chart.value) return
  return chart.value.lines.flatMap(line => line.dots.map(dot => ({ ...dot, after: line.after, distance: Math.abs(dot.x - x) })))
    .filter(dot => dot.range ? x > dot.range.from && x <= dot.range.to : dot.distance <= 14)
    .sort((a, b) => a.distance - b.distance)[0]
})
function inspect(event: PointerEvent) {
  const rect = (event.currentTarget as SVGSVGElement).getBoundingClientRect()
  pointer.value = width.value * (event.clientX - rect.left) / rect.width
}
</script>

<template>
  <section class="settlement-chart">
    <header>
      <strong>平仓价差盈亏 <small>未计手续费和资金费</small></strong>
      <b v-if="data.exit">{{ closeLabel }} {{ timestamp(data.exit.time) }} <span>· {{ amount(data.exit.realized) }}</span></b>
    </header>
    <div class="times">
      <span :class="{ market: data.fundingAt != null }" title="币安公开资金费率历史中的合约结算时间">
        合约结算 <b>{{ data.fundingAt == null ? '暂无记录' : timestamp(data.fundingAt) }}</b>
      </span>
      <span v-if="live" :class="{ ledger: data.incomeTimes?.length }" title="币安本账户、本合约的资金费账单时间">
        资金费记账 <b v-for="time in data.incomeTimes" :key="time">{{ timestamp(time) }}</b>
        <b v-if="!data.incomeTimes?.length">{{ data.incomeTimes == null ? '待核对' : '暂无记录' }}</b>
      </span>
      <span v-if="exitVsIncome">{{ exitVsIncome }}</span>
    </div>
    <div v-if="chart" ref="viewport" class="viewport">
      <svg :viewBox="'0 0 ' + width + ' 190'" role="img" :aria-label="'平仓价差盈亏，计划结算为 0 ms，' + (data.exit ? closeLabel + offset(data.exit.time - at) : '尚未平仓')"
        @pointermove="inspect" @pointerdown="inspect" @pointerleave="pointer = undefined">
        <rect :x="chart.start" y="28" :width="chart.one - chart.start" height="136" fill="#eff7f4" />
        <g v-for="tick in chart.ticks" :key="tick.ms">
          <line :x1="tick.x" :x2="tick.x" y1="28" y2="164" stroke="#dee7e3" />
          <text :x="tick.x" y="182" text-anchor="middle">{{ tick.label }}</text>
        </g>
        <line :x1="chart.left" :x2="chart.right" :y1="chart.zero" :y2="chart.zero" stroke="#98ada7" stroke-dasharray="4 4" />
        <line v-if="chart.fundingX != null" class="market" :x1="chart.fundingX" :x2="chart.fundingX" y1="21" y2="164" stroke="currentColor" stroke-width="1.5" />
        <line v-for="x in chart.incomeXs" :key="x" class="ledger" :x1="x" :x2="x" y1="21" y2="164" stroke="currentColor" stroke-width="1.5" stroke-dasharray="5 3" />
        <text v-if="chart.high !== chart.low" :x="chart.left - 6" y="43" text-anchor="end">{{ Number(chart.high.toPrecision(4)) }}</text>
        <text :x="chart.left - 6" :y="chart.high === chart.low ? 100 : 160" text-anchor="end">{{ Number(chart.low.toPrecision(4)) }}</text>
        <g v-for="line in chart.lines" :key="Number(line.after)" :class="{ hypothetical: line.after }">
          <path :d="line.path" :stroke-dasharray="line.after ? '5 4' : undefined" stroke="currentColor" stroke-width="2" fill="none" />
          <circle v-for="p in line.dots" :key="p.ms" :cx="p.x" :cy="p.y" :r="line.after && estimated && !p.second ? 1.5 : 2.5" fill="currentColor" />
        </g>
        <g v-if="chart.marker && data.exit" class="close-mark">
          <line :x1="chart.marker.x" :x2="chart.marker.x" y1="21" y2="165" stroke="currentColor" stroke-width="1.5" />
          <circle v-if="chart.marker.y != null" :cx="chart.marker.x" :cy="chart.marker.y" r="5.5" fill="currentColor" stroke="white" stroke-width="2" />
          <text :x="Math.min(width - 72, chart.marker.x)" y="15" text-anchor="middle">{{ closeLabel }} {{ offset(data.exit.time - at) }}</text>
        </g>
        <circle v-if="focus" :cx="focus.x" :cy="focus.y" r="5" fill="white" stroke="#263e3a" stroke-width="2" />
      </svg>
    </div>
    <footer v-if="chart">
      <span v-if="focus">{{ focus.after ? (estimated ? '公开成交估算' : '假设持有') : '持仓期间' }} ·
        <template v-if="focus.range">第 {{ focus.second }} 秒 · {{ amount(focus.range.min) }} ～ {{ amount(focus.range.max) }} · 秒内末次</template>
        <template v-else>{{ offset(focus.ms) }} · 平仓价 {{ focus.price }} ·</template>
        <b>{{ amount(focus.value) }}</b>
      </span>
      <template v-else>
        <span class="legend">持仓期间</span>
        <span v-if="estimated" class="legend hypothetical">假设持有 · 用公开成交价估算，未计盘口深度</span>
        <span v-else-if="data.continuation.length" class="legend hypothetical">平仓后 · 假设继续持有原仓位</span>
        <span v-if="observing">采集中…</span>
        <template v-else-if="data.exit && data.exit.time < at + 5000 && !data.continuation.length && !estimated">
          <span>本轮没有平仓后盘口</span>
          <button v-if="data.canEstimate && token" class="text-button" type="button" :disabled="estimating" @click="estimate">
            {{ estimating ? '查询中…' : '用公开成交估算后续波动' }}
          </button>
          <span v-if="error" class="loss" role="alert">{{ error }}</span>
        </template>
      </template>
    </footer>
  </section>
</template>

<style scoped>
.settlement-chart { min-width: 0; border-block: 1px solid var(--line); padding-block: 10px; }
header, footer, .times { display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: baseline; }
header { justify-content: space-between; font-size: 13px; color: var(--ink); }
.times { margin-top: 5px; }
.times b, header b span { white-space: nowrap; }
.market { color: #126c85; }
.ledger { color: #71489b; }
.times .market::before, .times .ledger::before { content: ''; display: inline-block; height: 12px; border-left: 2px solid; margin-right: 6px; vertical-align: -2px; }
.times .ledger::before { border-left-style: dashed; }
small { font-size: 11px; font-weight: 400; color: var(--muted); }
.viewport { container-type: inline-size; }
svg { display: block; width: 100%; height: 190px; color: var(--green); margin: 8px 0; cursor: crosshair; }
text { fill: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
@container (max-width: 650px) { text { font-size: 11px; } }
.close-mark, header b { color: #9a4d13; }
.close-mark text { fill: currentColor; font-weight: 700; }
footer { min-height: 20px; }
.legend { color: var(--green); }
.legend::before { content: ''; display: inline-block; width: 21px; border-top: 2px solid; vertical-align: middle; margin-right: 6px; }
.hypothetical { color: #546795; }
.hypothetical::before { border-top-style: dashed; }
</style>
