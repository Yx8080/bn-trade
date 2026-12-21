<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import { isBinancePortfolioId } from '../../shared/lead-portfolios.js'
import { leadSourceNames, portfolioDisplayName, type MonitorPortfolio } from '../portfolios'
import { fetchClosedPositions, fetchObservedPositionGroups, formatAmount, formatNumber, formatTradeAmount, formatTradeTime,
  removeManualPosition } from '../trades'
import type { MonitoredPosition } from '../usePortfolioHistory'
import MonitoredPositionsTable from './MonitoredPositionsTable.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{
  entries: MonitorPortfolio[]
  updatedAtById: Record<string, number>
  visible: boolean
}>()
const emit = defineEmits<{ quote: [symbol: string]; updated: [portfolioId: string] }>()
const selected = ref('')
const portfolioIds = computed(() => selected.value ? [selected.value] : props.entries.map(entry => entry.id))
const scope = computed(() => portfolioIds.value.join(','))
const portfolioNames = computed(() => new Map(props.entries.map(entry => [entry.id, portfolioDisplayName(entry)])))
const refresh = ref(0)
const removing = ref('')
const removeError = ref('')
const snapshot = shallowRef<{ rows: Awaited<ReturnType<typeof fetchClosedPositions>>['rows']; at: number }>()
const rows = computed(() => snapshot.value?.rows ?? [])
const disclosedTotals = computed(() => {
  const totals = new Map<string, number>()
  for (const row of rows.value) {
    const pnl = row.closingPnl ?? row.disclosedPnl
    if (row.asset && pnl != null) totals.set(row.asset, (totals.get(row.asset) ?? 0) + pnl)
  }
  return [...totals].sort(([a], [b]) => a.localeCompare(b))
})
const loading = ref(false)
const error = ref('')
watch([scope, refresh], async ([key], [previous], onCleanup) => {
  if (key !== previous) snapshot.value = undefined
  error.value = ''
  loading.value = Boolean(key)
  if (!key) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const result = await fetchClosedPositions(key.split(','), request.signal)
    if (!request.signal.aborted) snapshot.value = { rows: result.rows, at: Date.now() }
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取本地记录。'
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}, { immediate: true })

function choosePortfolio(event: Event) {
  selected.value = (event.target as HTMLSelectElement).value
  removeError.value = ''
}

const pendingOpen = ref(false)
const pendingIds = computed(() => portfolioIds.value.filter(isBinancePortfolioId))
const pendingRows = shallowRef<MonitoredPosition[]>([])
const pendingError = ref('')
const pendingLoading = ref(false)
watch(() => props.visible, visible => { if (!visible) pendingOpen.value = false })
watch([pendingOpen, pendingIds], async ([open, ids], _, onCleanup) => {
  pendingRows.value = []
  pendingError.value = ''
  pendingLoading.value = open && ids.length > 0
  if (!pendingLoading.value) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  const endTime = Date.now()
  try {
    const groups = await Promise.all(ids.map(async portfolioId => {
      const data = await fetchObservedPositionGroups({ portfolioId, startTime: 0, endTime, status: 'unmatched' }, request.signal)
      return data.list.map(row => ({ ...row, portfolioId, key: portfolioId + ':' + row.groupId }))
    }))
    if (!request.signal.aborted) pendingRows.value = groups.flat().sort((a, b) => b.updatedAt - a.updatedAt)
  } catch (cause) {
    if (!request.signal.aborted) pendingError.value = cause instanceof Error ? cause.message : '暂时无法读取待归集记录。'
  } finally {
    if (!request.signal.aborted) pendingLoading.value = false
  }
})

function onPendingArchived(portfolioId: string) {
  pendingOpen.value = false
  emit('updated', portfolioId)
  refresh.value++
}

async function unassign(portfolioId: string, positionId: string) {
  if (removing.value) return
  removing.value = positionId
  removeError.value = ''
  try {
    await removeManualPosition(portfolioId, positionId)
    emit('updated', portfolioId)
    if (portfolioIds.value.includes(portfolioId)) refresh.value++
  } catch (cause) {
    if (portfolioIds.value.includes(portfolioId)) removeError.value = cause instanceof Error ? cause.message : '暂时无法撤销归集。'
  } finally {
    removing.value = ''
  }
}

const observedChanges = new Map<string, number>()
let dirty = false
let refreshTimer: number | undefined
watch([scope, () => props.updatedAtById, () => props.visible, loading], ([key, updates], [previousKey]) => {
  if (key !== previousKey) {
    window.clearTimeout(refreshTimer)
    refreshTimer = undefined
    observedChanges.clear()
    dirty = false
  }
  for (const id of portfolioIds.value) {
    const changedAt = updates[id]
    if (!changedAt || observedChanges.get(id) === changedAt) continue
    observedChanges.set(id, changedAt)
    if (key === previousKey) dirty = true
  }
  if (!dirty || !props.visible || loading.value || refreshTimer !== undefined) return
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined
    if (!dirty || !props.visible || loading.value) return
    dirty = false
    refresh.value++
  }, 1_000)
}, { immediate: true })
onScopeDispose(() => window.clearTimeout(refreshTimer))
</script>

