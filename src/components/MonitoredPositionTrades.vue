<script setup lang="ts">
import { computed, ref } from 'vue'
import { reportedPnl } from '../pnl'
import { createManualPosition, fetchObservedPositionDetails, formatAmount, formatNumber, formatTradeAmount, formatTradeTime,
  tradeDirection, tradeValue, type ObservedPositionGroup } from '../trades'
import { usePagedRows } from '../usePagedRows'
import ScrollingTable from './ScrollingTable.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{
  portfolioId: string
  name: string
  group: ObservedPositionGroup
  visible: boolean
  manual: boolean
  embedded?: boolean
}>()
const emit = defineEmits<{ close: []; archived: [portfolioId: string] }>()
const selecting = ref(props.manual && props.group.status === 'unmatched')
const selected = ref(new Set<string>())
const saving = ref(false)
const manualError = ref('')
const title = computed(() => selecting.value ? '手动归集' : props.group.openedAt == null ? '平仓成交明细' : '开仓成交明细')
const refresh = ref(0)
const { rows, loading, loadingMore, error, moreError, hasMore, scrollRevision, loadMore } = usePagedRows(
  () => `${props.portfolioId}:${props.group.groupId}:${props.group.revision}`, refresh,
  (_, page, signal) => fetchObservedPositionDetails(props.portfolioId, props.group.groupId, props.group.revision, page, signal),
  row => row.observedId,
)
const trades = computed(() => rows.value.map(row => ({ ...row, direction: tradeDirection(row), pnl: reportedPnl(row) })))

function pick(id: string, checked: boolean) {
  if (checked) selected.value.add(id)
  else selected.value.delete(id)
  manualError.value = ''
}

function cancelSelection() {
  selecting.value = false
  selected.value.clear()
  manualError.value = ''
}

async function savePosition() {
  if (!selecting.value || !selected.value.size || saving.value) return
  saving.value = true
  manualError.value = ''
  try {
    await createManualPosition(props.portfolioId, [...selected.value])
    emit('archived', props.portfolioId)
  } catch (cause) {
    manualError.value = cause instanceof Error ? cause.message : '暂时无法归集所选成交。'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <component :is="embedded ? 'section' : WorkspaceDialog" :class="embedded ? 'monitor-trade-inline' : 'monitor-trade-dialog'"
    v-bind="embedded ? { 'aria-label': title } : { title }" @close="!saving && emit('close')">
    <h3 v-if="embedded">{{ title }}</h3>
    <p class="dialog-description">
      {{ group.symbol }} · {{ name }} · 币安
      <template v-if="group.positionSide"> · {{ group.positionSide === 'LONG' ? '多仓' : '空仓' }}</template>
    </p>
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
                @change="pick(row.observedId, ($event.target as HTMLInputElement).checked)" />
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
    <p v-if="manualError" class="notice error" role="alert">{{ manualError }}</p>
    <div v-if="selecting" class="dialog-actions manual-selection">
      <p role="status">请勾选已确认全平的平仓成交。已选 {{ selected.size }} 笔。</p>
      <button type="button" class="btn small" :disabled="saving" @click="cancelSelection">取消</button>
      <button type="button" class="btn primary small" :disabled="!selected.size || saving" @click="savePosition">
        {{ saving ? '正在归集…' : '归集到已平仓位' }}
      </button>
    </div>
  </component>
</template>

<style scoped>
.monitor-trade-dialog { width: min(1040px, calc(100% - 28px)); }
.monitor-trade-dialog :deep(.scrolling-table) { max-height: min(47vh, 450px); }
.monitor-trade-inline h3 { margin: 0 0 6px; font-size: 18px; }
.position-period { display: flex; flex-wrap: wrap; gap: 8px 20px; padding: 0 0 8px; color: var(--muted); font-size: 12px; }
.manual-selection { flex-wrap: wrap; }
.manual-selection p { flex: 1 1 auto; margin: 0; color: var(--muted); font-size: 13px; }
input[type='checkbox'] { width: 16px; height: 16px; accent-color: #14634f; }
</style>
