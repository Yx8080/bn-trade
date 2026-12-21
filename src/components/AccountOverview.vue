<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { CaretBottom, CaretTop, Lock, Refresh, Sort, Wallet } from '@element-plus/icons-vue'
import { binancePerpetual } from '../../shared/lead-portfolios.js'
import { getPositionSources, isUsdtFuturesSymbol, type getSpotAccount, type FuturesAccount, type FuturesSession,
  type Position, type PositionAttribution } from '../futures'
import { formatReturnRate, marginReturn } from '../pnl'
import type { LeadPortfolio } from '../portfolios'
import { estimateFunding, formatFundingCountdown, isLongPosition, markPosition } from '../position-funding'
import { summarizeRealizedPnl } from '../position-pnl'
import { formatAmount, formatFee, formatMarketPrice, formatNumber, formatTradeTime, numericValue } from '../trades'
import { usePositionDetails } from '../usePositionDetails'
import FuturesPositionHistory from './FuturesPositionHistory.vue'
import PositionCloseDialog from './PositionCloseDialog.vue'
import PositionComparisonDialog from './PositionComparisonDialog.vue'

type PnlColumn = 'unrealized' | 'realized'
const pnlColumns: { key: PnlColumn; label: string; title?: string }[] = [
  { key: 'unrealized', label: '未实现盈亏' },
  { key: 'realized', label: '已实现盈亏', title: '部分平仓盈亏加上已结算资金费，成交手续费另计。按保证金币种金额排序。' },
]

const props = defineProps<{
  market: 'spot' | 'futures'
  session: FuturesSession | null
  token: string
  monitorEntries: LeadPortfolio[]
  account?: FuturesAccount
  spotAccount?: Awaited<ReturnType<typeof getSpotAccount>>
  loading: boolean
  error: string
  fetchedAt: number
  live?: boolean
  fundingRevision?: number
  orderSymbol?: string
}>()
const emit = defineEmits<{ refresh: []; selectContract: [symbol: string] }>()
const tab = ref<'positions' | 'balances' | 'history'>(props.market === 'futures' ? 'positions' : 'balances')
const pnlSortColumn = ref<PnlColumn>('unrealized')
const pnlSortDirection = ref<'ascending' | 'descending'>('descending')
const pnlSortIcon = computed(() => pnlSortDirection.value === 'ascending' ? CaretTop : CaretBottom)
const selectedPosition = shallowRef<Position | null>(null)
const comparisonSymbol = ref('')
watch([() => props.session, () => props.token, () => props.market], () => {
  selectedPosition.value = null
  comparisonSymbol.value = ''
}, { flush: 'sync' })
const historyRevision = ref(0)
const proof = ref<PositionAttribution[]>([])
const sourceError = ref('')
const sourceLoading = ref(false)
const sourceRetry = ref(0)
const fundingScopes = { position: '本轮持仓', symbolSinceOpen: '开仓以来 · 合约合计', symbol: '近 7 天 · 合约合计' }
const positionRevision = computed(() => (props.account?.positions ?? [])
  .map(({ symbol, positionSide, quantity, entryPrice, updateTime }) => [symbol, positionSide, quantity, entryPrice, updateTime].join(':'))
  .sort().join(','))