<template>
  <div :aria-busy="loading">
    <div class="position-controls">
      <label v-if="entries.length" class="field">
        <span>带单组合</span>
        <select :value="selected" :disabled="!!removing" @change="choosePortfolio">
          <option value="">全部组合</option>
          <option v-for="entry in entries" :key="entry.id" :value="entry.id">{{ portfolioNames.get(entry.id) }} · {{ leadSourceNames[entry.source] }}</option>
        </select>
      </label>
      <p v-if="snapshot" class="closed-count" role="status">{{ rows.length }} 个平仓记录</p>
      <div v-if="disclosedTotals.length" class="closed-pnl-totals">
        <span>已平仓披露盈亏</span>
        <strong v-for="[asset, pnl] in disclosedTotals" :key="asset" :class="{ gain: pnl > 0, loss: pnl < 0 }">
          {{ formatAmount(pnl, true) }} {{ asset }}
        </strong>
      </div>
      <div class="closed-actions">
        <button v-if="pendingIds.length" type="button" class="btn small" aria-haspopup="dialog" @click="pendingOpen = true">待归集</button>
        <button type="button" class="btn small" :disabled="loading || !scope" @click="refresh++">
          <Refresh />{{ loading ? '读取中' : error ? '重试' : '刷新' }}
        </button>
      </div>
    </div>
    <p v-if="error" class="notice error" role="alert">
      {{ error }}
      <span v-if="snapshot">显示 {{ formatTradeTime(snapshot.at) }} 更新的数据。</span>
    </p>
    <p v-if="removeError" class="notice error" role="alert">{{ removeError }}</p>
    <div v-if="!error || snapshot" class="monitor-records">
      <table class="monitor-table closed-monitor-table" role="table" aria-label="已平仓位">
        <thead><tr>
          <th>交易对</th><th>持仓方向</th><th>监控来源</th><th>带单组合</th><th class="numeric">平仓盈亏</th>
          <th class="numeric">开仓均价</th><th class="numeric">平仓均价</th><th class="numeric">平仓数量</th>
          <th>平仓时间（UTC+8）</th><th>监控到时间</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.portfolioId + ':' + row.positionId">
            <td data-label="交易对">
              <button v-if="(row.source ?? 'binance') === 'binance' && row.symbol.endsWith('USDT')" class="text-button"
                @click="emit('quote', row.symbol)">{{ row.symbol }}</button>
              <strong v-else>{{ row.symbol }}</strong>
              <span v-if="row.manual" class="manual-position">
                <small>手动归集</small>
                <button type="button" class="text-button" :disabled="!!removing" @click="unassign(row.portfolioId, row.positionId)">
                  {{ removing === row.positionId ? '正在撤销…' : '撤销归集' }}
                </button>
              </span>
            </td>
            <td data-label="持仓方向">{{ row.side === 'Long' ? '多仓' : row.side === 'Short' ? '空仓' : row.side || '—' }}</td>
            <td data-label="监控来源"><span class="monitor-source">{{ leadSourceNames[row.source ?? 'binance'] }}</span></td>
            <td data-label="带单组合">{{ portfolioNames.get(row.portfolioId) ?? row.portfolioId }}</td>
            <td class="numeric pnl-cell" data-label="平仓盈亏" :class="{ gain: (row.closingPnl ?? 0) > 0, loss: (row.closingPnl ?? 0) < 0 }">
              {{ row.closingPnl == null ? row.source === 'hyperliquid' ? '记录不全' : '披露不全' : formatAmount(row.closingPnl, true) }}
              <small v-if="row.closingPnl != null">{{ row.asset }}</small>
              <small v-else-if="row.disclosedPnl != null" class="partial-disclosure">
                已披露 {{ formatAmount(row.disclosedPnl, true) }} {{ row.asset }}
              </small>
            </td>
            <td class="numeric" data-label="开仓均价">{{ formatTradeAmount(row.avgCost) }}</td>
            <td class="numeric" data-label="平仓均价">{{ formatTradeAmount(row.avgClosePrice) }}</td>
            <td class="numeric" data-label="平仓数量">{{ formatNumber(row.closedVolume) }} <small v-if="row.source === 'okx' && row.closedVolume != null">张</small></td>
            <td class="time-cell" data-label="平仓时间">{{ row.closed == null ? '—' : formatTradeTime(row.closed) }}</td>
            <td class="time-cell" data-label="监控到时间">{{ row.observedAt == null ? '未记录' : formatTradeTime(row.observedAt) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!rows.length" class="blank-row" role="status">
        {{ !scope ? '添加带单组合后可查看仓位。' : loading ? '正在读取本地记录…' : '暂无已平仓位。' }}
      </p>
    </div>
  </div>
  <WorkspaceDialog v-if="pendingOpen" title="待归集平仓记录" drawer @close="pendingOpen = false">
    <MonitoredPositionsTable v-if="pendingRows.length" :rows="pendingRows" :names="portfolioNames"
      :visible="visible" @quote="emit('quote', $event)" @archived="onPendingArchived" />
    <p v-else class="blank-row" :role="pendingError ? 'alert' : 'status'">
      {{ pendingError || (pendingLoading ? '正在读取待归集记录…' : '当前组合暂无待归集记录。') }}
    </p>
  </WorkspaceDialog>
</template>

<style scoped>
.position-controls { display: flex; flex-wrap: wrap; align-items: end; gap: 12px 20px; padding: 16px 22px 17px; }
.position-controls label { min-width: min(220px, 100%); }
.closed-count { color: var(--muted); font-size: 12px; }
.closed-pnl-totals, .closed-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px; }
.closed-pnl-totals { color: var(--muted); font-size: 12px; }
.closed-pnl-totals strong { white-space: nowrap; }
.closed-actions { margin-inline-start: auto; }
.manual-position { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.manual-position small { color: var(--muted); }
.manual-position .text-button { font-size: 12px; }
.partial-disclosure { display: block; margin-top: 4px; }
</style>
