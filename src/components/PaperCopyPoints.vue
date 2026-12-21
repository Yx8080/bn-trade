<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatNumber, formatPnlAmount, formatTradeTime, type PaperCopyFill } from '../trades'

const props = defineProps<{ fills: PaperCopyFill[]; selected?: number }>()
const emit = defineEmits<{ locate: [fill: PaperCopyFill] }>()
const hover = ref<number>()
const clock = (at: number) => formatTradeTime(at).slice(11)
const extent = computed(() => {
  let low = Infinity
  let high = -Infinity
  for (const f of props.fills) {
    low = Math.min(low, f.price)
    high = Math.max(high, f.price)
  }
  const start = props.fills[0].executedAt
  const end = props.fills.at(-1)!.executedAt
  return { low, high, start, end }
})
const points = computed(() => {
  const { low, high, start, end } = extent.value
  return props.fills.map((fill, index) => ({
    fill,
    x: end === start ? index / (props.fills.length - 1) : (fill.executedAt - start) / (end - start),
    y: high === low ? 0.5 : (high - fill.price) / (high - low),
    kind: fill.action === 'open' || fill.action === 'add' ? 'in' : fill.net > 0 ? 'gain' : fill.net < 0 ? 'loss' : 'muted',
  }))
})
const active = computed(() => hover.value == null
  ? props.selected == null ? undefined : points.value.find(p => p.fill.id === props.selected)
  : points.value[hover.value])

function nearest(event: MouseEvent) {
  const box = (event.currentTarget as SVGSVGElement).getBoundingClientRect()
  const x = event.clientX - box.left
  const y = event.clientY - box.top
  let shortest = Infinity
  let index = 0
  for (const [i, point] of points.value.entries()) {
    const distance = (point.x * box.width - x) ** 2 + (point.y * box.height - y) ** 2
    if (distance < shortest) {
      index = i
      shortest = distance
    }
  }
  return index
}
</script>

<template>
  <div class="plot">
    <div class="legend">
      <strong>成交点位</strong>
      <span class="in">● 开仓 / 加仓</span><span class="gain">● 盈利退出</span><span class="loss">● 亏损退出</span>
      <span v-if="active" class="readout">
        {{ clock(active.fill.executedAt) }} · {{ { open: '开仓', add: '加仓', reduce: '减仓', close: '平仓' }[active.fill.action] }}
        {{ formatNumber(active.fill.price) }} · 本笔 {{ formatPnlAmount(active.fill.net, true) }} USD
      </span>
      <span v-else class="readout muted">点击成交点定位明细</span>
    </div>
    <div class="chart">
      <div class="scale">
        <span>{{ formatNumber(extent.high) }}</span>
        <span v-if="extent.low !== extent.high">{{ formatNumber(extent.low) }}</span>
      </div>
      <svg role="img" aria-label="按模拟成交时间和价格绘制的开仓、加仓和退出点位"
        @pointermove="hover = nearest($event)" @pointerleave="hover = undefined"
        @click="emit('locate', fills[nearest($event)])">
        <line v-for="y in [0, 50, 100]" :key="y" x1="0" x2="100%" :y1="y + '%'" :y2="y + '%'" stroke="#e7edea" stroke-dasharray="4 4" />
        <circle v-for="point in points" :key="point.fill.id" :cx="point.x * 100 + '%'" :cy="point.y * 100 + '%'"
          :class="point.kind" r="2.7" fill-opacity=".78" />
        <circle v-for="point in [points[0], points[points.length - 1]]" :key="'edge' + point.fill.id"
          :cx="point.x * 100 + '%'" :cy="point.y * 100 + '%'" r="5" :class="point.kind" stroke="white" stroke-width="1.5" />
        <circle v-if="active" :cx="active.x * 100 + '%'" :cy="active.y * 100 + '%'" r="7" fill="none" stroke="#173331" stroke-width="1.5" />
      </svg>
      <div class="axis"><span>{{ clock(extent.start) }}</span>
        <span>{{ extent.start === extent.end ? '同一时刻，按成交顺序排列' : clock((extent.start + extent.end) / 2) }}</span>
        <span>{{ clock(extent.end) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.plot { margin-top: 14px; }
.legend { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; }
.legend strong { font-size: 13px; }
.in { color: #3b69a6; }
.readout { margin-left: auto; }
.chart { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 14px; margin: 14px 10px 0 0; font-size: 11px; color: var(--muted); }
.scale { display: flex; flex-direction: column; justify-content: space-between; text-align: right; margin-block: -6px; }
.scale:has(:only-child) { justify-content: center; }
svg { width: 100%; height: clamp(70px, 10vh, 120px); overflow: visible; cursor: crosshair; }
.axis { grid-column: 2; display: flex; justify-content: space-between; }
@media (max-width: 700px) {
  .legend { gap: 4px 8px; }
  .readout { margin-left: 0; flex-basis: 100%; }
}
</style>