const { details: positionDetails, now: fundingNow } = usePositionDetails(
  () => props.market === 'futures' && tab.value === 'positions' ? props.account : undefined,
  () => props.session,
  () => props.token,
)
watch([tab, positionRevision, () => props.session, () => props.token, () => props.fundingRevision, sourceRetry], async (
  [active, revision, session, token], [, , previousSession, previousToken], cleanup,
) => {
  if (!revision || session !== previousSession || token !== previousToken) proof.value = []
  sourceError.value = ''
  sourceLoading.value = false
  if (active !== 'positions' || !revision || !session || !token || props.market !== 'futures') return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  sourceLoading.value = true
  try {
    const result = await getPositionSources(token, controller.signal)
    if (controller.signal.aborted) return
    if (result.environment !== session.environment || !Array.isArray(result.positions)) throw Error('返回的来源记录与当前账户环境不一致。')
    proof.value = result.positions
  } catch (cause) {
    if (!controller.signal.aborted) sourceError.value = cause instanceof Error ? cause.message : '读取持仓成交失败。'
  } finally {
    if (!controller.signal.aborted) sourceLoading.value = false
  }
}, { immediate: true })
const positions = computed(() => {
  const byLeg = new Map(proof.value.map(row => [row.symbol + ':' + row.positionSide, row]))
  const current = props.account?.positions ?? []
  const positionsPerSymbol = new Map<string, number>()
  for (const { symbol } of current) positionsPerSymbol.set(symbol, (positionsPerSymbol.get(symbol) ?? 0) + 1)
  return current.map(position => {
    const origin = byLeg.get(position.symbol + ':' + position.positionSide)
    const matches = origin?.quantity === position.quantity && origin.entryPrice === position.entryPrice
      && origin.updateTime === position.updateTime
    const partialClose = matches && origin.partialClose?.asset === position.marginAsset ? origin.partialClose : null
    const settledFunding = matches ? origin.settledFunding ?? null : null
    const hasOtherLeg = positionsPerSymbol.get(position.symbol) !== 1
    const realizedPnl = summarizeRealizedPnl(partialClose, settledFunding, hasOtherLeg)
    const details = positionDetails.value.get(position.symbol)
    const funding = details?.funding
    const marked = markPosition(position, details?.liveMarkPrice)
    const roi = marginReturn(marked.unrealizedPnl, marked.positionMargin)
    return { ...position, marked, roi, direction: isLongPosition(position) ? '多' : '空', realizedPnl,
      realizedPnlTitle: realizedPnlDetails(partialClose, settledFunding), leverage: details?.leverage, funding,
      fundingPayment: funding ? estimateFunding(position, funding) : null }
  })
})
const sortedPositions = computed(() => {
  const column = pnlSortColumn.value
  const direction = pnlSortDirection.value === 'ascending' ? 1 : -1
  const rows = positions.value.map(position => {
    const amount = column === 'unrealized'
      ? position.marked.unrealizedPnl
      : position.realizedPnl?.amounts.find(({ asset }) => asset === position.marginAsset)?.amount
    return { position, amount: numericValue(amount) }
  })
  rows.sort((left, right) => {
    if (left.amount === right.amount) return 0
    if (left.amount === null) return 1
    if (right.amount === null) return -1
    return (left.amount - right.amount) * direction
  })
  return rows.map(({ position }) => position)
})
function sortPnl(column: PnlColumn) {
  pnlSortDirection.value = pnlSortColumn.value === column && pnlSortDirection.value === 'descending'
    ? 'ascending' : 'descending'
  pnlSortColumn.value = column
}
function formatPositionPrice(value: string) {
  const price = Number(value)
  return price > 1 ? formatAmount(price) : formatNumber(price)
}
function signedMarketAmount(amount: string) {
  return (Number(amount) > 0 ? '+' : '') + formatMarketPrice(amount)
}
function realizedPnlDetails(partialClose: PositionAttribution['partialClose'], funding: PositionAttribution['settledFunding']) {
  const close = partialClose
    ? `部分平仓盈亏 ${signedMarketAmount(partialClose.realizedPnl)} ${partialClose.asset}，已平 ${formatMarketPrice(partialClose.quantity)}`
    : '部分平仓盈亏待核对'
  if (!funding) return `${close}\n已结算资金费待核对`
  const amounts = funding.amounts.map(({ asset, amount }) => `${signedMarketAmount(amount)} ${asset}`).join('，')
  return `${close}\n已结算资金费 ${amounts || '暂无结算'}（${fundingScopes[funding.scope]}）\n`
    + `${formatTradeTime(funding.since)} 至 ${formatTradeTime(funding.through)}（UTC+8）`
}
function fundingPaymentLabel(amount: number) {
  const absolute = Math.abs(amount)
  const value = absolute > 0 && absolute < 0.001 ? '<0.001' : formatFee(absolute)
  const label = amount > 0 ? '预计收入' : amount < 0 ? '预计扣除' : '预计'
  return `${label} ${value}`
}
function refresh() {
  historyRevision.value++
  emit('refresh')
}
</script>

