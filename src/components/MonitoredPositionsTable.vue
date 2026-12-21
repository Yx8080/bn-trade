<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { leadSourceNames, portfolioDisplayId } from '../portfolios'
import { formatAmount, formatNumber, formatTradeAmount, formatTradeTime, monitorDetailUrl } from '../trades'
import type { MonitoredPosition } from '../usePortfolioHistory'
import HyperliquidFills from './HyperliquidFills.vue'
import MonitoredPositionTrades from './MonitoredPositionTrades.vue'

const props = defineProps<{ rows: MonitoredPosition[]; names: ReadonlyMap<string, string>; visible: boolean; holdings?: boolean }>()
const emit = defineEmits<{
  quote: [symbol: string]
  archived: [portfolioId: string]
  activity: [row: MonitoredPosition, trigger: HTMLButtonElement, reductions: boolean]
}>()
const activity = shallowRef<{ row: MonitoredPosition; manual: boolean; reductions: boolean }>()
const currentPosition = computed(() => props.rows.find(row => row.key === activity.value?.row.key))
const name = (id: string) => props.names.get(id) ?? portfolioDisplayId(id)
const pnlLabel = computed(() => props.rows[0]?.status === 'open' ? '浮动盈亏' : '平仓盈亏')
const showPnl = computed(() => !props.holdings || props.rows.some(row => displayedPnl(row) != null))

function displayedPnl(row: MonitoredPosition) {
  if (row.status !== 'open') return row.closingPnl
  return row.asset ? row.unrealizedPnl ?? null : null
}

function reductionPnl(row: MonitoredPosition) {
  return row.closingPnl ?? row.unlinkedReductions?.closingPnl
}

function canOpenQuote(row: MonitoredPosition) {
  return row.source === 'binance' && row.symbol.endsWith('USDT')
}

function canViewReductions(row: MonitoredPosition) {
  return row.source === 'hyperliquid' && row.status === 'open' &&
    (row.closedVolume ?? row.unlinkedReductions?.closedVolume ?? 0) > 0
}

function showActivity(row: MonitoredPosition, event: MouseEvent, view: 'fills' | 'manual' | 'reductions' = 'fills') {
  const reductions = view === 'reductions'
  if (props.holdings) {
    emit('activity', row, event.currentTarget as HTMLButtonElement, reductions)
    return
  }
  activity.value = { row, manual: view === 'manual', reductions }
}

function archive(portfolioId: string) {
  activity.value = undefined
  emit('archived', portfolioId)
}

</script>

