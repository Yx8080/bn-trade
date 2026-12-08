<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  ArrowDown,
  ArrowUp,
  Coin,
  EditPen,
  Finished,
  FolderOpened,
  Link,
  List,
  Search,
  Timer,
} from '@element-plus/icons-vue'
import { usePortfolioHistory } from '../usePortfolioHistory'
import { formatReturnRate } from '../pnl'
import { createManualPosition, detailUrl, fetchCloseMailState, formatAmount, formatNumber, formatTradeAmount, formatTradeTime,
  sendCloseMailTest, type CloseMailState, type ObservedPositionStatus } from '../trades'
import type { LeadPortfolio } from '../portfolios'
import ClosedPositions from './ClosedPositions.vue'
import MonitoredPositionTrades from './MonitoredPositionTrades.vue'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{ entries: LeadPortfolio[]; visible: boolean }>()
const emit = defineEmits<{ edit: []; quote: [symbol: string] }>()
const {
  symbolInput,
  symbolFilter,
  positionStatus,
  portfolios,
  statusError,
  positionPnl,
  positionPnlError,
  loading,
  pinned,
  positionGroups,
  updatedAtById,
  search,
  selectStatus,
  loadMore,
  start,
  stop,
  updateManualPosition,
  portfolioName: name,
} = usePortfolioHistory(props.entries)
const watchlist = computed(() => {
  const byId = new Map(positionPnl.value?.closedPositions.map(row => [row.portfolioId, row]))
  return props.entries.map(entry => {
    const closed = byId.get(entry.id)
    return { ...entry, closed, winRate: closed?.withPnl ? closed.wins / closed.withPnl : null }
  })
})
const statusLabels = { open: '未平仓', closed: '已全平', unmatched: '待归集', '': '全部状态' }
const tabs = [
  { id: 'trades', label: '开仓监控', icon: FolderOpened },
  { id: 'closed', label: '已平仓位', icon: Finished },
] as const
type LedgerTab = (typeof tabs)[number]['id']
const activeTab = ref<LedgerTab>('trades')
const openedPositions = ref(false)

function selectTab(id: LedgerTab) {
  activeTab.value = id
  if (id === 'closed') openedPositions.value = true
}

function navigateTabs(event: KeyboardEvent) {
  const current = tabs.findIndex(tab => tab.id === activeTab.value)
  let next: number
  switch (event.key) {
    case 'ArrowLeft': next = (current + tabs.length - 1) % tabs.length; break
    case 'ArrowRight': next = (current + 1) % tabs.length; break
    case 'Home': next = 0; break
    case 'End': next = tabs.length - 1; break
    default: return
  }
  event.preventDefault()
  const id = tabs[next].id
  selectTab(id)
  const list = event.currentTarget as HTMLElement
  list.querySelector<HTMLButtonElement>('#ledger-tab-' + id)?.focus()
}
let away = false
const mailRequest = new AbortController()
const mailState = ref<CloseMailState | 'loading' | 'unavailable'>('loading')
const mailLabels = { enabled: '已配置', disabled: '未启用', invalid: '配置不全', loading: '检查中', unavailable: '状态不可用' }
const sendingTest = ref(false)
const mailResult = ref<{ message: string; error?: boolean }>()
async function testMail() {
  if (sendingTest.value || mailState.value !== 'enabled') return
  sendingTest.value = true
  mailResult.value = undefined
  try {
    mailResult.value = { message: await sendCloseMailTest(mailRequest.signal) }
  } catch (cause) {
    if (!mailRequest.signal.aborted) mailResult.value = {
      error: true, message: cause instanceof Error && cause.name !== 'TimeoutError' ? cause.message : '未确认发送结果，请先查看收件箱。',
    }
  } finally { sendingTest.value = false }
}
function syncVisibility() {
  if (props.visible && !document.hidden && !away) start()
  else stop()
}
function leave() { away = true; stop() }
function returnToPage() { away = false; syncVisibility() }
watch(() => props.visible, syncVisibility, { flush: 'sync' })
onMounted(() => {
  void fetchCloseMailState(mailRequest.signal).then(state => { mailState.value = state }, () => {
    if (!mailRequest.signal.aborted) mailState.value = 'unavailable'
  })
  document.addEventListener('visibilitychange', syncVisibility)
  window.addEventListener('pagehide', leave)
  window.addEventListener('pageshow', returnToPage)
  syncVisibility()
})
onUnmounted(() => {
  mailRequest.abort()
  document.removeEventListener('visibilitychange', syncVisibility)
  window.removeEventListener('pagehide', leave)
  window.removeEventListener('pageshow', returnToPage)
  stop()
})
const selected = ref('')
const rows = computed(() => selected.value ? positionGroups.value.filter(row => row.portfolioId === selected.value) : positionGroups.value)
type PositionGroup = (typeof rows.value)[number]
const expanded = ref('')
const manualMode = ref(false)
const manualTradeIds = ref(new Set<string>())
const manualSaving = ref(false)
const manualError = ref('')
const requestedPortfolio = ref<{ id: string }>()