<template>
  <section class="panel account-card" :aria-busy="loading">
    <div class="ledger-heading">
      <div class="section-title">
        <div class="title-icon"><Wallet /></div>
        <h2>{{ market === 'futures' ? '合约账户' : '现货账户' }}</h2>
      </div>
      <button v-if="session" class="btn small" :disabled="loading" @click="refresh">
        <Refresh />
        {{ loading ? '更新中…' : '刷新账户' }}
      </button>
    </div>
    <div v-if="!session" class="empty-state">
      <span class="empty-icon"><Lock /></span>
      <strong>本地{{ market === 'futures' ? '合约' : '现货' }}账户未就绪</strong>
    </div>
    <template v-else>
      <div v-if="market === 'futures'" class="account-tabs" role="group" aria-label="合约账户视图">
        <button type="button" :class="{ active: tab === 'positions' }" :aria-pressed="tab === 'positions'" @click="tab = 'positions'">
          当前持仓
        </button>
        <button type="button" :class="{ active: tab === 'balances' }" :aria-pressed="tab === 'balances'" @click="tab = 'balances'">账户余额</button>
        <button type="button" :class="{ active: tab === 'history' }" :aria-pressed="tab === 'history'" @click="tab = 'history'">仓位历史</button>
      </div>
      <FuturesPositionHistory v-if="market === 'futures' && tab === 'history'" :environment="session.environment"
        :token="token" :revision="historyRevision" />
      <p v-else-if="error" class="notice error" role="alert">{{ error }}</p>
      <div v-else-if="tab === 'positions'" class="table-scroll position-table" tabindex="0" role="region" aria-label="当前合约持仓">
        <table>
          <thead>
            <tr>
              <th>合约</th>
              <th class="numeric" title="按当前标记价格计算的仓位初始保证金">保证金</th>
              <th class="numeric">数量</th>
              <th class="numeric">开仓均价</th>
              <th class="numeric">标记价格</th>
              <th v-for="column in pnlColumns" :key="column.key" scope="col" class="numeric position-sort-heading"
                :aria-sort="pnlSortColumn === column.key ? pnlSortDirection : undefined" :title="column.title">
                <button type="button" class="position-sort" @click="sortPnl(column.key)">
                  {{ column.label }}
                  <component :is="pnlSortColumn === column.key ? pnlSortIcon : Sort" aria-hidden="true" />
                </button>
              </th>
              <th class="numeric" title="未实现盈亏 ÷ 仓位初始保证金">收益率</th>
              <th class="numeric" title="预计收付按当前仓位数量、标记价格和资金费率计算，以币安结算为准。">资金费率 / 下次结算</th>
              <th scope="col" class="position-action">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="position in sortedPositions"
              :key="position.symbol + position.positionSide"
              :class="{ 'selected-contract': orderSymbol === position.symbol }"
            >
              <td>
                <button v-if="market === 'futures' && isUsdtFuturesSymbol(position.symbol)" type="button"
                  class="text-button position-symbol" :aria-label="'选择 ' + position.symbol + ' 手动交易'"
                  :aria-current="orderSymbol === position.symbol ? 'true' : undefined"
                  title="切换手动交易标的" @click="emit('selectContract', position.symbol)">{{ position.symbol }}</button>
                <strong v-else>{{ position.symbol }}</strong>
                <span v-if="position.leverage" class="position-leverage" title="当前杠杆倍数">{{ ' · ' + position.leverage + 'X' }}</span>
                <span class="position-direction">{{ ' · ' + position.direction }}</span>
                <button v-if="market === 'futures' && binancePerpetual(position.symbol)" type="button"
                  class="text-button comparison-link" aria-haspopup="dialog"
                  :aria-label="'同标的持仓 ' + position.symbol + ' ' + position.direction + '仓'"
                  @click="comparisonSymbol = position.symbol">同标的持仓</button>
              </td>
              <td class="numeric">
                <template v-if="Number.isFinite(position.marked.positionMargin)">
                  {{ formatAmount(position.marked.positionMargin) }} <small>{{ position.marginAsset }}</small>
                </template>
                <template v-else>—</template>
              </td>
              <td class="numeric">{{ formatNumber(Math.abs(Number(position.quantity))) }}</td>
              <td class="numeric">{{ formatPositionPrice(position.entryPrice) }}</td>
              <td class="numeric">{{ formatPositionPrice(position.marked.markPrice) }}</td>
              <td
                class="numeric pnl-cell"
                :class="{
                  gain: position.marked.unrealizedPnl > 0,
                  loss: position.marked.unrealizedPnl < 0,
                }"
              >
                {{ formatAmount(position.marked.unrealizedPnl) }}
                <small>{{ position.marginAsset }}</small>
              </td>
              <td class="numeric" :title="position.realizedPnlTitle">
                <template v-if="position.realizedPnl">
                  <div v-for="{ asset, amount } in position.realizedPnl.amounts" :key="asset" class="pnl-cell"
                    :class="{ gain: Number(amount) > 0, loss: Number(amount) < 0 }">
                    {{ signedMarketAmount(amount) }} <small>{{ asset }}</small>
                  </div>
                  <span v-if="position.realizedPnl.basis === 'contract'" class="position-amount-detail">含合约资金费 · 参考</span>
                  <span v-else-if="position.realizedPnl.basis === 'partialClose'" class="position-amount-detail">仅减仓盈亏</span>
                </template>
                <span v-else class="source-loading">{{ sourceLoading ? '正在核对…' : '待核对' }}</span>
              </td>
              <td class="numeric pnl-cell" :class="{ gain: (position.roi ?? 0) > 0, loss: (position.roi ?? 0) < 0 }"
                :title="position.roi === null ? '暂未取得仓位初始保证金' : undefined">
                {{ formatReturnRate(position.roi) }}
              </td>
              <td class="numeric">
                <template v-if="position.funding && position.funding.nextFundingTime > fundingNow">
                  {{ formatNumber(Number(position.funding.rate) * 100) }}%
                  <span v-if="position.fundingPayment !== null" class="funding-payment"
                    :class="{ gain: position.fundingPayment > 0, loss: position.fundingPayment < 0 }">
                    {{ fundingPaymentLabel(position.fundingPayment) }} <small>{{ position.marginAsset }}</small>
                  </span>
                  <span class="funding-countdown" :title="formatTradeTime(position.funding.nextFundingTime) + ' UTC+8'">
                    距结算 {{ formatFundingCountdown(position.funding.nextFundingTime, fundingNow) }}
                    <template v-if="position.funding.intervalHours"> · 每 {{ position.funding.intervalHours }} 小时</template>
                  </span>
                </template>
                <span v-else-if="position.funding" class="funding-countdown">结算数据更新中…</span>
                <span v-else title="暂无资金费数据" class="source-loading">—</span>
              </td>
              <td class="position-action">
                <button type="button" class="btn small" :aria-label="'平仓 ' + position.symbol + ' ' + position.direction + '仓'"
                  :disabled="loading || !token" @click="selectedPosition = position">平仓</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="!account?.positions.length" class="blank-row">
          {{ loading ? '正在读取持仓…' : '暂无 U 本位合约持仓' }}
        </p>
        <p v-if="sourceError" class="notice warning" role="status">持仓成交核对失败。{{ sourceError }}
          <button type="button" class="text-button" @click="sourceRetry++">重试</button>
        </p>
      </div>
      <div v-else class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>资产</th>
              <th class="numeric">{{ market === 'spot' ? '可用余额' : '钱包余额' }}</th>
              <th class="numeric">{{ market === 'spot' ? '冻结金额' : '可用余额' }}</th>
            </tr>
          </thead>
          <tbody v-if="market === 'spot'">
            <tr v-for="balance in spotAccount?.balances" :key="balance.asset">
              <td>
                <strong>{{ balance.asset }}</strong>
              </td>
              <td class="numeric">{{ balance.free }}</td>
              <td class="numeric">{{ balance.locked }}</td>
            </tr>
          </tbody>
          <tbody v-else>
            <tr v-for="balance in account?.balances" :key="balance.asset">
              <td>
                <strong>{{ balance.asset }}</strong>
              </td>
              <td class="numeric">{{ balance.walletBalance }}</td>
              <td class="numeric">{{ balance.availableBalance }}</td>
            </tr>
          </tbody>
        </table>
        <p
          v-if="!(market === 'spot' ? spotAccount?.balances.length : account?.balances.length)"
          class="blank-row"
        >
          {{ loading ? '正在读取余额…' : '暂无资产余额' }}
        </p>
      </div>
      <div v-if="tab !== 'history' && fetchedAt" class="ledger-footer">
        <span>最近读取 {{ formatTradeTime(fetchedAt) }} UTC+8</span>
        <span v-if="live">账户推送已连接</span>
      </div>
      <PositionCloseDialog v-if="market === 'futures'" :key="session.environment + ':' + session.id"
        :session="session" :token="token" :position="selectedPosition" @close="selectedPosition = null" @refresh="refresh" />
      <PositionComparisonDialog v-if="comparisonSymbol" :key="comparisonSymbol" :symbol="comparisonSymbol"
        :entries="monitorEntries" :token="token" @close="comparisonSymbol = ''" />
    </template>
  </section>