<template>
  <div class="monitor-records">
  <table class="monitor-table position-record-table" :class="{ 'holdings-table': holdings }" role="table" aria-label="仓位明细">
    <thead>
      <tr>
        <th v-if="!holdings" scope="col">交易对</th>
        <th scope="col" class="portfolio-col">{{ holdings ? '组合／交易对' : '带单组合' }}</th>
        <th scope="col" class="direction-col">{{ holdings ? '方向' : '持仓方向' }}</th>
        <th scope="col" class="numeric notional-col">持仓金额<span class="column-unit">（USDT）</span></th>
        <th v-if="!holdings" scope="col">监控到时间</th>
        <th v-if="showPnl" scope="col" class="numeric pnl-col">{{ pnlLabel }}</th>
        <th v-if="!holdings" scope="col">监控来源</th>
        <th scope="col" class="numeric price-col">开仓均价</th>
        <th scope="col" class="numeric quantity-col">累计开仓</th>
        <th scope="col" class="numeric reduction-col">累计平仓</th>
        <th scope="col" class="numeric quantity-col">剩余数量</th>
        <th v-if="holdings" scope="col" class="observed-col">监控到时间</th>
        <th scope="col" class="action-col">操作</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="row in rows" :key="row.key">
        <td v-if="!holdings" data-label="交易对">
          <button
            v-if="canOpenQuote(row)"
            type="button"
            class="text-button"
            :aria-label="'查看 ' + row.symbol + ' 合约行情'"
            @click="emit('quote', row.symbol)"
          >
            {{ row.symbol }}
          </button>
          <strong v-else>{{ row.symbol }}</strong>
        </td>
        <td class="position-portfolio" :data-label="holdings ? undefined : '带单组合'">
          <a class="trader-link" :href="monitorDetailUrl(row.portfolioId)" target="_blank"
            rel="noopener noreferrer" :title="holdings ? '查看组合主页' : undefined">
            {{ name(row.portfolioId) }}
          </a>
          <div v-if="holdings" class="portfolio-market">
            <button v-if="canOpenQuote(row)" type="button" class="text-button"
              :aria-label="'查看 ' + row.symbol + ' 合约行情'" @click="emit('quote', row.symbol)">{{ row.symbol }}</button>
            <span v-else>{{ row.symbol }}</span>
            <span> · {{ leadSourceNames[row.source ?? 'binance'] }}</span>
          </div>
        </td>
        <td data-label="持仓方向">
          <span v-if="row.positionSide" class="direction" :class="row.positionSide === 'LONG' ? 'long' : 'short'">
            {{ row.positionSide === 'LONG' ? '多仓' : '空仓' }}
          </span>
          <span v-else>—</span>
          <small v-if="row.status === 'unmatched'" class="unmatched-label">开平记录不全</small>
          <small v-else-if="row.status === 'closed'" class="closed-label">已全平</small>
        </td>
        <td class="numeric" data-label="持仓金额（USDT）">{{ formatAmount(row.notionalUsdt) }}</td>
        <td v-if="!holdings" class="time-cell" data-label="监控到时间">{{ row.observedAt == null ? '未记录' : formatTradeTime(row.observedAt) }}</td>
        <td v-if="showPnl" class="numeric pnl-cell" :data-label="displayedPnl(row) != null || row.status !== 'open' ? pnlLabel : undefined" :class="{
          gain: (displayedPnl(row) ?? 0) > 0,
          loss: (displayedPnl(row) ?? 0) < 0,
        }">
          <template v-if="displayedPnl(row) != null">
            {{ formatAmount(displayedPnl(row), true) }} <small>{{ row.asset }}</small>
          </template>
          <small v-if="row.status !== 'open' && row.missingPnl" class="unmatched-label">记录不全</small>
        </td>
        <td v-if="!holdings" data-label="监控来源"><span class="monitor-source">{{ leadSourceNames[row.source ?? 'binance'] }}</span></td>
        <td class="numeric" data-label="开仓均价">
          {{ formatTradeAmount(row.avgOpenPrice) }} <small v-if="row.avgOpenPrice != null">{{ row.asset }}</small>
          <small v-if="row.markPrice != null" class="closed-label">标记价 {{ formatTradeAmount(row.markPrice) }}</small>
        </td>
        <td class="numeric" data-label="累计开仓">
          {{ formatNumber(row.openedVolume) }} <small v-if="row.openedVolume != null">{{ row.baseAsset }}</small>
        </td>
        <td class="numeric" :class="{ 'live-reductions': row.source === 'hyperliquid' && row.status === 'open' }" data-label="累计平仓">
          <button v-if="canViewReductions(row)" type="button" class="text-button reduction-link"
            :aria-label="`查看 ${name(row.portfolioId)} ${row.symbol} 平仓成交明细`" :aria-haspopup="holdings ? undefined : 'dialog'"
            @click="showActivity(row, $event, 'reductions')">
            {{ formatNumber(row.closedVolume ?? row.unlinkedReductions?.closedVolume) }} <small>{{ row.baseAsset }}</small>
          </button>
          <template v-else>
            {{ formatNumber(row.closedVolume) }} <small v-if="row.closedVolume != null">{{ row.baseAsset }}</small>
          </template>
          <small v-if="row.unlinkedReductions" class="unmatched-label">已记录 · 仓位待核对</small>
          <small v-else-if="row.closedVolumePartial && row.closedVolume != null" class="closed-label">已记录部分</small>
          <small v-if="row.status === 'open' && reductionPnl(row) != null && row.asset"
            class="closed-label" :class="{
              gain: (reductionPnl(row) ?? 0) > 0,
              loss: (reductionPnl(row) ?? 0) < 0,
            }">
            已实现 {{ formatAmount(reductionPnl(row), true) }} {{ row.asset }}
          </small>
        </td>
        <td class="numeric" data-label="剩余数量">
          {{ formatNumber(row.remaining) }} <small v-if="row.remaining != null">{{ row.baseAsset }}</small>
        </td>
        <td v-if="holdings" class="time-cell" data-label="监控到时间">{{ row.observedAt == null ? '未记录' : formatTradeTime(row.observedAt) }}</td>
        <td class="position-operation" :data-label="holdings ? undefined : '操作'">
          <div v-if="row.source === 'binance'" class="position-actions">
            <button type="button" class="text-button" :aria-haspopup="holdings ? undefined : 'dialog'" @click="showActivity(row, $event)">
              查看成交
            </button>
            <button v-if="row.status === 'unmatched'" type="button" class="text-button"
              aria-haspopup="dialog" @click="showActivity(row, $event, 'manual')">手动归集</button>
          </div>
          <button v-else-if="row.source === 'hyperliquid'" type="button" class="text-button"
            :aria-haspopup="holdings ? undefined : 'dialog'" @click="showActivity(row, $event)">
            {{ holdings ? '钱包成交' : '查看钱包成交' }}
          </button>
          <span v-else>—</span>
        </td>
      </tr>
    </tbody>
  </table>
  </div>
  <MonitoredPositionTrades v-if="activity?.row.source === 'binance'" :portfolio-id="activity.row.portfolioId"
    :name="name(activity.row.portfolioId)" :group="activity.manual ? activity.row : currentPosition ?? activity.row"
    :manual="activity.manual" :visible="visible" @close="activity = undefined" @archived="archive" />
  <HyperliquidFills v-else-if="activity?.row.source === 'hyperliquid'" :portfolio-id="activity.row.portfolioId"
    :name="name(activity.row.portfolioId)" :symbol="activity.row.symbol"
    :position="activity.row.status === 'open' ? currentPosition ?? activity.row : undefined"
    :initial-reductions="activity.reductions" @close="activity = undefined" />
