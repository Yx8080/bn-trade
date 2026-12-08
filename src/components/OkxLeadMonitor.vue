<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { EditPen, Search, Timer } from '@element-plus/icons-vue'
import { okxLeadCode, okxLeadUrl } from '../../shared/lead-portfolios.js'
import type { LeadPortfolio } from '../portfolios'
import { fetchOkxLeadPositions, fetchOkxLeadStatus, formatAmount, formatNumber, formatTradeAmount, formatTradeTime,
  type OkxLeadKind, type OkxLeadStatus } from '../trades'
import { usePagedRows } from '../usePagedRows'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{ entries: LeadPortfolio[] }>()
const emit = defineEmits<{ edit: [] }>()
const selected = ref('')
const kind = ref<OkxLeadKind>('current')
const symbolInput = ref('')
const symbol = ref('')
const revision = ref(0)
const states = shallowRef<OkxLeadStatus[]>([])
const statusError = ref('')
const ids = computed(() => props.entries.map(entry => entry.id))
const visibleIds = computed(() => selected.value ? [selected.value] : ids.value)
const names = computed(() => new Map(props.entries.map(entry => [entry.id, entry.name || okxLeadCode(entry.id)])))
const name = (id: string) => names.value.get(id) ?? okxLeadCode(id)
const closed = computed(() => kind.value === 'closed')
const scope = computed(() => visibleIds.value.length ? JSON.stringify({ portfolioIds: visibleIds.value, kind: kind.value, symbol: symbol.value }) : '')
const { rows, page, loading, loadingMore, error, moreError, hasMore, scrollRevision, loadMore, snapshot } =
  usePagedRows(() => scope.value, revision, (query, pageNumber, signal) => fetchOkxLeadPositions(JSON.parse(query), pageNumber, signal),
    row => `${row.portfolioId}:${row.positionId}`)
const byId = computed(() => new Map(states.value.map(state => [state.portfolioId, state[kind.value]])))
const activeStates = computed(() => visibleIds.value.map(id => {
  const state = byId.value.get(id)
  return { id, error: state?.error, lastSuccessAt: state?.lastSuccessAt }
}))
const failures = computed(() => activeStates.value.filter(state => state.error))
const syncing = computed(() => activeStates.value.some(state => !state.error && !state.lastSuccessAt))
const lastSample = computed(() => Math.max(0, ...activeStates.value.map(state => state.lastSuccessAt ?? 0)))
const sampleVersion = computed(() => activeStates.value.map(state => state.lastSuccessAt ?? 0).join(','))
watch([scope, sampleVersion], ([key, version], [previousKey, previousVersion]) => {
  if (key === previousKey && version !== previousVersion && page.value <= 1 && !loadingMore.value) revision.value++
})

const controller = new AbortController()
let timer: number | undefined
async function refreshStatus() {
  try {
    const result = await fetchOkxLeadStatus(ids.value, controller.signal)
    if (controller.signal.aborted) return
    states.value = result
    statusError.value = ''
  } catch (cause) {
    if (controller.signal.aborted) return
    statusError.value = cause instanceof Error ? cause.message : '无法读取欧易带单监控状态。'
  }
  timer = window.setTimeout(refreshStatus, 5_000)
}
if (ids.value.length) void refreshStatus()
onScopeDispose(() => {
  controller.abort()
  window.clearTimeout(timer)
})

function search() {
  if (symbol.value === symbolInput.value) revision.value++
  else symbol.value = symbolInput.value
}

