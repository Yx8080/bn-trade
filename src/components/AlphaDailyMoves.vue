<script setup lang="ts">
import { color, pct, quote } from '../alpha'
import { shanghaiDate, type AlphaRow } from '../trades'

defineProps<{ row: AlphaRow; expanded?: boolean }>()
const sides = [
  { key: 'rise', label: '最大涨幅', empty: '无上涨日' },
  { key: 'fall', label: '最大跌幅', empty: '无下跌日' },
] as const
</script>

<template>
  <div :class="expanded ? 'week-detail' : 'week-cell'">
    <template v-if="expanded">
      <b>近 7 日单日涨跌</b>
      <p>Alpha 主交易对 {{ row.alphaPair }} · 按北京时间每天开盘至收盘计算，不含今天</p>
    </template>
    <template v-if="row.dailyMoves">
      <p v-if="expanded">{{ shanghaiDate(row.dailyMoves.from) }} 至 {{ shanghaiDate(row.dailyMoves.through - 1) }}</p>
      <div v-for="{key, label, empty} in sides" :key="key" class="move" :title="label">
        <span v-if="expanded">{{ label }}</span>
        <template v-if="row.dailyMoves[key]">
          <time :datetime="shanghaiDate(row.dailyMoves[key].time)">{{ shanghaiDate(row.dailyMoves[key].time).slice(5) }}</time>
          <b :class="color(row.dailyMoves[key].change)">{{ pct(row.dailyMoves[key].change) }}</b>
          <span v-if="expanded">开 {{ quote(row.dailyMoves[key].open) }} → 收 {{ quote(row.dailyMoves[key].close) }}</span>
        </template>
        <span v-else class="muted">{{ empty }}</span>
      </div>
    </template>
    <span v-else class="muted" title="缺少完整的 7 日行情">{{ expanded ? '缺少完整的 7 日行情' : '—' }}</span>
  </div>
</template>

<style scoped>
.week-cell, .week-detail { display: grid; gap: 3px; font-variant-numeric: tabular-nums; }
.week-cell { justify-content: end; font-size: 12px; }
.move { display: flex; align-items: baseline; gap: 8px; }
.week-cell .move { justify-content: flex-end; }
.week-cell time { margin-right: auto; font-size: 11px; }
.week-cell b { font-weight: 550; }
.week-detail { margin-bottom: 14px; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.week-detail .move { flex-wrap: wrap; gap: 0 12px; }
.week-detail .move b { min-width: 65px; }
.muted, time, .week-detail p { color: var(--muted); font-size: 12px; }
</style>
