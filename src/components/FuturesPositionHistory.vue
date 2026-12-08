<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { getFuturesPositionHistory, type Environment, type FuturesPositionHistory } from '../futures'
import { formatReturnRate } from '../pnl'
import { formatAmount, formatNumber, formatTradeTime } from '../trades'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{ token: string; environment: Environment; revision: number }>()
const data = ref<FuturesPositionHistory | null>(null)
const error = ref('')
const retry = ref(0)
const batchSize = 20
const visibleCount = ref(batchSize)
const rows = computed(() => data.value?.rows.slice(0, visibleCount.value) ?? [])
const incomplete = computed(() => data.value?.rows.some(row => row.openedAt === null))
const amount = (value: string | null) => value === null ? null : Number(value)

watch([() => props.token, () => props.environment, () => props.revision, retry], async ([token, environment], _, cleanup) => {
  data.value = null
  error.value = ''
  visibleCount.value = batchSize
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const result = await getFuturesPositionHistory(token, environment, controller.signal)
    if (controller.signal.aborted) return
    if (result.environment !== environment || !Array.isArray(result.rows)) throw Error('返回的仓位历史与当前账户环境不一致。')
    data.value = result
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取仓位历史失败。'
  }
}, { immediate: true })
</script>

<template>
  <section class="position-history" aria-label="合约仓位历史" :aria-busy="!data && !error">
    <div class="history-info">
      <span>最近 7 天完全平仓 · 所有交易对</span>
      <span v-if="data">截至 {{ formatTradeTime(data.asOf) }} UTC+8</span>
    </div>
    <p v-if="error" class="notice warning" role="status">
      {{ error }} <button type="button" class="text-button" @click="retry++">重新读取</button>
    </p>
    <p v-else-if="!data" class="blank-row" role="status">正在读取账户成交并核对仓位…</p>
    <template v-else>
      <p v-if="incomplete" class="notice warning" role="status">部分仓位的开仓成交超出币安可查询的历史范围，相关汇总显示为「—」。</p>
      <ScrollingTable v-if="rows.length" label="完全平仓明细" :has-more="visibleCount < data.rows.length"
        @more="visibleCount += batchSize">
        <table>
          <thead><tr>
            <th scope="col">合约</th><th scope="col">方向</th><th scope="col" class="numeric">已实现盈亏</th>
            <th scope="col" class="numeric">收益率（估算）</th>
            <th scope="col" class="numeric">开仓均价</th><th scope="col" class="numeric">平仓均价</th>
            <th scope="col" class="numeric">已平仓量</th><th scope="col">开仓时间</th><th scope="col">平仓时间</th>
          </tr></thead>
          <tbody><tr v-for="row in rows" :key="row.id">
            <td><strong>{{ row.symbol }}</strong></td>
            <td>{{ row.direction === 'LONG' ? '多仓' : '空仓' }}</td>
            <td class="numeric pnl-cell" :class="{ gain: Number(row.realizedPnl) > 0, loss: Number(row.realizedPnl) < 0 }">
              {{ formatAmount(amount(row.realizedPnl)) }} <small v-if="row.realizedPnl !== null && row.asset">{{ row.asset }}</small>
            </td>
            <td class="numeric pnl-cell" :class="{ gain: (row.roi ?? 0) > 0, loss: (row.roi ?? 0) < 0 }"
              :title="row.roiLeverage == null ? '缺少可用于估算的杠杆或开仓成交' : `按当前 ${row.roiLeverage} 倍杠杆估算`">
              {{ formatReturnRate(row.roi) }}
            </td>
            <td class="numeric">{{ formatNumber(amount(row.avgEntryPrice)) }}</td>
            <td class="numeric">{{ formatNumber(amount(row.avgClosePrice)) }}</td>
            <td class="numeric">{{ formatNumber(amount(row.closedQuantity)) }}</td>
            <td>{{ row.openedAt === null ? '—' : formatTradeTime(row.openedAt) }}</td>
            <td>{{ formatTradeTime(row.closedAt) }}</td>
          </tr></tbody>
        </table>
      </ScrollingTable>
      <p v-else class="blank-row">最近 7 天没有完全平仓的仓位。</p>
      <div v-if="rows.length" class="ledger-footer history-footer">
        <span>共 {{ data.rows.length }} 个仓位 · 收益率按当前杠杆估算，手续费和资金费另计</span>
      </div>
    </template>
  </section>
</template>

<style scoped>
.history-info { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 18px; padding: 14px 21px; color: var(--muted); font-size: 12px; }
.position-history .notice { margin-inline: 20px; }
.position-history table { min-width: 1000px; }
.history-footer { flex-wrap: wrap; gap: 8px; }
@media (max-width: 600px) { .history-info { padding-inline: 15px; } }
</style>