const displayTime = (value: number | null) => value == null ? '—' : formatTradeTime(value)
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>带单监控</h1>
      <p>查看欧易合约带单员公开的当前仓位与平仓历史。</p>
    </div>
    <button type="button" class="btn" @click="emit('edit')"><EditPen />管理带单员</button>
  </header>

  <section v-if="entries.length" class="panel ledger-card" aria-label="欧易带单仓位">
    <div class="ledger-heading ledger-tab-header">
      <div class="ledger-tabs" role="group" aria-label="欧易仓位状态">
        <button type="button" :aria-pressed="!closed" @click="kind = 'current'">当前带单</button>
        <button type="button" :aria-pressed="closed" @click="kind = 'closed'">平仓历史</button>
      </div>
      <span class="status" :class="{ active: !statusError && !failures.length && !syncing }"><i></i>
        {{ statusError ? '状态读取失败' : failures.length ? '同步异常' : syncing ? '同步中' : '后台监控中' }}
      </span>
    </div>
    <form class="filters" @submit.prevent="search">
      <label class="field">
        <span>带单员</span>
        <select v-model="selected">
          <option value="">全部带单员</option>
          <option v-for="entry in entries" :key="entry.id" :value="entry.id">{{ name(entry.id) }}</option>
        </select>
      </label>
      <label class="field">
        <span>交易对</span>
        <input v-model.trim="symbolInput" type="search" placeholder="如 BTC 或 BTC-USDT" maxlength="64" autocomplete="off" spellcheck="false" />
      </label>
      <div class="filter-actions"><button type="submit" class="btn primary"><Search />查询</button></div>
    </form>
    <p v-if="statusError" class="notice warning" role="status">{{ statusError }}</p>
    <p v-for="state in failures" :key="state.id" class="notice warning" role="status">
      <a :href="okxLeadUrl(state.id)" class="trader-link" target="_blank" rel="noopener noreferrer">{{ name(state.id) }}</a>
      · {{ state.error }}
      <span v-if="state.lastSuccessAt">上次成功采样 {{ displayTime(state.lastSuccessAt) }}。</span>
    </p>
    <p v-if="error" class="notice error" role="alert">{{ error }} <button type="button" class="text-button" @click="revision++">重试</button></p>

    <ScrollingTable :label="closed ? '欧易平仓历史' : '欧易当前带单'" :has-more="hasMore" :loading="loadingMore"
      :paused="loading" :error="moreError" :reset-key="scrollRevision" @more="loadMore">
      <table>
        <thead>
          <tr>
            <th>交易对</th><th>带单员</th><th>方向</th><th class="numeric">数量（张）</th>
            <th class="numeric">开仓均价</th><th class="numeric">{{ closed ? '平仓均价' : '标记价' }}</th>
            <th class="numeric">{{ closed ? '平仓盈亏' : '未实现盈亏' }}</th>
            <th>开仓时间</th><th v-if="closed">平仓时间</th><th>首次监控到</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="`${row.portfolioId}:${row.positionId}`">
            <td><strong>{{ row.symbol ?? '未披露' }}</strong></td>
            <td><a class="trader-link" :href="okxLeadUrl(row.portfolioId)" target="_blank" rel="noopener noreferrer">{{ name(row.portfolioId) }}</a></td>
            <td><span v-if="row.direction" class="direction" :class="row.direction">{{ row.direction === 'long' ? '多仓' : '空仓' }}</span><span v-else>—</span></td>
            <td class="numeric">{{ formatNumber(row.quantity) }}</td>
            <td class="numeric">{{ formatTradeAmount(row.openPrice) }}</td>
            <td class="numeric">{{ formatTradeAmount(row.otherPrice) }}</td>
            <td class="numeric pnl-cell" :class="{ gain: (row.pnl ?? 0) > 0, loss: (row.pnl ?? 0) < 0 }">
              {{ formatAmount(row.pnl, true) }} <small v-if="row.pnl != null && row.asset">{{ row.asset }}</small>
            </td>
            <td class="time-cell">{{ displayTime(row.openedAt) }}</td>
            <td v-if="closed" class="time-cell">{{ displayTime(row.closedAt) }}</td>
            <td class="time-cell">{{ displayTime(row.observedAt) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!rows.length && !error" class="blank-row" role="status">
        {{ loading || syncing ? '正在同步欧易公开仓位…' : !lastSample ? '等待欧易返回仓位。' : closed ? '暂无符合条件的平仓历史。' : '暂无符合条件的当前带单仓位。' }}
      </p>
    </ScrollingTable>
    <div class="ledger-footer">
      <span><Timer />北京时间 UTC+8</span>
      <span v-if="lastSample">最近采样 {{ displayTime(lastSample) }}</span>
      <span v-if="snapshot">已加载 {{ rows.length }} / {{ snapshot.data.total }} 条</span>
    </div>
  </section>
  <div v-else class="panel empty-state">
    <strong>尚未添加欧易带单员</strong>
    <p>在「管理带单员」中粘贴合约带单主页链接或输入带单 ID。</p>
  </div>
  <p v-if="entries.length" class="footnote">欧易公开数据可能延迟或隐藏部分仓位字段。平仓历史保存在本地。</p>
</template>

<style scoped>
.ledger-tabs button[aria-pressed='true'] { border-bottom-color: var(--green); color: var(--green); }
</style>
