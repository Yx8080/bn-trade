<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import type { LeadPortfolio } from '../portfolios'
import { fetchClosedPositions, formatAmount, formatNumber, formatTradeAmount, formatTradeTime, removeManualPosition } from '../trades'
import { usePagedRows } from '../usePagedRows'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{
  entries: LeadPortfolio[]
  updatedAtById: Record<string, number>
  visible: boolean
  requestedPortfolio?: { id: string }
}>()
const emit = defineEmits<{ quote: [symbol: string]; unassign: [portfolioId: string] }>()
const selected = ref('')
const portfolioIds = computed(() => selected.value ? [selected.value] : props.entries.map(entry => entry.id))
const scope = computed(() => portfolioIds.value.join(','))
const portfolioNames = computed(() => new Map(props.entries.map(entry => [entry.id, entry.name || entry.id])))
const refresh = ref(0)
const removing = ref('')
const removeError = ref('')
const { snapshot, rows, page, loading, loadingMore, error, moreError, hasMore, scrollRevision, loadMore } =
  usePagedRows(() => scope.value, refresh, (ids, pageNumber, signal) => fetchClosedPositions(ids.split(','), pageNumber, signal),
    row => row.positionId)

function choosePortfolio(event: Event) {
  selected.value = (event.target as HTMLSelectElement).value
  removeError.value = ''
}

watch(() => props.requestedPortfolio, (request) => {
  if (!request) return
  if (selected.value && selected.value !== request.id) selected.value = ''
  else refresh.value++
  removeError.value = ''
})

async function unassign(portfolioId: string, positionId: string) {
  if (removing.value) return
  removing.value = positionId
  removeError.value = ''
  try {
    await removeManualPosition(portfolioId, positionId)
    emit('unassign', portfolioId)
    if (portfolioIds.value.includes(portfolioId)) refresh.value++
  } catch (cause) {
    if (portfolioIds.value.includes(portfolioId)) removeError.value = cause instanceof Error ? cause.message : '暂时无法撤销归集。'
  } finally {
    removing.value = ''
  }
}

const observedChanges = new Map<string, number>()
watch([scope, () => props.updatedAtById], ([key, updates], [previousKey]) => {
  let changed = false
  for (const id of portfolioIds.value) {
    const changedAt = updates[id]
    if (!changedAt || observedChanges.get(id) === changedAt) continue
    observedChanges.set(id, changedAt)
    changed = true
  }
  if (changed && key === previousKey && page.value <= 1 && !loadingMore.value) refresh.value++
}, { immediate: true })
</script>

<template>
  <div :aria-busy="loading">
    <div class="position-controls">
      <label v-if="entries.length" class="field">
        <span>带单组合</span>
        <select :value="selected" :disabled="!!removing" @change="choosePortfolio">
          <option value="">全部组合</option>
          <option v-for="entry in entries" :key="entry.id" :value="entry.id">{{ entry.name || entry.id }}</option>
        </select>
      </label>
      <p>按本地监控成交归集。盈亏为平仓成交披露值合计，手续费未单独披露。</p>
      <button class="btn small" :disabled="loading || !scope" @click="refresh++">
        <Refresh />{{ loading ? '读取中' : error ? '重试' : '刷新' }}
      </button>
    </div>
    <p v-if="error" class="notice error" role="alert">
      {{ error }}
      <span v-if="snapshot">显示 {{ formatTradeTime(snapshot.at) }} 更新的数据。</span>
    </p>
    <p v-if="removeError" class="notice error" role="alert">{{ removeError }}</p>
    <ScrollingTable v-if="!error || snapshot" label="已平仓位" :has-more="hasMore" :loading="loadingMore"
      :paused="loading || !visible" :error="moreError" :reset-key="scrollRevision" @more="loadMore">
      <table>
        <thead><tr>
          <th>交易对</th><th>持仓方向</th><th>带单组合</th><th class="numeric">平仓盈亏合计</th>
          <th class="numeric">开仓均价</th><th class="numeric">平仓均价</th><th class="numeric">平仓数量</th><th>平仓时间（UTC+8）</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.positionId">
            <td>
              <button v-if="row.symbol.endsWith('USDT')" class="text-button" @click="emit('quote', row.symbol)">{{ row.symbol }}</button>
              <strong v-else>{{ row.symbol }}</strong>
              <span v-if="row.manual" class="manual-position">
                <small>手动归集</small>
                <button type="button" class="text-button" :disabled="!!removing" @click="unassign(row.portfolioId, row.positionId)">
                  {{ removing === row.positionId ? '正在撤销…' : '撤销归集' }}
                </button>
              </span>
            </td>
            <td>{{ row.side === 'Long' ? '多仓' : row.side === 'Short' ? '空仓' : row.side || '—' }}</td>
            <td>{{ portfolioNames.get(row.portfolioId) ?? row.portfolioId }}</td>
            <td class="numeric pnl-cell" :class="{ gain: (row.closingPnl ?? 0) > 0, loss: (row.closingPnl ?? 0) < 0 }">
              {{ row.closingPnl == null ? '披露不全' : formatAmount(row.closingPnl, true) }}
              <small v-if="row.closingPnl != null">{{ row.asset }}</small>
              <small v-else-if="row.disclosedPnl != null" class="partial-disclosure">
                已披露 {{ formatAmount(row.disclosedPnl, true) }} {{ row.asset }}
              </small>
            </td>
            <td class="numeric">{{ formatTradeAmount(row.avgCost) }}</td>
            <td class="numeric">{{ formatTradeAmount(row.avgClosePrice) }}</td>
            <td class="numeric">{{ formatNumber(row.closedVolume) }}</td>
            <td class="time-cell">{{ row.closed == null ? '—' : formatTradeTime(row.closed) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!rows.length" class="blank-row" role="status">
        {{ !scope ? '添加带单组合后可查看仓位。' : loading ? '正在读取本地记录…' : '暂无已平仓位。' }}
      </p>
    </ScrollingTable>
    <div v-if="snapshot?.data.total" class="ledger-footer">
      <span>已显示 {{ rows.length }} / {{ snapshot.data.total }} 个仓位</span>
    </div>
  </div>
</template>

<style scoped>
.position-controls { display: flex; flex-wrap: wrap; align-items: end; gap: 12px 20px; padding: 16px 22px 17px; }
.position-controls label { min-width: min(220px, 100%); }
.position-controls p { flex: 1 1 260px; color: var(--muted, #53675c); font-size: 13px; }
.position-controls .btn { margin-left: auto; }
.manual-position { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.manual-position small { color: var(--muted); }
.manual-position .text-button { font-size: 12px; }
.partial-disclosure { display: block; margin-top: 4px; }
</style>
