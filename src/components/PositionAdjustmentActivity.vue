<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { ArrowRight, Refresh } from '@element-plus/icons-vue'
import { portfolioDisplayName, type LeadPortfolio } from '../portfolios'
import { adjustmentPositionValuation, fetchPositionAdjustmentActivity, formatAdjustmentCount, formatNumber, formatPositionActivityPrice,
  formatTradeAmount, formatTradeTime, monitorDetailUrl, type PositionAdjustment,
  type PositionAdjustmentActivity, type PositionAdjustmentFilter } from '../trades'
import PositionAdjustmentHolding from './PositionAdjustmentHolding.vue'
import PositionActivityPnl from './PositionActivityPnl.vue'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{ token: string; entries: LeadPortfolio[] }>()
const emit = defineEmits<{ details: [adjustment: PositionAdjustment, kind: PositionAdjustmentFilter] }>()
const frequentMinimum = 3
const metrics = ['added', 'reduced'] as const
type Metric = typeof metrics[number]
const metricLabels = { added: '加仓', reduced: '减仓' }
const data = defineModel<PositionAdjustmentActivity>()
const loading = ref(false)
const error = ref('')
const contractInput = ref('')
const kind = ref<PositionAdjustmentFilter>('')
const direction = ref<'LONG' | 'SHORT' | ''>('')
const frequentOnly = ref(false)
const minimumNotional = ref<number | ''>('')
const sort = ref<'fills' | 'orders' | 'recent' | 'notional'>('fills')
const expanded = ref('')

const names = computed(() => new Map(props.entries.map(entry => [entry.id, portfolioDisplayName(entry)])))
const incomplete = computed(() => data.value?.portfolios.filter(row => row.incomplete) ?? [])
const visibleMetrics = computed<readonly Metric[]>(() => kind.value ? [kind.value] : metrics)
const contractQuery = computed(() => contractInput.value.normalize('NFKC').trim().toUpperCase())
const gaps = computed(() => incomplete.value.flatMap(row => (row.gaps ?? [])
  .filter(gap => gap.symbol.toUpperCase().includes(contractQuery.value))
  .map(gap => ({ ...gap, portfolioId: row.id }))))
const gapSymbols = computed(() => [...new Set(gaps.value.map(gap => gap.symbol))].join('、'))
const matchingEvents = computed(() => {
  const events = data.value?.events ?? []
  const query = contractQuery.value
  return query ? events.filter(event => event.underlying.includes(query) || event.symbol.toUpperCase().includes(query)) : events
})

function totalMetric(rows: PositionAdjustment[], key: Metric) {
  const values = rows.flatMap(row => row[key] ?? [])
  if (!values.length) return null
  const rated = values.filter(value => value.notionalUsdc != null)
  return {
    endedAt: Math.max(...values.map(value => value.endedAt)),
    fillCount: values.reduce((total, value) => total + value.fillCount, 0),
    orderCount: values.reduce((total, value) => total + value.orderCount, 0),
    fillsWithoutOrderId: values.reduce((total, value) => total + value.fillsWithoutOrderId, 0),
    notionalUsdc: rated.length ? rated.reduce((total, value) => total + (value.notionalUsdc ?? 0), 0) : null,
    partial: rated.length < values.length,
  }
}

const assets = computed(() => {
  const byAsset = new Map<string, PositionAdjustment[]>()
  const selectedMetrics = visibleMetrics.value
  for (const event of matchingEvents.value) {
    if (direction.value && event.side !== direction.value) continue
    if (!selectedMetrics.some(key => event[key])) continue
    const rows = byAsset.get(event.underlying)
    if (rows) rows.push(event)
    else byAsset.set(event.underlying, [event])
  }

  return [...byAsset].flatMap(([underlying, rows]) => {
    if (frequentOnly.value && !rows.some(row => selectedMetrics.some(key => (row[key]?.orderCount ?? 0) >= frequentMinimum))) return []
    const totals = { added: totalMetric(rows, 'added'), reduced: totalMetric(rows, 'reduced') }
    const notionalUsdc = selectedMetrics.reduce((total, key) => total + (totals[key]?.notionalUsdc ?? 0), 0)
    if (notionalUsdc < Number(minimumNotional.value)) return []
    const symbol = rows[0].symbol
    const matchedContract = contractQuery.value && symbol !== underlying && rows.every(row => row.symbol === symbol) ? symbol : ''
    return [{ underlying, matchedContract, rows, ...totals, notionalUsdc, endedAt: Math.max(...selectedMetrics.map(key => totals[key]?.endedAt ?? 0)),
      fillCount: selectedMetrics.reduce((total, key) => total + (totals[key]?.fillCount ?? 0), 0),
      orderCount: selectedMetrics.reduce((total, key) => total + (totals[key]?.orderCount ?? 0), 0),
      portfolioCount: new Set(rows.map(row => row.portfolioId)).size }]
  }).sort((left, right) => {
    const recent = right.endedAt - left.endedAt || left.underlying.localeCompare(right.underlying)
    if (sort.value === 'notional') return right.notionalUsdc - left.notionalUsdc || recent
    if (sort.value === 'fills') return right.fillCount - left.fillCount || recent
    if (sort.value === 'orders') return right.orderCount - left.orderCount || recent
    return recent
  })
})

