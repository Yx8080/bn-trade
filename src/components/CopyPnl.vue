<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { Lock, Refresh } from '@element-plus/icons-vue'
import { getAccountValuation, getCopyPnl, getPlatformPnl, type AccountValuation, type FuturesSession } from '../futures'
import { isLongPosition } from '../position-funding'
import type { LeadPortfolio } from '../portfolios'
import { formatNumber, formatPnlAmount, formatPnlPrice, formatTradeTime } from '../trades'
import { usePagedRows } from '../usePagedRows'
import PnlReview from './PnlReview.vue'
import ScrollingTable from './ScrollingTable.vue'

const props = defineProps<{ session: FuturesSession | null; token: string; entries: LeadPortfolio[] }>()
const revision = ref(0)
const views = { review: '盈亏复盘', positions: '持仓估值', orders: '历史订单' } as const
const view = ref<keyof typeof views>('review')
const source = ref<'copy' | 'manual'>('copy')
const names = computed(() => new Map(props.entries.map(entry => [entry.id, entry.name || entry.id])))
const columns = [
  { key: 'realized', label: '已实现盈亏' }, { key: 'fees', label: '手续费' }, { key: 'net', label: '净额' },
] as const

const accountScope = () => props.session ? props.token : ''
const copy = usePagedRows(() => view.value === 'positions' || (view.value === 'orders' && source.value === 'copy')
  ? accountScope() : '', revision, getCopyPnl, row => row.clientOrderId)
const manual = usePagedRows(() => view.value === 'orders' && source.value === 'manual' ? accountScope() : '',
  revision, getPlatformPnl, row => `${row.market}:${row.clientOrderId}`)
const valuation = shallowRef<AccountValuation | null>(null)
const valuationError = ref('')
const valuationLoading = ref(false)
watch([accountScope, view, revision], async ([token, selected], _, onCleanup) => {
  valuationError.value = ''
  valuation.value = null
  valuationLoading.value = Boolean(token) && selected === 'positions'
  if (!token || selected !== 'positions') return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  try {
    const result = await getAccountValuation(token, controller.signal)
    if (!controller.signal.aborted) valuation.value = result
  } catch (cause) {
    if (!controller.signal.aborted) valuationError.value = cause instanceof Error ? cause.message : '持仓估值暂不可用。'
  } finally {
    if (!controller.signal.aborted) valuationLoading.value = false
  }
}, { immediate: true })
const copyData = computed(() => copy.snapshot.value?.data)
const accountPositions = computed(() => valuation.value?.accountPositions)
const openPositions = computed(() => (accountPositions.value?.rows ?? []).map(position => ({
  ...position,
  pnl: Number(position.unrealizedPnl),
  direction: isLongPosition(position) ? '多' : '空',
})).sort((left, right) => left.marginAsset.localeCompare(right.marginAsset) || left.pnl - right.pnl))
const floatingTotals = computed(() => {
  const totals = new Map<string, number>()
  for (const position of openPositions.value) {
    totals.set(position.marginAsset, (totals.get(position.marginAsset) ?? 0) + position.pnl)
  }
  return [...totals]
})
const pnlTone = (value: number) => value > 0 ? 'gain' : value < 0 ? 'loss' : ''
const ledger = computed(() => source.value === 'copy' ? copy : manual)
const rows = computed(() => {
  if (source.value === 'manual') return manual.rows.value.map(row => ({
    ...row, label: row.market === 'spot' ? '手动现货' : '手动合约', portfolio: '',
    action: row.side === 'BUY' ? '买入' : '卖出',
    price: row.quantity > 0 && row.quote > 0 ? row.quote / row.quantity : null,
  }))
  return copy.rows.value.map(row => ({
    ...row, label: '合约跟单', portfolio: names.value.get(row.portfolioId) || row.portfolioId,
    action: (row.kind === 'open' ? '开' : '平') + (row.direction === 'LONG' ? '多' : '空'),
    status: '',
  }))
})
const loading = computed(() => copy.loading.value || manual.loading.value || valuationLoading.value)
const errors = computed(() => [
  { name: '跟单账本', ledger: copy }, { name: '手动订单账本', ledger: manual },
].filter(item => item.ledger.error.value).map(({ name, ledger }) => name + ' · ' + ledger.error.value
  + (ledger.snapshot.value ? ' 显示 ' + formatTradeTime(ledger.snapshot.value.at) + ' 的记录。' : '')))
</script>