</template>

<style scoped>
.position-sort-heading { padding: 0; }
.position-sort {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  width: 100%;
  padding: 13px 15px;
  border: 0;
  background: transparent;
  color: inherit;
  font-weight: inherit;
}
.position-sort svg { width: 12px; height: 12px; }
.position-sort:hover,
.position-sort-heading[aria-sort] .position-sort { color: var(--green); }
.position-sort:focus-visible { outline-offset: -3px; }
.position-symbol { font-size: inherit; font-weight: 700; }
.selected-contract,
.selected-contract:hover { background: #eef6f1; }
.selected-contract > td:first-child { box-shadow: inset 2px 0 var(--green); }
.source-loading { font-size: 12px; color: var(--muted); }
.comparison-link { display: block; margin-top: 3px; font-size: 12px; white-space: nowrap; }
.position-amount-detail { display: block; margin-top: 3px; color: var(--muted); font-size: 11px; font-weight: 500; }
.position-leverage,
.position-direction { color: var(--muted); font-weight: 600; }
.funding-payment { margin-inline-start: 5px; font-weight: 650; }
.funding-countdown { display: block; margin-top: 3px; color: var(--muted); font-size: 11px; }
.position-action { text-align: right; }
@container futures-desk (min-width: 1480px) {
  .position-table :is(th, td) { padding-inline: 11px; }
  .position-table :is(th, td):first-child { padding-inline-start: 18px; }
  .position-table :is(th, td):last-child { padding-inline-end: 18px; }
  .position-table .position-sort-heading { padding-inline: 0; }
  .position-sort { padding-inline: 11px; }
}
@media (max-width: 760px) {
  .position-action { position: sticky; right: 0; box-shadow: -1px 0 var(--line); }
  td.position-action { background: #fff; }
  .selected-contract > td.position-action { background: #eef6f1; }
}
.table-scroll .notice { margin-inline: 16px; }
</style>