const shownCounts = computed(() => {
  const counts = { added: 0, reduced: 0, missing: 0 }
  for (const asset of assets.value) {
    for (const key of visibleMetrics.value) {
      counts[key] += asset[key]?.fillCount ?? 0
      counts.missing += asset[key]?.fillsWithoutOrderId ?? 0
    }
  }
  return counts
})

const portfolioName = (id: string) => names.value.get(id) ?? portfolioDisplayName({ id, name: '' })
const detailId = (underlying: string) => 'adjustment-breakdown-' + encodeURIComponent(underlying)
const shortTime = (time: number) => formatTradeTime(time).slice(5, 16)

function resetFilters() {
  kind.value = ''
  direction.value = ''
  frequentOnly.value = false
  minimumNotional.value = ''
}

function amount(value: number | null, unit: string) {
  if (value == null) return '—'
  return `${formatTradeAmount(value)} ${unit}`.trimEnd()
}

let request: AbortController | undefined
let timer: number | undefined

async function refresh() {
  if (request || document.hidden) return
  const current = new AbortController()
  request = current
  loading.value = true
  try {
    const result = await fetchPositionAdjustmentActivity(props.token, current.signal)
    if (current.signal.aborted) return
    data.value = result
    error.value = ''
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取加减仓记录。'
  } finally {
    request = undefined
    loading.value = false
  }
}

onMounted(() => {
  void refresh()
  timer = window.setInterval(refresh, 15_000)
  document.addEventListener('visibilitychange', refresh)
})
onUnmounted(() => {
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
  request?.abort()
})
</script>