</template>

<style scoped>
.position-actions { display: flex; flex-wrap: wrap; gap: 6px 14px; }
.reduction-link { padding: 0; font-variant-numeric: tabular-nums; text-decoration: underline; text-underline-offset: 3px; }
.unmatched-label, .closed-label { display: block; margin-top: 3px; font-weight: 400; }
.unmatched-label { color: #74591f; }
.closed-label { color: var(--muted); }
.closed-label.gain { color: var(--green); }
.closed-label.loss { color: #9a4137; }
.holdings-table { width: 100%; }
.holdings-table :is(th, td) { padding: 10px; font-variant-numeric: tabular-nums; }
.holdings-table td { font-size: 14px; }
.holdings-table small { font-size: 11px; }
.holdings-table .portfolio-col { width: 16%; }
.holdings-table .direction-col { width: 5.5%; }
.holdings-table .notional-col { width: 10.5%; }
.holdings-table .pnl-col { width: 12%; }
.holdings-table .price-col { width: 10%; }
.holdings-table .quantity-col { width: 8%; }
.holdings-table .reduction-col { width: 11%; }
.holdings-table .observed-col { width: 12%; }
.holdings-table .action-col { width: 7%; }
.holdings-table .position-portfolio .trader-link { font-weight: 600; }
.portfolio-market { color: var(--muted); font-size: 12px; margin-top: 4px; }
.portfolio-market .text-button { font-size: inherit; }
.holdings-table .position-operation button { white-space: nowrap; }
.holdings-table .live-reductions { height: 65px; }
@container (max-width: 1100px) {
  .holdings-table :is(td, th) { padding-inline: 7px; }
  .holdings-table .column-unit { display: block; }
}
@container (max-width: 960px) {
  .holdings-table, .holdings-table tbody { display: block; }
  .holdings-table thead {
    display: table-header-group;
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .holdings-table tr {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px 12px;
    padding: 12px 10px;
    border-bottom: 1px solid var(--line);
  }
  .holdings-table td:nth-child(n) { padding: 0; border: 0; text-align: left; }
  .holdings-table td[data-label]::before { content: attr(data-label); display: block; margin-bottom: 3px; color: var(--muted); font-size: 11px; }
  .holdings-table .live-reductions { height: auto; }
  .holdings-table .position-portfolio { grid-column: 1 / -2; }
  .holdings-table .position-operation { grid-column: -2 / -1; grid-row: 1; justify-self: end; }
  .holdings-table .pnl-cell:not([data-label]) { display: none; }
}
@container (max-width: 530px) {
  .holdings-table tr { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 850px) {
  .live-reductions { min-block-size: 4.5rem; }
}
</style>