function resetManual(selecting = false) {
  manualMode.value = selecting
  manualTradeIds.value.clear()
  manualError.value = ''
}

watch([selected, positionStatus, symbolFilter], () => {
  expanded.value = ''
  resetManual()
})

function showGroup(row: PositionGroup, selecting = false) {
  if (manualSaving.value) return
  expanded.value = !selecting && expanded.value === row.groupId ? '' : row.groupId
  resetManual(selecting)
}

function pickManualTrade(id: string, checked: boolean) {
  if (checked) manualTradeIds.value.add(id)
  else manualTradeIds.value.delete(id)
  manualError.value = ''
}

async function saveManualPosition(row: PositionGroup) {
  if (row.status !== 'unmatched' || !manualTradeIds.value.size || manualSaving.value) return
  manualSaving.value = true
  manualError.value = ''
  try {
    await createManualPosition(row.portfolioId, [...manualTradeIds.value])
    updateManualPosition(row.portfolioId)
    expanded.value = ''
    resetManual()
    requestedPortfolio.value = { id: row.portfolioId }
    selectTab('closed')
    await nextTick()
    document.getElementById('ledger-tab-closed')?.focus()
  } catch (cause) {
    manualError.value = cause instanceof Error ? cause.message : '暂时无法归集所选成交。'
  } finally {
    manualSaving.value = false
  }
}

const visiblePortfolios = computed(() => selected.value
  ? portfolios.value.filter(portfolio => portfolio.id === selected.value)
  : portfolios.value)