<template>
  <div :aria-busy="loading">
    <div class="adjustment-toolbar">
      <div class="adjustment-filters">
        <label class="field contract-search">
          搜索合约
          <input v-model="contractInput" type="search" placeholder="如 ETH 或 xyz:AAPL" autocomplete="off" spellcheck="false">
        </label>
        <label class="field">
          异动类型
          <select v-model="kind">
            <option value="">加仓和减仓</option>
            <option value="added">加仓</option>
            <option value="reduced">减仓</option>
          </select>
        </label>
        <label class="field">
          持仓方向
          <select v-model="direction">
            <option value="">全部方向</option>
            <option value="LONG">多仓</option>
            <option value="SHORT">空仓</option>
          </select>
        </label>
        <label class="field">
          最低成交额（USDC）
          <input v-model.number="minimumNotional" type="number" inputmode="decimal" min="0" step="any" placeholder="不限">
        </label>
        <label class="field adjustment-sort">
          排序
          <select v-model="sort">
            <option value="fills">成交笔数</option>
            <option value="orders">已识别订单数</option>
            <option value="recent">最近异动</option>
            <option value="notional">成交额（折合 USDC）</option>
          </select>
        </label>
        <label class="frequent-filter"><input v-model="frequentOnly" type="checkbox">仅频繁异动</label>
      </div>
      <button type="button" class="btn small" :disabled="loading" @click="refresh"><Refresh aria-hidden="true" />刷新</button>
    </div>
    <p class="adjustment-note">
      <span v-if="data" class="adjustment-counts">
        {{ assets.length }} 个标的
        <template v-for="key in visibleMetrics" :key="key"> · {{ metricLabels[key] }} {{ shownCounts[key].toLocaleString('zh-CN') }} 笔成交</template>
      </span>
      <span v-if="data">Hyperliquid · {{ shortTime(data.startTime) }} 至 {{ shortTime(data.endTime) }}（北京时间）</span>
      <span class="adjustment-method">一单可分多笔成交。减仓含平仓和反手时平掉的仓位。<template v-if="frequentOnly">同组合、同合约、同方向有至少 {{ frequentMinimum }} 个已识别的加仓或减仓订单才显示。</template></span>
    </p>
    <p v-if="error" class="notice warning" role="status">{{ error }}<span v-if="data"> 当前显示上次读取的结果。</span></p>
    <div v-if="incomplete.length || shownCounts.missing" class="notice warning">
      <p role="status">
        <template v-if="incomplete.length">监控名单中，{{ incomplete.map(row => portfolioName(row.id)).join('、') }}的成交记录可能不完整。</template>
        <template v-if="shownCounts.missing">当前结果中 {{ shownCounts.missing.toLocaleString('zh-CN') }} 笔成交缺订单号，已计入成交笔数、数量和金额，未计入订单数。</template>
      </p>
      <details v-if="gaps.length" class="adjustment-gaps">
        <summary>{{ gapSymbols }} 共 {{ gaps.length }} 处仓位不连续，查看时段</summary>
        <p v-for="(gap, index) in gaps" :key="index">
          {{ portfolioName(gap.portfolioId) }} · {{ gap.symbol }} · {{ formatTradeTime(gap.previousAt) }} 至 {{ formatTradeTime(gap.nextAt) }}
        </p>
      </details>
    </div>
    <ScrollingTable v-if="assets.length" class="adjustment-scroll" label="最近 24 小时加减仓汇总" :reset-key="contractQuery">
      <table class="adjustment-table">
        <thead>
          <tr>
            <th scope="col">标的</th>
            <th scope="col">涉及组合</th>
            <th v-for="key in visibleMetrics" :key="key" scope="col" class="numeric">{{ metricLabels[key] }}</th>
            <th scope="col" class="numeric" :aria-sort="sort === 'recent' ? 'descending' : undefined">最近异动（北京时间）</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="asset in assets" :key="asset.underlying">
            <tr :class="{ 'expanded-asset': expanded === asset.underlying }">
              <th scope="row">
                <button type="button" class="text-button asset-toggle" :aria-expanded="expanded === asset.underlying"
                  :aria-controls="expanded === asset.underlying ? detailId(asset.underlying) : undefined"
                  :aria-label="asset.underlying + ' 组合明细'" @click="expanded = expanded === asset.underlying ? '' : asset.underlying">
                  <ArrowRight aria-hidden="true" />{{ asset.underlying }}
                </button>
                <small v-if="asset.matchedContract" class="matched-contract">{{ asset.matchedContract }}</small>
              </th>
              <td class="asset-portfolio">
                {{ asset.portfolioCount === 1 ? portfolioName(asset.rows[0].portfolioId) : asset.portfolioCount + ' 个组合' }}
              </td>
              <td v-for="key in visibleMetrics" :key="key" class="numeric">
                <template v-if="asset[key]">
                  <strong>{{ formatAdjustmentCount(asset[key]) }}</strong>
                  <small v-if="asset[key].notionalUsdc != null">
                    {{ asset[key].partial ? '已折算 ' : '' }}{{ amount(asset[key].notionalUsdc, 'USDC') }}
                  </small>
                  <small v-else>折算待更新</small>
                </template>
                <span v-else class="muted">—</span>
              </td>
              <td class="numeric time-cell" :title="formatTradeTime(asset.endedAt)">{{ shortTime(asset.endedAt) }}</td>
            </tr>
            <tr v-if="expanded === asset.underlying">
              <td :colspan="3 + visibleMetrics.length" class="breakdown-cell">
                <div :id="detailId(asset.underlying)" class="breakdown-scroll" tabindex="0" role="region"
                  :aria-label="asset.underlying + ' 组合明细'">
                  <table class="breakdown-table">
                    <thead><tr>
                      <th scope="col">组合 / 合约</th>
                      <th scope="col">方向</th>
                      <th v-for="key in visibleMetrics" :key="key" scope="col" class="numeric">{{ metricLabels[key] }}</th>
                      <th scope="col" class="numeric">当前总仓位</th>
                      <th scope="col" class="numeric">当前成本价</th>
                      <th scope="col" class="numeric">当前浮盈亏</th>
                      <th scope="col" class="numeric">成交</th>
                    </tr></thead>
                    <tbody>
                      <tr v-for="row in asset.rows" :key="row.portfolioId + ':' + row.id">
                        <td>
                          <a class="trader-link" :href="monitorDetailUrl(row.portfolioId)" target="_blank" rel="noopener noreferrer">
                            {{ portfolioName(row.portfolioId) }}
                          </a>
                          <small>{{ row.symbol }}<span v-if="gaps.some(gap => gap.portfolioId === row.portfolioId && gap.symbol === row.symbol)" class="gap-label"> · 仓位不连续</span></small>
                        </td>
                        <td><span class="direction" :class="row.side === 'LONG' ? 'long' : 'short'">{{ row.side === 'LONG' ? '多仓' : '空仓' }}</span></td>
                        <td v-for="key in visibleMetrics" :key="key" class="numeric">
                          <template v-if="row[key]">
                            <strong>{{ formatNumber(row[key].quantity) }} {{ row.quantityUnit }}</strong>
                            <small>{{ formatAdjustmentCount(row[key]) }}</small>
                            <small>{{ amount(row[key].notional, row.notionalAsset) }}</small>
                          </template>
                          <span v-else class="muted">—</span>
                        </td>
                        <td class="numeric"><PositionAdjustmentHolding :adjustment="row" /></td>
                        <td class="numeric">{{ formatPositionActivityPrice(adjustmentPositionValuation(row)) }}</td>
                        <td class="numeric"><PositionActivityPnl :position="adjustmentPositionValuation(row)" /></td>
                        <td class="numeric">
                          <button type="button" class="text-button" aria-haspopup="dialog"
                            :aria-label="'查看 ' + portfolioName(row.portfolioId) + ' ' + row.symbol + (row.side === 'LONG' ? ' 多仓' : ' 空仓') + ' 成交明细'"
                            @click="emit('details', row, kind)">成交明细</button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </ScrollingTable>
    <div v-else-if="data || !error" class="empty-state">
      <strong v-if="!data" role="status">正在读取加减仓记录…</strong>
      <strong v-else-if="!data.portfolios.length" role="status">监控名单中暂无 Hyperliquid 组合</strong>
      <strong v-else-if="!data.events.length" role="status">最近 24 小时暂无已记录的加减仓</strong>
      <template v-else-if="!matchingEvents.length">
        <strong role="status">最近 24 小时没有匹配的合约异动</strong>
        <button class="text-button" type="button" @click="contractInput = ''">清除搜索</button>
      </template>
      <template v-else>
        <strong role="status">暂无符合筛选条件的标的</strong>
        <button class="text-button" type="button" @click="resetFilters">
          {{ contractQuery ? '查看匹配合约的全部异动' : '查看全部加减仓' }}
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.adjustment-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 12px;
  padding: 14px 22px 8px;
}
.adjustment-filters { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 10px; }
.adjustment-filters :is(select, input[type='number'], input[type='search']) { width: 120px; height: 34px; }
.adjustment-filters .contract-search input { width: 170px; }
.adjustment-filters .adjustment-sort select { width: 158px; }
.frequent-filter { display: flex; gap: 6px; align-items: center; min-height: 34px; font-size: 13px; }
.frequent-filter input { margin: 0; accent-color: var(--green); }
.adjustment-note {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 14px;
  padding: 0 22px 12px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
}
.adjustment-scroll :deep(.scrolling-table-content) { width: 100%; }
.adjustment-counts { font-size: 14px; font-weight: 650; color: var(--text, #1e3932); }
.adjustment-method { flex-basis: 100%; }
.adjustment-gaps { margin-top: 4px; }
.adjustment-gaps summary { cursor: pointer; font-weight: 600; }
.adjustment-gaps p { font-variant-numeric: tabular-nums; margin-top: 4px; }
.adjustment-table { min-width: 790px; }
.adjustment-table tbody :is(td, th) { padding-block: 8px; }
.adjustment-table th[scope='row'] { background: transparent; border: 0; border-bottom: 1px solid #e9eee7; }
.adjustment-table small { display: block; margin-top: 3px; font-size: 11px; }
.adjustment-table .text-button { padding-inline: 0; }
.asset-toggle { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; font-size: 14px; }
.asset-toggle svg { width: 15px; height: 15px; flex: none; }
.asset-toggle[aria-expanded='true'] svg { transform: rotate(90deg); }
.matched-contract { margin-inline-start: 21px; }
.asset-portfolio { white-space: normal; overflow-wrap: anywhere; }
.expanded-asset { background: #f5f8f3; }
.adjustment-table .breakdown-cell { padding: 0; }
.breakdown-scroll { overflow: auto; contain: inline-size; }
.breakdown-table { min-width: 850px; background: #fafcf8; }
.breakdown-table :is(td, th) { padding-inline: 8px; }
.breakdown-table :is(td, th):last-child { position: sticky; right: 0; background: #fafcf8; }
.gap-label { color: #845516; }
.adjustment-table .breakdown-table thead { position: static; }
.breakdown-table a { font-weight: 650; }
.notice { margin: 4px 22px 10px; }
@media (max-width: 600px) {
  .adjustment-toolbar, .adjustment-note { padding-inline: 12px; }
  .adjustment-table :is(td, th) { padding-inline: 8px; }
  .adjustment-table .breakdown-cell { padding: 0; }
  .notice { margin-inline: 12px; }
}
</style>
