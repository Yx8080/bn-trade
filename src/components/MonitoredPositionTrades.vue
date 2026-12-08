<script setup lang="ts">
import { computed, ref } from 'vue'
import { reportedPnl } from '../pnl'
import { fetchObservedPositionDetails, formatAmount, formatNumber, formatTradeAmount, formatTradeTime,
  tradeDirection, tradeValue, type ObservedPositionGroup } from '../trades'
import { usePagedRows } from '../usePagedRows'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{
  portfolioId: string
  group: ObservedPositionGroup
  visible: boolean
  selected: ReadonlySet<string>
  selecting: boolean
  saving: boolean
}>()
const emit = defineEmits<{ pick: [id: string, checked: boolean] }>()
const refresh = ref(0)
const { rows, loading, loadingMore, error, moreError, hasMore, scrollRevision, loadMore } = usePagedRows(
  () => `${props.portfolioId}:${props.group.groupId}:${props.group.revision}`, refresh,
  (_, page, signal) => fetchObservedPositionDetails(props.portfolioId, props.group.groupId, props.group.revision, page, signal),
  row => row.observedId,
)
const trades = computed(() => rows.value.map(row => ({ ...row, direction: tradeDirection(row), pnl: reportedPnl(row) })))
</script>

<template>
  <p v-if="error" class="notice error" role="alert">
    {{ error }} <button type="button" class="text-button" @click="refresh++">重试</button>
  </p>
  <div class="position-period">
    <span>{{ group.tradeCount }} 笔成交</span>
    <span v-if="group.openedAt != null">首次开仓 {{ formatTradeTime(group.openedAt) }}</span>
    <span v-if="group.lastOpenedAt != null">最近开仓 {{ formatTradeTime(group.lastOpenedAt) }}</span>
  </div>
  <ScrollingTable label="仓位成交明细" :has-more="hasMore" :loading="loadingMore" :paused="loading || !visible"
    :error="moreError" :reset-key="scrollRevision" @more="loadMore">
    <table>
      <thead><tr>
        <th v-if="selecting">选择</th><th>成交时间（UTC+8）</th><th>监控到时间</th><th>方向</th>
        <th class="numeric">成交均价</th><th class="numeric">成交数量</th>
        <th class="numeric">总价值</th><th class="numeric">平仓盈亏</th>
      </tr></thead>
      <tbody>
        <tr v-for="row in trades" :key="row.observedId">
          <td v-if="selecting">
            <input v-if="row.direction?.startsWith('平')" type="checkbox" :checked="selected.has(row.observedId)"
              :disabled="saving" :aria-label="`选择 ${group.symbol} ${row.direction} ${formatTradeTime(row.orderUpdateTime)}`"
              @change="emit('pick', row.observedId, ($event.target as HTMLInputElement).checked)" />
          </td>
          <td class="time-cell">{{ formatTradeTime(row.orderUpdateTime) }}</td>
          <td class="time-cell">{{ row.observedAt == null ? '未记录' : formatTradeTime(row.observedAt) }}</td>
          <td>{{ row.direction }}</td>
          <td class="numeric">{{ formatTradeAmount(row.avgPrice) }} <small>{{ group.asset }}</small></td>
          <td class="numeric">{{ formatNumber(row.executedQty) }} <small>{{ group.baseAsset }}</small></td>
          <td class="numeric">
            {{ formatTradeAmount(tradeValue(row.avgPrice, row.executedQty, row.quoteQuantity)) }} <small>{{ group.asset }}</small>
          </td>
          <td class="numeric pnl-cell" :class="{ gain: (row.pnl ?? 0) > 0, loss: (row.pnl ?? 0) < 0 }">
            {{ formatAmount(row.pnl, true) }} <small v-if="row.pnl != null">{{ group.asset }}</small>
          </td>
        </tr>
      </tbody>
    </table>
    <p v-if="!rows.length && !error" class="blank-row" role="status">
      {{ loading ? '正在读取成交…' : '暂无成交明细，请重新查询仓位。' }}
    </p>
  </ScrollingTable>
</template>

<style scoped>
.position-period { display: flex; flex-wrap: wrap; gap: 8px 20px; padding: 0 0 8px; color: var(--muted); font-size: 12px; }
input[type='checkbox'] { width: 16px; height: 16px; accent-color: #14634f; }
</style>
