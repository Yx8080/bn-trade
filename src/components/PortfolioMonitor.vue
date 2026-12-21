<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Finished,
  FolderOpened,
  List,
  Search,
  Sort,
  Timer,
} from '@element-plus/icons-vue'
import { usePortfolioHistory, type MonitoredPosition } from '../usePortfolioHistory'
import { binancePerpetual, monitorUnderlying } from '../../shared/lead-portfolios.js'
import type { FuturesSession } from '../futures'
import { useTradingAccount } from '../useTradingAccount'
import { formatReturnRate } from '../pnl'
import { formatAmount, formatTradeTime, type PositionAssetSummary } from '../trades'
import { leadSourceNames, portfolioDisplayId, portfolioDisplayName, type MonitorPortfolio } from '../portfolios'
import AssetPositionPanel from './AssetPositionPanel.vue'
import ClosedPositions from './ClosedPositions.vue'

const props = defineProps<{ entries: MonitorPortfolio[]; visible: boolean; session: FuturesSession | null; token: string }>()
const emit = defineEmits<{ manage: [adding: boolean]; quote: [symbol: string] }>()
const ownOnly = ref(false)
const lossOnly = ref(false)
watch(() => props.session, session => { if (!session) ownOnly.value = false })
const { account: ownAccount, error: ownError, refreshAccount: refreshOwnAccount } = useTradingAccount(
  () => 'futures', () => props.visible && ownOnly.value ? props.session : null, () => props.token,
)
const heldAssets = computed(() => {
  if (!ownOnly.value) return
  const assets = new Set<string>()
  for (const position of ownAccount.value?.positions ?? []) {
    const contract = binancePerpetual(position.symbol)
    if (contract && Number(position.quantity)) assets.add(contract.underlying)
  }
  return [...assets].sort().join(',')
})
const {
  symbolInput,
  symbolFilter,
  portfolios,
  statusError,
  positionPnl,
  positionPnlError,
  loading,
  positionGroups,
  updatedAtById,
  search,
  start,
  stop,
  updateManualPosition,
} = usePortfolioHistory(props.entries, () => heldAssets.value)
const names = computed(() => new Map(props.entries.map(entry => [entry.id, portfolioDisplayName(entry)])))
const name = (id: string) => names.value.get(id) ?? portfolioDisplayId(id)
const tabs = [
  { id: 'trades', label: '标的监控', icon: FolderOpened },
  { id: 'closed', label: '已平仓位', icon: Finished },
] as const
type LedgerTab = (typeof tabs)[number]['id']
const activeTab = ref<LedgerTab>('trades')
const openedPositions = ref(false)