const loaded = computed(() => visiblePortfolios.value.some(portfolio => portfolio.loaded))
const failures = computed(() => visiblePortfolios.value.filter(portfolio => portfolio.error))
const hasMore = computed(() => visiblePortfolios.value.some(portfolio => portfolio.nextPage))
const paging = computed(() => visiblePortfolios.value.some(portfolio => portfolio.paging))
const pagingError = computed(() => {
  const failed = visiblePortfolios.value.find(portfolio => portfolio.pagingError)
  return failed ? `${name(failed.id)} · ${failed.pagingError}` : ''
})
const observationFailures = computed(() => visiblePortfolios.value.filter(portfolio => portfolio.observation?.error))
const monitoring = computed(() => visiblePortfolios.value.some(portfolio => portfolio.observation))
const syncing = computed(() => visiblePortfolios.value.some(portfolio => portfolio.observation?.syncing))
const lastObserved = computed(() => Math.max(0, ...visiblePortfolios.value.map(p => p.observation?.lastSuccessAt ?? 0)))
const emptyState = computed(() => {
  if (!props.entries.length) return { title: '尚未添加带单组合', detail: '保存组合后，后台会自动采集公开成交。' }
  if (failures.value.length) return { title: '本地仓位读取未完成', detail: '点击「查询」重新读取。' }
  if (!loaded.value && loading.value) return { title: '正在读取本地仓位', detail: '' }
  if (hasMore.value || paging.value) return { title: '正在查找仓位', detail: '' }
  if (syncing.value) return { title: '正在同步带单成交', detail: '' }
  if (symbolFilter.value) return { title: '暂无符合查询条件的仓位', detail: '' }
  return { title: positionStatus.value ? `暂无${statusLabels[positionStatus.value]}仓位` : '暂无本地仓位记录', detail: '' }
})
function pnlColor(value: number | null) {
  return value == null || value === 0 ? '' : value > 0 ? 'gain' : 'loss'
}
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>带单监控</h1>
      <p>查看币安实盘带单员的公开成交与平仓盈亏。</p>
      <p>
        成交邮件 <span class="status" :class="{ active: mailState === 'enabled' }">{{ mailLabels[mailState] }}</span>
        <button v-if="mailState === 'enabled'" class="text-button" type="button" :disabled="sendingTest" @click="testMail">
          {{ sendingTest ? '正在发送…' : '发送测试邮件' }}
        </button>
        <template v-if="mailState === 'disabled' || mailState === 'invalid'"> · SMTP 设置见「操作文档」</template>
      </p>
      <p v-if="mailResult" class="notice" :class="{ error: mailResult.error }" role="status">{{ mailResult.message }}</p>
    </div>
    <button class="btn" @click="emit('edit')">
      <EditPen />
      管理组合
    </button>
  </header>
  <div class="overview-grid">
    <section class="profit-card" aria-label="已披露平仓盈亏">
      <div class="profit-title">
        <Coin />
        <h2>已披露平仓盈亏</h2>
      </div>
      <div class="profit-values">
        <div v-for="item in positionPnl?.assets" :key="item.asset" class="profit-asset">
          <div class="profit-value" :class="pnlColor(item.total)">
            {{ formatAmount(item.total, true) }}
            <small>{{ item.asset }}</small>
          </div>
          <dl class="profit-breakdown">
            <div>
              <dt>已平仓位累计盈亏</dt>
              <dd :class="pnlColor(item.closed)">{{ formatAmount(item.closed, true) }}</dd>
            </div>
            <div>
              <dt>当前持仓部分平仓盈亏</dt>
              <dd :class="pnlColor(item.partial)">{{ formatAmount(item.partial, true) }}</dd>
            </div>
          </dl>
        </div>
        <div v-if="!positionPnl?.assets.length" class="profit-value empty-amount">—</div>
      </div>
      <div class="profit-caption">
        <span class="legend-dot"></span>
        当前跟踪组合 · 全部本地记录
      </div>
      <p v-if="positionPnlError" class="profit-caption" role="status">汇总更新失败。{{ positionPnlError }}</p>
      <p v-else-if="positionPnl?.excludedCloses" class="profit-caption">
        {{ positionPnl.excludedCloses }} 笔已披露平仓暂无法归入汇总
      </p>
      <p v-else-if="entries.length && !positionPnl" class="profit-caption" role="status">正在读取盈亏汇总…</p>
    </section>
    <section class="panel watchlist-card">
      <div class="section-title">
        <div class="title-icon"><List /></div>
        <h2>跟踪组合</h2>
        <span class="count">{{ entries.length }}</span>
      </div>
      <div class="watchlist">
        <a
          v-for="(item, i) in watchlist"
          :key="item.id"
          class="lead-chip"
          :href="detailUrl(item.id)"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span class="avatar" :class="'tone-' + (i % 4)">
            {{ (name(item.id) === item.id ? '#' : name(item.id)).slice(0, 1) }}
          </span>
          <span class="lead-text">
            <strong>{{ name(item.id) }}</strong>
            <small v-if="name(item.id) !== item.id">{{ item.id }}</small>
          </span>
          <span class="lead-win-rate" title="盈利仓位数 ÷ 盈亏完整的本地已平仓位数，含零盈亏仓位。">
            <small>本地平仓胜率</small>
            <strong>{{ !positionPnl && !positionPnlError ? '读取中…' : formatReturnRate(item.winRate) }}</strong>
            <small v-if="item.closed?.withPnl">{{ item.closed.wins }}/{{ item.closed.withPnl }} 仓盈利</small>
            <small v-else-if="item.closed?.total === 0">暂无已平仓</small>
            <small v-if="item.closed && item.closed.withPnl < item.closed.total">{{ item.closed.total - item.closed.withPnl }} 仓盈亏缺失</small>
          </span>
          <Link class="external-icon" aria-hidden="true" />
        </a>
        <button v-if="!entries.length" class="btn" @click="emit('edit')">添加第一个带单组合</button>
      </div>
    </section>
  </div>

  <section class="panel ledger-card" aria-label="带单记录">
    <div class="ledger-heading ledger-tab-header">
      <div class="ledger-tabs" role="tablist" aria-label="带单记录" @keydown="navigateTabs">
        <button v-for="tab in tabs" :id="'ledger-tab-' + tab.id" :key="tab.id" type="button" role="tab"
          :aria-selected="activeTab === tab.id" :aria-controls="'ledger-panel-' + tab.id"
          :tabindex="activeTab === tab.id ? 0 : -1" @click="selectTab(tab.id)">
          <component :is="tab.icon" aria-hidden="true" />
          {{ tab.label }}
        </button>
      </div>
      <span class="status" :class="{ active: monitoring && !statusError && !observationFailures.length }">
        <i></i>
        {{ statusError ? '状态读取失败' : observationFailures.length ? '同步异常' : syncing ? '同步中' : monitoring ? '后台监控中' : entries.length ? '未加入后台监控' : '等待添加组合' }}
      </span>
    </div>
    <div v-show="activeTab === 'trades'" id="ledger-panel-trades" role="tabpanel"
      aria-labelledby="ledger-tab-trades" :aria-busy="loading">
      <form class="filters" @submit.prevent="search">
        <label class="field">
          <span>带单组合</span>
          <select v-model="selected">
            <option value="">全部组合</option>
            <option v-for="item in entries" :key="item.id" :value="item.id">
              {{ name(item.id) }}
            </option>
          </select>
        </label>
        <label class="field">
          <span>交易对</span>
          <input v-model="symbolInput" type="search" placeholder="如 BTC 或 BTCUSDT" autocomplete="off" spellcheck="false" />
        </label>
        <label class="field">
          <span>仓位状态</span>
          <select :value="positionStatus" @change="selectStatus(($event.target as HTMLSelectElement).value as ObservedPositionStatus | '')">
            <option v-for="(label, value) in statusLabels" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <div class="filter-actions">
          <button type="submit" class="btn primary" :disabled="!entries.length">
            <Search />
            查询
          </button>
        </div>
      </form>
      <p v-if="statusError" class="notice warning" role="status">后台监控状态读取失败。{{ statusError }}</p>
      <p v-for="item in failures" :key="item.id" class="notice warning" role="status">
        {{ name(item.id) }} · 本地记录读取失败。{{ item.error }}
      </p>
      <p v-for="item in observationFailures" :key="'observation:' + item.id" class="notice warning" role="status">
        {{ name(item.id) }} · {{ item.observation?.error }}
      </p>
      <ScrollingTable label="带单仓位" :has-more="hasMore" :loading="paging" :error="pagingError"
        :reset-key="`${selected}:${positionStatus}:${symbolFilter}`"
        :paused="loading || !visible || activeTab !== 'trades'" @more="loadMore(selected, $event)">
        <table>
          <thead>
            <tr>
              <th>交易对</th>
              <th>持仓方向</th>
              <th class="numeric">已披露平仓盈亏</th>
              <th>带单员</th>
              <th class="numeric">开仓均价</th>
              <th class="numeric">累计开仓</th>
              <th class="numeric">累计平仓</th>
              <th class="numeric">本地剩余数量</th>
              <th>最近成交</th>
              <th>监控到时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="row in rows" :key="row.groupId">
              <tr>
                <td>
                  <button
                    v-if="typeof row.symbol === 'string' && row.symbol.endsWith('USDT')"
                    class="text-button"
                    :aria-label="'查看 ' + row.symbol + ' 合约行情'"
                    @click="emit('quote', row.symbol)"
                  >
                    {{ row.symbol }}
                  </button>
                  <strong v-else>{{ row.symbol }}</strong>
                </td>
                <td>
                  <span class="direction" :class="row.positionSide === 'LONG' ? 'long' : 'short'">
                    {{ row.positionSide === 'LONG' ? '多仓' : '空仓' }}
                  </span>
                  <small v-if="row.status === 'unmatched'" class="unmatched-label">开平记录不全</small>
                  <small v-else-if="row.status === 'closed'" class="closed-label">已全平</small>
                </td>
                <td class="numeric pnl-cell" :class="pnlColor(row.closingPnl)">
                  {{ formatAmount(row.closingPnl, true) }} <small v-if="row.closingPnl != null">{{ row.asset }}</small>
                  <small v-if="row.missingPnl" class="unmatched-label">披露不全</small>
                </td>
                <td>
                  <a
                    class="trader-link"
                    :href="detailUrl(row.portfolioId)"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {{ name(row.portfolioId) }}
                  </a>
                </td>
                <td class="numeric">
                  {{ formatTradeAmount(row.avgOpenPrice) }} <small v-if="row.avgOpenPrice != null">{{ row.asset }}</small>
                </td>
                <td class="numeric">
                  {{ formatNumber(row.openedVolume) }} <small v-if="row.openedVolume != null">{{ row.baseAsset }}</small>
                </td>
                <td class="numeric">
                  {{ formatNumber(row.closedVolume) }} <small>{{ row.baseAsset }}</small>
                </td>
                <td class="numeric">
                  {{ formatNumber(row.remaining) }} <small v-if="row.remaining != null">{{ row.baseAsset }}</small>
                </td>
                <td class="time-cell">{{ formatTradeTime(row.updatedAt) }}</td>
                <td class="time-cell">{{ row.observedAt == null ? '未记录' : formatTradeTime(row.observedAt) }}</td>
                <td>
                  <div class="position-actions">
                    <button type="button" class="text-button" :aria-expanded="expanded === row.groupId"
                      :aria-controls="'position-trades-' + row.groupId" :disabled="manualSaving" @click="showGroup(row)">
                      {{ expanded === row.groupId ? '收起明细' : row.openedAt == null ? '查看平仓明细' : '查看开仓明细' }}
                      <component :is="expanded === row.groupId ? ArrowUp : ArrowDown" aria-hidden="true" />
                    </button>
                    <button v-if="row.status === 'unmatched' && (expanded !== row.groupId || !manualMode)" type="button"
                      class="text-button" :disabled="manualSaving" @click="showGroup(row, true)">手动归集</button>
                  </div>
                </td>
              </tr>
              <tr v-if="expanded === row.groupId" :id="'position-trades-' + row.groupId" class="position-details-row">
                <td colspan="11">
                  <div v-if="manualMode && row.status === 'unmatched'" class="manual-selection">
                    <p role="status">请勾选已确认全平的平仓成交。已选 {{ manualTradeIds.size }} 笔。</p>
                    <button type="button" class="btn small" :disabled="manualSaving" @click="resetManual()">取消</button>
                    <button type="button" class="btn primary small" :disabled="!manualTradeIds.size || manualSaving"
                      @click="saveManualPosition(row)">{{ manualSaving ? '正在归集…' : '归集到已平仓位' }}</button>
                  </div>
                  <p v-if="manualError" class="notice error" role="alert">{{ manualError }}</p>
                  <MonitoredPositionTrades :group="row" :portfolio-id="row.portfolioId" :visible="visible && activeTab === 'trades'"
                    :selecting="manualMode && row.status === 'unmatched'" :selected="manualTradeIds" :saving="manualSaving"
                    @pick="pickManualTrade" />
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </ScrollingTable>
      <div v-if="!rows.length && !pagingError" class="empty-state">
        <span class="empty-icon"><List /></span>
        <strong>{{ emptyState.title }}</strong>
        <p v-if="emptyState.detail">{{ emptyState.detail }}</p>
      </div>
      <div class="ledger-footer">
        <span>
          <Timer />
          北京时间 UTC+8
        </span>
        <span v-if="loading">正在读取本地仓位</span>
        <span v-else-if="lastObserved">最近采样 {{ formatTradeTime(lastObserved) }}</span>
        <span>
          全部本地历史
          <template v-if="loaded"> · 已加载 {{ rows.length }} 个仓位</template>
        </span>
      </div>
    </div>
    <div v-show="activeTab === 'closed'" id="ledger-panel-closed" role="tabpanel" aria-labelledby="ledger-tab-closed">
      <ClosedPositions v-if="openedPositions" :entries="entries" :updated-at-by-id="updatedAtById"
        :visible="visible && activeTab === 'closed'" :requested-portfolio="requestedPortfolio"
        @quote="emit('quote', $event)" @unassign="updateManualPosition" />
    </div>
  </section>
  <p v-if="entries.length && activeTab === 'trades'" class="footnote">
    {{ pinned ? '浏览较早记录时保留当前查询结果。点击「查询」重新读取。' : '成交由服务在后台同步，本页从 SQLite 读取记录。' }}
  </p>
</template>

<style scoped>
.position-actions { display: flex; flex-wrap: wrap; gap: 6px 14px; }
.position-actions svg { width: 12px; }
.unmatched-label, .closed-label { display: block; margin-top: 3px; font-weight: 400; }
.unmatched-label { color: #74591f; }
.closed-label { color: var(--muted); }
.position-details-row > td { padding: 12px 22px; background: #f4f7f3; }
.position-details-row :deep(.scrolling-table) { max-height: min(34vh, 18rem); border: 1px solid #e3e9e2; border-radius: 6px; background: white; }
.manual-selection { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
.manual-selection p { flex: 1 1 auto; margin: 0; color: var(--muted); font-size: 13px; }
</style>
