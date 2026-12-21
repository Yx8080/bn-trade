<script setup lang="ts">
import { computed } from 'vue'
import { color, pct, priceChange, quote, type ActiveRound } from '../alpha'
import { formatTradeTime } from '../trades'

const props = defineProps<{ round: ActiveRound; price?: number | null; compact?: boolean }>()
const change = computed(() => priceChange(props.price, props.round.price))
const r = computed(() => props.round.range)
const clock = (at: number) => formatTradeTime(at).slice(5)
</script>

<template>
  <div class="round-range" :class="{ compact }">
    <span v-if="!compact">首次发现 <b>{{ quote(round.detectedPrice) }}</b><small>{{ clock(round.detectedAt) }}</small></span>
    <span>{{ round.kind === 'extended' ? '首次观察' : '首次触发' }} <b>{{ quote(round.price) }}</b><small v-if="!compact">{{ clock(round.at) }}</small></span>
    <span>{{ round.kind === 'extended' ? '观察后' : '触发后' }} <b :class="color(change)">{{ pct(change) }}</b><small v-if="!compact">现价 {{ quote(price) }}</small></span>
    <span :title="'最高价 ' + quote(r?.high)">最大涨幅 <b :class="color(r?.rise)">{{ pct(r?.rise) }}</b>
      <small v-if="!compact">最高 {{ quote(r?.high) }}</small></span>
    <span :title="'最低价 ' + quote(r?.low)">最大跌幅 <b :class="color(r?.fall)">{{ pct(r?.fall) }}</b>
      <small v-if="!compact">最低 {{ quote(r?.low) }}</small></span>
    <span v-if="!compact">{{ round.kind === 'short' ? '压力位' : '支撑位' }} <b>{{ quote(round.level) }}</b>
      <small>{{ round.weakAt ? '转弱 ' + clock(round.weakAt) : round.recoveredAt ? '恢复 ' + clock(round.recoveredAt) : '按合约报价' }}</small>
    </span>
    <span v-if="r?.partial" class="gap">部分成交待补</span>
  </div>
</template>

<style scoped>
.round-range { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 12px 6px; padding: 13px 0; font-size: 12px; color: var(--muted); }
.round-range b { display: block; font-size: 15px; margin: 4px 0; font-weight: 620; }
.round-range b:not(.gain,.loss) { color: var(--ink, #1e3530); }
.round-range small { display: block; font-size: 11px; }
.round-range.compact { display: flex; gap: 8px 24px; flex-wrap: wrap; padding: 0; }
.compact b { display: inline; margin-left: 4px; font-size: 13px; }
.gap { color: #955b0b; }
@media(max-width: 480px) { .round-range { grid-template-columns: repeat(2,minmax(0,1fr)); } }
</style>