function selectTab(id: LedgerTab) {
  activeTab.value = id
  expandedAsset.value = ''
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
const monitorActive = ref(false)
function syncVisibility() {
  monitorActive.value = props.visible && !document.hidden && !away
  if (monitorActive.value) start()
  else stop()
}
function leave() { away = true; syncVisibility() }
function returnToPage() { away = false; syncVisibility() }
watch(() => props.visible, syncVisibility, { flush: 'sync' })
onMounted(() => {
  document.addEventListener('visibilitychange', syncVisibility)
  window.addEventListener('pagehide', leave)
  window.addEventListener('pageshow', returnToPage)
  syncVisibility()
})
onUnmounted(() => {
  document.removeEventListener('visibilitychange', syncVisibility)
  window.removeEventListener('pagehide', leave)
  window.removeEventListener('pageshow', returnToPage)
  stop()
})
const selected = ref('')
const assetColumns = [
  { field: 'long', label: '多仓（USDT）' }, { field: 'short', label: '空仓（USDT）' },
  { field: 'observedAt', label: '监控到时间' },
] as const
type AssetSortField = (typeof assetColumns)[number]['field']
const assetSort = ref<{ field: AssetSortField; direction: 'ascending' | 'descending' }>()
const expandedAsset = ref('')
const minimumStorageKey = 'bn-trade:monitor-asset-minimum-usdt'
const minimumNotional = ref(100)
try {
  const stored = localStorage.getItem(minimumStorageKey)
  const amount = Number(stored)
  if (stored && Number.isFinite(amount) && amount >= 0) minimumNotional.value = amount
} catch { /* Keep the default when browser storage is unavailable. */ }
const minimumInput = ref<number | ''>(minimumNotional.value)
watch(() => props.visible, visible => {
  if (!visible) expandedAsset.value = ''
})

function sortDirection(field: AssetSortField) {
  return assetSort.value?.field === field ? assetSort.value.direction : undefined
}

function sortAssets(field: AssetSortField) {
  assetSort.value = { field, direction: sortDirection(field) === 'descending' ? 'ascending' : 'descending' }
}

function applyMinimum() {
  const amount = Number(minimumInput.value)
  if (!Number.isFinite(amount) || amount < 0) {
    minimumInput.value = minimumNotional.value
    return
  }
  minimumInput.value = amount
  if (minimumNotional.value === amount) return
  minimumNotional.value = amount
  try { localStorage.setItem(minimumStorageKey, String(amount)) } catch { /* The filter remains available for this visit. */ }
}

function submitFilters() {
  applyMinimum()
  expandedAsset.value = ''
  search()
}

function viewPortfolio(id: string) {
  selected.value = id
  selectTab('trades')
}

defineExpose({ viewPortfolio })

const visiblePortfolios = computed(() => selected.value
  ? portfolios.value.filter(portfolio => portfolio.id === selected.value)
  : portfolios.value)
const readingPositions = computed(() => visiblePortfolios.value.some(portfolio => portfolio.loading && !portfolio.loaded))
const loaded = computed(() => visiblePortfolios.value.some(portfolio => portfolio.loaded))
interface OpenAsset extends PositionAssetSummary {
  rows: MonitoredPosition[]
  observedAt: number | null
  pnl: Map<string, number>
}
const openByAsset = computed(() => {
  const positions = new Map<string, OpenAsset>()
  for (const row of positionGroups.value) {
    if (row.status !== 'open' || (selected.value && row.portfolioId !== selected.value)) continue
    const pnl = row.asset ? row.unrealizedPnl ?? null : null
    if (lossOnly.value && !(pnl != null && pnl < 0)) continue
    const underlying = monitorUnderlying(row.source ?? 'binance', row)
    const group: OpenAsset = positions.get(underlying) ?? {
      underlying, rows: [], observedAt: null, pnl: new Map(), long: 0, short: 0, unknown: 0, valued: 0, missing: 0,
    }
    group.rows.push(row)
    if (row.observedAt != null && row.observedAt > (group.observedAt ?? 0)) group.observedAt = row.observedAt
    if (pnl != null) group.pnl.set(row.asset, (group.pnl.get(row.asset) ?? 0) + pnl)
    if (row.notionalUsdt == null) group.missing++
    else {
      const side = row.positionSide === 'LONG' ? 'long' : row.positionSide === 'SHORT' ? 'short' : 'unknown'
      group[side] += row.notionalUsdt
      group.valued++
    }
    positions.set(underlying, group)
  }
  return positions
})
const assetDetailRows = computed(() => {
  const rows = openByAsset.value.get(expandedAsset.value)?.rows
  if (!rows) return []
  const order = new Map(props.entries.map(({ id }, index) => [id, index]))
  return [...rows].sort((a, b) =>
    (order.get(a.portfolioId) ?? order.size) - (order.get(b.portfolioId) ?? order.size)
      || a.symbol.localeCompare(b.symbol) || a.key.localeCompare(b.key))
})
const assetRows = computed(() => {
  const sort = assetSort.value
  return [...openByAsset.value.values()].map(row => ({ ...row, gross: row.long + row.short + row.unknown,
    longShare: longPositionShare(row.long, row.short),
    positions: row.rows.length, pnl: [...row.pnl].sort(([a], [b]) => a.localeCompare(b)) }))
    .sort((a, b) => {
      if (sort) {
        const availability = sort.field === 'observedAt'
          ? Number(b.observedAt !== null) - Number(a.observedAt !== null)
          : Number(b.valued > 0) - Number(a.valued > 0)
        const amount = (a[sort.field] ?? 0) - (b[sort.field] ?? 0)
        const order = availability || (sort.direction === 'ascending' ? amount : -amount)
        if (order) return order
      }
      return b.gross - a.gross || b.positions - a.positions || a.underlying.localeCompare(b.underlying)
    })
})
const filteredAssets = computed(() => assetRows.value.filter(asset => asset.missing > 0 || asset.gross >= minimumNotional.value))
watch([selected, lossOnly, symbolFilter, minimumNotional, heldAssets], () => { expandedAsset.value = '' })
const hiddenAssetCount = computed(() => assetRows.value.length - filteredAssets.value.length)
const notional = computed(() => {
  const totals = { long: 0, short: 0, unknown: 0, valued: 0, missing: 0 }
  for (const amount of filteredAssets.value) {
    totals.long += amount.long
    totals.short += amount.short
    totals.unknown += amount.unknown
    totals.valued += amount.valued
    totals.missing += amount.missing
  }
  return { ...totals, gross: totals.long + totals.short + totals.unknown }
})
const failures = computed(() => visiblePortfolios.value.filter(portfolio => portfolio.error))
const observationFailures = computed(() => visiblePortfolios.value.filter(portfolio => portfolio.observation?.error))
const monitoring = computed(() => visiblePortfolios.value.some(portfolio => portfolio.observation))
const syncing = computed(() => visiblePortfolios.value.some(portfolio => portfolio.observation?.syncing))
const streaming = computed(() => visiblePortfolios.value.some(portfolio => portfolio.observation?.streaming))
const lastObserved = computed(() => Math.max(0, ...visiblePortfolios.value.map(p => p.observation?.lastSuccessAt ?? 0)))
const emptyState = computed(() => {
  if (!props.entries.length) return { title: '尚未添加带单组合', detail: '保存组合后，后台会自动采集公开成交。' }
  if (ownOnly.value && !ownAccount.value) return { title: ownError.value ? '当前持仓读取失败' : '正在读取我的持仓', detail: '' }
  if (ownOnly.value && !heldAssets.value) return { title: '当前没有可对照的永续持仓', detail: '' }
  if (failures.value.length) return { title: '本地仓位读取未完成', detail: '点击「查询」重新读取。' }
  if (!loaded.value && loading.value) return { title: '正在读取本地仓位', detail: '' }
  if (syncing.value) return { title: '正在同步带单成交', detail: '' }
  if (hiddenAssetCount.value) return { title: '当前标的均低于金额下限', detail: '将下限设为 0 可显示全部标的。' }
  if (lossOnly.value) return { title: '暂无符合筛选条件的浮亏仓位', detail: '' }
  if (symbolFilter.value) return { title: '暂无符合查询条件的仓位', detail: '' }
  if (ownOnly.value) return { title: '当前筛选下没有与你持有相同标的的仓位', detail: '' }
  return { title: '暂无未平仓位', detail: '' }
})
function pnlColor(value: number | null) {
  return value == null || value === 0 ? '' : value > 0 ? 'gain' : 'loss'
}

function longPositionShare(long: number, short: number) {
  const total = long + short
  return total > 0 ? long / total : null
}

function formatLongShortShare(longShare: number | null) {
  return longShare === null ? '—' : `${formatReturnRate(longShare)} / ${formatReturnRate(1 - longShare)}`
}
</script>

<template>
  <header class="page-heading">
    <h1>带单监控</h1>
    <button class="btn primary" type="button" aria-haspopup="dialog" @click="emit('manage', false)">
      <List />监控组合 <span class="monitor-watch-count">{{ entries.length }}</span>
    </button>
  </header>
  <section class="panel monitor-summary" aria-label="带单监控汇总">
    <dl>
      <div>
        <dt title="按标的监控的当前筛选汇总">仓位合计</dt>
        <dd>{{ formatAmount(notional.valued ? notional.gross : null) }} <small v-if="notional.valued">USDT</small></dd>
      </div>
      <div>
        <dt>多仓</dt>
        <dd>{{ formatAmount(notional.valued ? notional.long : null) }} <small v-if="notional.valued">USDT</small></dd>
      </div>
      <div>
        <dt>空仓</dt>
        <dd>{{ formatAmount(notional.valued ? notional.short : null) }} <small v-if="notional.valued">USDT</small></dd>
      </div>
      <div>
        <dt title="当前跟踪组合的本地已披露平仓盈亏，按结算币种合计">已披露盈亏合计</dt>
        <dd v-for="item in positionPnl?.assets" :key="item.asset" :class="pnlColor(item.total)">
          {{ formatAmount(item.total, true) }} <small>{{ item.asset }}</small>
          <small v-if="item.partial != null" class="pnl-breakdown">
            <span v-if="item.closed != null">已全平 {{ formatAmount(item.closed, true) }}</span>
            <span>持仓减仓 {{ formatAmount(item.partial, true) }}</span>
          </small>
        </dd>
        <dd v-if="!positionPnl?.assets.length">—</dd>
        <dd v-if="positionPnlError" class="monitor-summary-note" role="status" :title="positionPnlError">汇总更新失败</dd>
        <dd v-else-if="positionPnl?.excludedCloses" class="monitor-summary-note">
          {{ positionPnl.excludedCloses }} 笔尚未归入
        </dd>
        <dd v-else-if="entries.length && !positionPnl" class="monitor-summary-note" role="status">正在读取…</dd>
      </div>
    </dl>
  </section>

  <section class="panel ledger-card monitor-ledger" aria-label="带单记录">
    <div class="ledger-heading ledger-tab-header">
      <div class="ledger-tabs" role="tablist" aria-label="带单记录" @keydown="navigateTabs">
        <button v-for="tab in tabs" :id="'ledger-tab-' + tab.id" :key="tab.id" type="button" role="tab"
          :aria-selected="activeTab === tab.id" :aria-controls="'ledger-panel-' + tab.id"
          :tabindex="activeTab === tab.id ? 0 : -1" @click="selectTab(tab.id)">
          <component :is="tab.icon" aria-hidden="true" />
          {{ tab.label }}
        </button>
      </div>
      <div class="monitor-statuses">
        <span v-if="activeTab === 'trades'" class="monitor-result-count" role="status">
          {{ filteredAssets.length }} 个标的 · {{ notional.valued + notional.missing }} 个仓位
        </span>
        <span v-if="streaming" class="status active"><i></i>Hyperliquid 实时</span>
        <span v-if="!streaming || statusError || observationFailures.length || syncing" class="status"
          :class="{ active: monitoring && !statusError && !observationFailures.length }">
          <i></i>
          {{ statusError ? '状态读取失败' : observationFailures.length ? '同步异常' : syncing ? '同步中' : monitoring ? '后台监控中' : entries.length ? '未加入后台监控' : '等待添加组合' }}
        </span>
      </div>
    </div>
    <div v-show="activeTab === 'trades'" id="ledger-panel-trades" role="tabpanel"
      aria-labelledby="ledger-tab-trades" :aria-busy="readingPositions">
      <form class="filters" @submit.prevent="submitFilters">
        <label class="field">
          <span>带单组合</span>
          <select v-model="selected">
            <option value="">全部组合</option>
            <option v-for="item in entries" :key="item.id" :value="item.id">
              {{ name(item.id) }} · {{ leadSourceNames[item.source] }}
            </option>
          </select>
        </label>
        <label class="field">
          <span>标的或交易对</span>
          <input v-model="symbolInput" type="search" placeholder="如 NVDA 或 xyz:NVDA"
            autocomplete="off" spellcheck="false" />
        </label>
        <label class="field" title="按同一标的的仓位合计筛选，0 显示全部">
          <span>最低标的金额（USDT）</span>
          <input v-model.number="minimumInput" type="number" min="0" step="any" inputmode="decimal"
            placeholder="0 显示全部" @change="applyMinimum" />
        </label>
        <div class="filter-actions">
          <label class="held-filter" :title="session ? undefined : '绑定合约账户后可使用'">
            <input v-model="ownOnly" type="checkbox" :disabled="!session" />
            <span>仅看我持有</span>
          </label>
          <label class="held-filter">
            <input v-model="lossOnly" type="checkbox" />
            <span>仅看浮亏</span>
          </label>
          <button type="submit" class="btn primary" :disabled="!entries.length">
            <Search />
            查询
          </button>
        </div>
      </form>
      <p v-if="ownOnly && ownError" class="notice warning" role="status">{{ ownError }}
        <button type="button" class="text-button" @click="refreshOwnAccount()">重试</button>
      </p>
      <p v-if="statusError" class="notice warning" role="status">后台监控状态读取失败。{{ statusError }}</p>
      <p v-for="item in failures" :key="item.id" class="notice warning" role="status">
        {{ name(item.id) }} · 本地记录读取失败。{{ item.error }}
      </p>
      <p v-for="item in observationFailures" :key="'observation:' + item.id" class="notice warning" role="status">
        {{ name(item.id) }} · {{ item.observation?.error }}
      </p>
      <div v-if="filteredAssets.length" class="monitor-records">
        <table class="monitor-table asset-summary" role="table" aria-label="标的仓位汇总">
          <thead><tr>
            <th>标的</th>
            <th class="numeric" title="已披露的浮动盈亏，按结算币种合计">浮动盈亏</th>
            <th class="numeric" title="按已估值的多仓和空仓金额计算，多仓占比在前">多空比</th>
            <th v-for="column in assetColumns" :key="column.field" scope="col" class="sortable-header"
              :class="{ numeric: column.field !== 'observedAt' }" :aria-sort="sortDirection(column.field)">
              <button type="button" class="asset-sort"
                :title="sortDirection(column.field) === 'descending' ? '升序排列' : '降序排列'"
                @click="sortAssets(column.field)">
                {{ column.label }}
                <component :is="sortDirection(column.field) === 'ascending' ? ArrowUp
                  : sortDirection(column.field) === 'descending' ? ArrowDown : Sort" aria-hidden="true" />
              </button>
            </th>
          </tr></thead>
          <tbody>
            <tr v-for="asset in filteredAssets" :key="asset.underlying">
                <td data-label="标的">
                  <button type="button" class="text-button asset-link"
                    :aria-label="'查看 ' + asset.underlying + ' 仓位明细'"
                    aria-haspopup="dialog" @click="expandedAsset = asset.underlying">
                    {{ asset.underlying }}
                    <ArrowRight aria-hidden="true" />
                  </button>
                </td>
                <td class="numeric asset-pnl" :data-label="asset.pnl.length ? '浮动盈亏' : undefined">
                  <div v-for="[currency, value] in asset.pnl" :key="currency" :class="pnlColor(value)">
                    {{ formatAmount(value, true) }} <small>{{ currency }}</small>
                  </div>
                </td>
                <td class="numeric" data-label="多空比">
                  <strong>{{ formatLongShortShare(asset.longShare) }}</strong>
                  <span v-if="asset.longShare !== null" class="exposure-bar" aria-hidden="true">
                    <span :style="{ width: (asset.longShare * 100) + '%' }"></span>
                  </span>
                  <small v-if="asset.missing" class="unmatched-label">{{ asset.missing }} 仓待估值</small>
                  <small v-if="asset.unknown" class="unmatched-label">方向未披露</small>
                </td>
                <td class="numeric" data-label="多仓（USDT）">{{ formatAmount(asset.valued ? asset.long : null) }}</td>
                <td class="numeric" data-label="空仓（USDT）">{{ formatAmount(asset.valued ? asset.short : null) }}</td>
                <td class="time-cell" data-label="监控到时间">{{ asset.observedAt == null ? '未记录' : formatTradeTime(asset.observedAt) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty-state">
        <span class="empty-icon"><List /></span>
        <strong>{{ emptyState.title }}</strong>
        <p v-if="emptyState.detail">{{ emptyState.detail }}</p>
        <button v-if="!entries.length" class="btn" type="button" @click="emit('manage', true)">添加带单组合</button>
      </div>
      <div class="ledger-footer">
        <span>
          <Timer />
          北京时间 UTC+8
        </span>
        <span v-if="readingPositions">正在读取本地仓位</span>
        <span v-else-if="lastObserved">最近采样 {{ formatTradeTime(lastObserved) }}</span>
        <span v-if="hiddenAssetCount || notional.missing">
          <template v-if="hiddenAssetCount">已过滤 {{ hiddenAssetCount }} 个小额标的</template>
          <template v-if="hiddenAssetCount && notional.missing"> · </template>
          <template v-if="notional.missing">{{ notional.missing }} 个仓位待估值</template>
        </span>
      </div>
    </div>
    <div v-show="activeTab === 'closed'" id="ledger-panel-closed" role="tabpanel" aria-labelledby="ledger-tab-closed">
      <ClosedPositions v-if="openedPositions" :entries="entries" :updated-at-by-id="updatedAtById"
        :visible="visible && activeTab === 'closed'" @quote="emit('quote', $event)" @updated="updateManualPosition" />
    </div>
  </section>
  <AssetPositionPanel v-if="expandedAsset" :underlying="expandedAsset" :rows="assetDetailRows"
    :names="names" :visible="monitorActive && activeTab === 'trades'" @close="expandedAsset = ''" @quote="emit('quote', $event)" />
</template>

<style scoped>
.monitor-ledger { overflow: visible; }
.monitor-watch-count { padding: 0 5px; border-radius: 4px; background: #ffffff29; font-size: 11px; }
.monitor-summary { margin-bottom: 14px; }
.monitor-summary dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(0, 1.3fr);
  margin: 0;
}
.monitor-summary dl > div { padding: 10px 15px; min-width: 0; }
.monitor-summary dl > div + div { border-inline-start: 1px solid var(--line); }
.monitor-summary dt { margin-bottom: 3px; color: var(--muted); font-size: 12px; }
.monitor-summary dd { margin: 0; font-size: 17px; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.monitor-summary dd small { color: var(--muted); font-size: 11px; font-weight: 500; }
.pnl-breakdown { display: flex; flex-wrap: wrap; gap: 1px 9px; margin-top: 2px; }
.monitor-summary .monitor-summary-note { margin-top: 3px; color: var(--muted); font-size: 11px; font-weight: 500; }
.monitor-statuses { display: flex; justify-content: flex-end; align-items: center; flex-wrap: wrap; gap: 4px 10px; }
.monitor-result-count { color: var(--muted); font-size: 12px; white-space: nowrap; }
.asset-summary :is(th,td):nth-child(1) { width: 14%; }
.asset-summary :is(th,td):nth-child(2) { width: 17%; }
.asset-summary :is(th,td):nth-child(3) { width: 12%; }
.asset-summary :is(th,td):last-child { width: 21%; }
.asset-summary td { height: 37px; }
.asset-link { font-size: 14px; }
.asset-link svg { width: 12px; }
.asset-pnl > div { font-weight: 600; }
.asset-sort {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  white-space: normal;
  text-align: inherit;
}
.asset-sort svg { width: 12px; height: 12px; }
.asset-sort:hover, .asset-summary th[aria-sort] .asset-sort { color: var(--green); }
.exposure-bar {
  display: block;
  width: 62px;
  height: 4px;
  margin: 5px 0 0 auto;
  border-radius: 4px;
  overflow: hidden;
  background: #cb776c;
}
.exposure-bar > span { display: block; height: 100%; background: #57a677; }
.unmatched-label { display: block; margin-top: 3px; font-weight: 400; color: #74591f; }
.held-filter { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; white-space: nowrap; font-size: 13px; }
.held-filter input { margin: 0; accent-color: var(--green); }
.held-filter input:disabled + span { color: var(--muted); }
@media (max-width: 690px) {
  .monitor-summary dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .monitor-summary dl > div:nth-child(n+3) { border-block-start: 1px solid var(--line); }
  .monitor-summary dl > div:nth-child(3) { border-inline-start: 0; }
}
@container (max-width: 640px) {
  .asset-summary, .asset-summary :is(thead,tbody) { display: block; }
  .asset-summary tr { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 10px; padding: 8px 12px; }
  .asset-summary thead tr { background: #f5f7f3; }
  .asset-summary thead th:not(.sortable-header) { display: none; }
  .asset-summary :is(th,td):nth-child(n) { width: auto; height: auto; border: 0; padding: 0; text-align: left; }
  .asset-summary td[data-label]::before { content: attr(data-label); display: block; color: var(--muted); font-size: 11px; }
  .asset-summary tbody tr { border-bottom: 1px solid var(--line); }
  .asset-summary .exposure-bar { margin-inline-start: 0; }
}
</style>
