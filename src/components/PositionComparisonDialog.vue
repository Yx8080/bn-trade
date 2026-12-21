<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { getPositionComparison, type PositionComparison } from '../futures'
import { leadSourceNames, portfolioDisplayId, portfolioDisplayName, type LeadPortfolio } from '../portfolios'
import { formatNumber, formatTradeAmount } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ token: string; symbol: string; entries: LeadPortfolio[] }>()
const emit = defineEmits<{ close: [] }>()
const result = shallowRef<PositionComparison>()
const error = ref('')
const names = computed(() => new Map(props.entries.map(entry => [entry.id, portfolioDisplayName(entry)])))
let request: AbortController | undefined
let timer: number | undefined

async function refresh() {
  if (request || document.hidden) return
  const current = new AbortController()
  request = current
  try {
    const data = await getPositionComparison(props.token, props.symbol, current.signal)
    if (current.signal.aborted) return
    if (!Array.isArray(data?.rows)) throw new Error('监控持仓格式有误，请刷新后重试。')
    result.value = data
    error.value = ''
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取监控持仓失败。'
  } finally {
    if (request === current) request = undefined
  }
}

onMounted(() => {
  void refresh()
  timer = window.setInterval(refresh, 5_000)
  document.addEventListener('visibilitychange', refresh)
})
onUnmounted(() => {
  request?.abort()
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
})

const pnlText = (value: number | null) => (value != null && value > 0 ? '+' : '') + formatTradeAmount(value)
</script>

<template>
  <WorkspaceDialog class="comparison-dialog" :title="symbol + ' · 监控持仓'" @close="emit('close')">
    <p v-if="error" class="notice warning" role="status">{{ error }}
      <button type="button" class="text-button" @click="refresh">重试</button>
    </p>
    <p v-if="!result && !error" class="comparison-note" role="status">正在读取监控持仓…</p>
    <template v-if="result">
      <table v-if="result.rows.length" class="comparison-table" aria-label="同标的当前持仓">
        <colgroup>
          <col class="comparison-owner" />
          <col class="comparison-side" />
          <col class="comparison-value" />
          <col class="comparison-value" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">组合</th>
            <th scope="col">方向</th>
            <th scope="col" class="numeric">开仓均价</th>
            <th scope="col" class="numeric">当前浮盈亏</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in result.rows" :key="row.id">
            <td>
              <strong>{{ names.get(row.portfolioId) ?? portfolioDisplayId(row.portfolioId) }}</strong>
              <small>{{ leadSourceNames[row.source] }} · {{ row.symbol }}</small>
            </td>
            <td>
              <span v-if="row.side === 'LONG'" class="holding-direction holding-long">开多</span>
              <span v-else-if="row.side === 'SHORT'" class="holding-direction holding-short">开空</span>
              <span v-else>—</span>
            </td>
            <td class="numeric">
              {{ formatNumber(row.entryPrice) }}
              <small v-if="row.entryPrice != null && row.priceAsset">{{ row.priceAsset }}</small>
            </td>
            <td class="numeric pnl-cell" :class="{ gain: (row.pnl ?? 0) > 0, loss: (row.pnl ?? 0) < 0 }">
              <strong>{{ pnlText(row.pnl) }}</strong>
              <small v-if="row.pnl != null">{{ row.pnlAsset }}<template v-if="row.source === 'binance'"> · 估算</template></small>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else class="comparison-note">当前暂无可查看的同标的持仓。</p>
      <p v-if="result.unavailableCount" class="comparison-note">{{ result.unavailableCount }} 个组合的持仓数据待更新。</p>
    </template>
  </WorkspaceDialog>
</template>

<style scoped>
.comparison-dialog { width: min(660px, calc(100vw - 24px)); }
.comparison-table { width: 100%; table-layout: fixed; }
.comparison-owner { width: 34%; }
.comparison-side { width: 13%; }
.comparison-value { width: 26.5%; }
.comparison-table :is(th, td) { padding: 10px 8px; white-space: normal; overflow-wrap: anywhere; }
.comparison-table :is(th, td):first-child { padding-left: 0; }
.comparison-table :is(th, td):last-child { padding-right: 0; }
.comparison-table small { display: block; margin-top: 2px; color: var(--muted); font-size: 11px; }
.comparison-note { margin: 12px 0 0; color: var(--muted); font-size: 13px; }
.holding-direction { display: inline-block; padding: 2px 5px; border-radius: 4px; font-size: 12px; white-space: nowrap; }
.holding-long { color: #166044; background: #e5f5eb; }
.holding-short { color: #793152; background: #f8eaf0; }
@media (max-width: 500px) {
  .comparison-table :is(th, td) { padding-inline: 4px; }
  .comparison-table th { font-size: 11px; }
  .comparison-owner { width: 33%; }
  .comparison-side { width: 17%; }
  .comparison-value { width: 25%; }
}
</style>