<template>
  <header class="page-heading">
    <div><h1>盈亏情况</h1><p v-if="session">{{ session.name }} <span class="env live">实盘</span></p></div>
    <button v-if="session" class="btn" :disabled="loading" @click="revision++"><Refresh />{{ loading ? '读取中' : '刷新盈亏' }}</button>
  </header>
  <section v-if="!session" class="panel empty-state">
    <span class="empty-icon"><Lock /></span><strong>本地账户就绪后将显示平台盈亏</strong>
  </section>
  <template v-else>
    <nav class="trade-tabs pnl-views" aria-label="盈亏页面视图">
      <button v-for="(label, key) in views" :key="key" type="button"
        :aria-pressed="view === key" @click="view = key">{{ label }}</button>
    </nav>
    <PnlReview v-show="view === 'review'" :token="token" :revision="revision" />
    <p v-for="message in errors" :key="message" class="notice error" role="alert">{{ message }}</p>
    <template v-if="view === 'positions'">
      <section class="panel pnl-section">
        <div class="ledger-heading">
          <h2>当前合约持仓</h2><span v-if="accountPositions?.state === 'ready'" class="count">{{ openPositions.length }} 个仓位</span>
        </div>
        <template v-if="accountPositions?.state === 'ready'">
          <template v-if="openPositions.length">
            <dl class="floating-totals" aria-label="账户浮动盈亏合计">
              <div v-for="[asset, pnl] in floatingTotals" :key="asset">
                <dt>{{ asset }} 浮动盈亏合计</dt>
                <dd :class="pnlTone(pnl)">{{ formatPnlAmount(pnl, true) }} <small>{{ asset }}</small></dd>
              </div>
            </dl>
            <div class="table-scroll" tabindex="0" role="region" aria-label="币安当前合约持仓">
              <table class="valuation-table">
                <thead><tr><th scope="col">交易对</th><th scope="col">方向</th><th scope="col" class="numeric">数量</th>
                  <th scope="col" class="numeric">开仓均价</th><th scope="col" class="numeric">标记价</th>
                  <th scope="col" class="numeric">浮动盈亏</th></tr></thead>
                <tbody><tr v-for="position in openPositions" :key="position.symbol + ':' + position.positionSide">
                  <td><strong>{{ position.symbol }}</strong></td><td>{{ position.direction }}</td>
                  <td class="numeric">{{ formatNumber(Math.abs(Number(position.quantity))) }}</td>
                  <td class="numeric">{{ formatPnlPrice(position.entryPrice) }}</td>
                  <td class="numeric">{{ formatPnlPrice(position.markPrice) }}</td>
                  <td class="numeric pnl-cell" :class="pnlTone(position.pnl)">{{ formatPnlAmount(position.pnl, true) }} <small>{{ position.marginAsset }}</small></td>
                </tr></tbody>
              </table>
            </div>
          </template>
          <p v-else class="pnl-note">币安账户当前无合约持仓。</p>
          <div v-if="accountPositions.asOf != null" class="ledger-footer">
            <span>币安账户数据</span><time>{{ formatTradeTime(accountPositions.asOf) }} UTC+8</time>
          </div>
        </template>
        <p v-else class="pnl-note" role="status">{{ valuationLoading ? '正在读取币安合约持仓…'
          : accountPositions?.state === 'unconfigured' ? '当前账户未配置币安合约访问。'
          : valuationError || '暂时无法读取币安合约持仓。' }}</p>
      </section>
      <section v-if="copyData?.openCount" class="panel pnl-section">
        <div class="ledger-heading"><h2>跟单份额估算</h2>
          <strong>{{ copyData.unrealized == null ? '等待估值' : formatPnlAmount(copyData.unrealized, true) + ' USDT' }}</strong>
        </div>
        <p class="pnl-note">按跟单成交均价估算，单独列示。<span v-if="copyData.unrealizedAt">更新于 {{ formatTradeTime(copyData.unrealizedAt) }} UTC+8</span></p>
      </section>
      <section class="panel pnl-section">
      <div class="ledger-heading"><h2>历史现货买入估值</h2></div>
      <p v-if="valuation?.valuationError" class="notice warning spot-notice" role="status">{{ valuation.valuationError }}</p>
      <p v-if="valuation?.spot.length" class="pnl-note">按平台买入成本、净数量和当前价格估算。跨交易对买卖或充提可能改变实际持有批次。这里的估值单独展示。</p>
      <div v-if="valuation?.spot.length" class="table-scroll"><table>
        <thead><tr><th>交易对</th><th class="numeric">买入数量</th><th class="numeric">成本（USDT）</th><th class="numeric">估计市值（USDT）</th><th class="numeric">未实现盈亏（USDT）</th></tr></thead>
        <tbody><tr v-for="row in valuation.spot" :key="row.symbol"><td>{{ row.symbol }}</td>
          <td class="numeric">{{ formatNumber(row.quantity) }}</td><td class="numeric">{{ formatPnlAmount(row.cost) }}</td>
          <td class="numeric">{{ formatPnlAmount(row.value) }}</td><td class="numeric">{{ row.unrealized == null ? '待估值' : formatPnlAmount(row.unrealized, true) }}</td>
        </tr></tbody>
      </table></div>
      <p v-else class="pnl-note">{{ valuation ? '暂无历史现货买入记录。' : '现货估值暂未返回。' }}</p>
      </section>
    </template>
    <section v-if="view === 'orders'" class="panel pnl-section" :aria-busy="ledger.loading.value">
      <div class="ledger-heading"><h2>平台成交记录</h2><span v-if="ledger.snapshot.value" class="count">{{ ledger.snapshot.value.data.total }} 笔</span></div>
      <p class="pnl-note">按订单查看完整历史。</p>
      <nav class="trade-tabs record-tabs" aria-label="平台成交来源">
        <button type="button" :aria-pressed="source === 'copy'" @click="source = 'copy'">合约跟单</button>
        <button type="button" :aria-pressed="source === 'manual'" @click="source = 'manual'">手动合约与现货</button>
      </nav>
      <ScrollingTable v-if="rows.length" :key="source" label="平台成交明细" :has-more="ledger.hasMore.value"
        :loading="ledger.loadingMore.value" :paused="ledger.loading.value" :error="ledger.moreError.value"
        :reset-key="ledger.scrollRevision.value" @more="ledger.loadMore">
        <table class="pnl-trades"><thead><tr><th>{{ source === 'manual' ? '最近成交时间' : '提交时间' }}（UTC+8）</th><th>交易对 / 币安订单号</th><th>下单来源</th><th>方向</th>
          <th class="numeric">成交数量</th><th class="numeric">均价</th><th v-for="item in columns" :key="item.key" class="numeric">{{ item.label }}</th></tr></thead>
          <tbody><tr v-for="row in rows" :key="`${row.label}:${row.clientOrderId}`">
            <td>{{ formatTradeTime(row.time) }}</td>
            <td :title="'客户订单号 ' + row.clientOrderId"><strong>{{ row.symbol }}</strong><small class="pnl-order-id">{{ row.orderId || row.clientOrderId }}</small></td>
            <td>{{ row.label }}<small v-if="row.portfolio" class="pnl-order-id">{{ row.portfolio }}</small></td>
            <td>{{ row.action }}<small v-if="row.status" class="pnl-order-id">{{ row.status }}</small></td>
            <td class="numeric">{{ formatNumber(row.quantity) }}</td><td class="numeric">{{ formatPnlPrice(row.price) }}</td>
            <td v-if="!row.settled && !row.amounts.length" colspan="3" class="numeric">待结算</td>
            <template v-else><td v-for="col in columns" :key="col.key" class="numeric">
              <div v-for="amount in row.amounts" :key="amount.asset">{{ formatPnlAmount(amount[col.key], col.key !== 'fees') }} <small>{{ amount.asset }}</small></div>
              <span v-if="!row.amounts.length">—</span>
            </td></template>
          </tr></tbody>
        </table>
      </ScrollingTable>
      <p v-else class="pnl-note">{{ ledger.loading.value ? '正在读取成交记录…' : ledger.snapshot.value ? '暂无此来源的平台记录。' : '平台记录暂未返回。' }}</p>
    </section>
  </template>
</template>

<style scoped>
.page-heading p { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.pnl-views { display: flex; width: fit-content; max-width: 100%; flex-wrap: wrap; }
.pnl-section { margin-top: 18px; overflow: hidden; }
.pnl-note { margin: 0 20px 15px; color: var(--muted); line-height: 1.6; font-size: 13px; }
.floating-totals { display: flex; flex-wrap: wrap; gap: 10px 26px; margin: 0 20px 16px; }
.floating-totals dt { color: var(--muted); font-size: 12px; }
.floating-totals dd { margin-top: 4px; font-size: 23px; font-weight: 700; font-variant-numeric: tabular-nums; }
.floating-totals small { color: var(--muted); font-size: 12px; }
.valuation-table { min-width: 600px; }
.spot-notice { margin: 0 20px 12px; }
.record-tabs { margin: 0 20px 12px; }
.pnl-order-id { display: block; font-size: 11px; color: var(--muted); }
.pnl-trades { min-width: 880px; }
.pnl-trades td { vertical-align: top; }
@media (max-width: 570px) {
  .pnl-views button { padding-inline: 8px; font-size: 13px; }
}
</style>
