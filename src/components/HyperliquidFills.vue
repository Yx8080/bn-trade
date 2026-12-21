<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { fetchHyperliquidFills, formatAmount, formatNumber, formatTradeAmount, formatTradeTime, hyperliquidFillAction,
  monitorDetailUrl, subscribeHyperliquidUpdates, type ObservedPositionGroup } from '../trades'
import ScrollingTable from './ScrollingTable.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ portfolioId: string; name: string; symbol?: string; position?: ObservedPositionGroup;
  embedded?: boolean; initialReductions?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const showReductions = ref(Boolean(props.initialReductions))
const positionSide = computed(() => props.position?.status === 'open' ? props.position.positionSide ?? undefined : undefined)
const reductionSide = computed(() => showReductions.value ? positionSide.value : undefined)
const title = computed(() => reductionSide.value ? '平仓成交明细' : '钱包近期成交')
const tableLabel = computed(() => reductionSide.value ? 'Hyperliquid 平仓成交' : 'Hyperliquid 钱包成交')
const useScrollingTable = computed(() => !props.embedded || Boolean(reductionSide.value))
const data = shallowRef<Awaited<ReturnType<typeof fetchHyperliquidFills>>>()
const batchSize = 50
const visibleCount = ref(batchSize)
const rows = computed(() => reductionSide.value ? data.value?.rows.slice(0, visibleCount.value) : data.value?.rows)
const loading = ref(true)
const error = ref('')
const controller = new AbortController()
let timer: number | undefined
let reading = false
let queued = false
async function refresh() {
  if (controller.signal.aborted) return
  if (reading) { queued = true; return }
  reading = true
  window.clearTimeout(timer)
  const side = reductionSide.value
  try {
    const result = await fetchHyperliquidFills(props.portfolioId, props.symbol ?? '', controller.signal, side)
    if (!controller.signal.aborted && side === reductionSide.value) {
      data.value = result
      error.value = ''
    }
  } catch (cause) {
    if (!controller.signal.aborted && side === reductionSide.value) {
      error.value = cause instanceof Error ? cause.message : '暂时无法读取钱包成交。'
    }
  } finally {
    reading = false
    if (side === reductionSide.value) loading.value = false
    if (queued) {
      queued = false
      void refresh()
    } else if (!controller.signal.aborted) timer = window.setTimeout(refresh, 8_000)
  }
}
const stopUpdates = subscribeHyperliquidUpdates([props.portfolioId], () => { void refresh() })
watch(reductionSide, () => {
  visibleCount.value = batchSize
  data.value = undefined
  error.value = ''
  loading.value = true
  void refresh()
}, { immediate: true })
onScopeDispose(() => {
  stopUpdates()
  controller.abort()
  window.clearTimeout(timer)
})
</script>

<template>
  <component :is="embedded ? 'section' : WorkspaceDialog" :class="embedded ? 'wallet-fills-inline' : 'wallet-fills-dialog'"
    v-bind="embedded ? { 'aria-label': title } : { title }" @close="emit('close')">
    <h3 v-if="embedded">{{ title }}</h3>
    <p class="dialog-description">
      <a class="trader-link" :href="monitorDetailUrl(portfolioId)" target="_blank" rel="noopener noreferrer">{{ name }} ↗</a>
      <span v-if="symbol"> · {{ symbol }}</span> · Hyperliquid · 北京时间
      <span v-if="data?.streaming" class="status active"><i></i>实时推送</span>
    </p>
    <dl v-if="position?.status === 'open'" class="position-metrics">
      <div><dt>监控到时间</dt><dd>{{ position.observedAt == null ? '未记录' : formatTradeTime(position.observedAt) }}</dd></div>
      <div><dt>标记价</dt><dd>{{ formatTradeAmount(position.markPrice) }}</dd></div>
      <div><dt>仓位名义额</dt><dd>{{ formatAmount(position.positionNotional) }}</dd></div>
      <div><dt>杠杆</dt><dd>{{ position.leverage == null ? '—' : formatNumber(position.leverage) + '×' }}</dd></div>
      <div><dt>预估强平价</dt><dd>{{ formatTradeAmount(position.liquidationPrice) }}</dd></div>
    </dl>
    <nav v-if="positionSide" class="trade-tabs wallet-fill-tabs" aria-label="成交明细范围">
      <button type="button" :aria-pressed="!showReductions" @click="showReductions = false">钱包近期成交</button>
      <button type="button" :aria-pressed="showReductions" @click="showReductions = true">累计平仓</button>
    </nav>
    <div v-if="reductionSide && data?.positionReductions && data.rows.length" class="reduction-summary">
      <strong>已记录 {{ data.rows.length }} 笔 · {{ formatNumber(data.positionReductions.closedVolume) }} {{ position?.baseAsset }}</strong>
      <span v-if="data.positionReductions.closingPnl != null">
        已实现 {{ formatAmount(data.positionReductions.closingPnl, true) }} {{ position?.asset }}
      </span>
      <span v-if="data.positionReductions.missingPnl">部分成交缺少盈亏</span>
      <span v-if="!data.positionReductions.linked">末笔成交后的仓位与当前仓位有差额，已列出本地最近一段连续记录的同向减仓。</span>
      <span v-else-if="data.positionReductions.partial">开仓记录不全</span>
    </div>
    <p v-if="error || data?.error" class="notice warning" role="status">{{ error || data?.error }}</p>
    <p v-if="data?.cappedAt && Date.now() - data.cappedAt < 7 * 86_400_000" class="notice warning" role="status">
      {{ formatTradeTime(data.cappedAt) }} 的采样触及上游成交上限，部分历史可能缺失。
    </p>
    <component :is="useScrollingTable ? ScrollingTable : 'div'" v-bind="useScrollingTable
      ? { label: tableLabel + '列表', hasMore: Boolean(reductionSide && data && visibleCount < data.rows.length), resetKey: title }
      : {}" @more="visibleCount += batchSize">
      <table :aria-label="tableLabel">
        <thead><tr><th>成交时间</th><th>合约</th><th>动作</th><th class="numeric">成交价</th>
          <th class="numeric">数量</th><th class="numeric">名义额</th><th class="numeric">平仓盈亏</th><th class="numeric">手续费</th></tr></thead>
        <tbody>
          <tr v-for="fill in rows" :key="fill.id">
            <td class="time-cell" data-label="成交时间">{{ formatTradeTime(fill.time) }}</td>
            <td data-label="合约">{{ fill.symbol }}</td><td data-label="动作">{{ hyperliquidFillAction(fill) }}</td>
            <td class="numeric" data-label="成交价">{{ formatTradeAmount(fill.price) }}</td>
            <td class="numeric" data-label="数量">{{ formatNumber(fill.quantity) }}</td>
            <td class="numeric" data-label="名义额">{{ formatAmount(fill.notional) }}</td>
            <td class="numeric" data-label="平仓盈亏"
              :class="{ gain: (fill.pnl ?? 0) > 0, loss: (fill.pnl ?? 0) < 0 }">{{ formatAmount(fill.pnl, true) }}</td>
            <td class="numeric" data-label="手续费">{{ formatTradeAmount(fill.fee) }} <small>{{ fill.feeAsset }}</small></td>
          </tr>
        </tbody>
      </table>
      <p v-if="!data?.rows.length && !error && !data?.error" class="blank-row" role="status">
        {{ loading || !data?.sampledAt ? '正在读取本地成交…' : reductionSide ? '暂无已记录的同向减仓成交。' : '暂无近期永续成交。' }}
      </p>
    </component>
    <p v-if="data?.sampledAt" class="footnote">最近采样 {{ formatTradeTime(data.sampledAt) }}<span
      v-if="!reductionSide"> · 最多显示最近 100 笔本地成交</span></p>
  </component>
</template>

<style scoped>
.wallet-fills-dialog { width: min(960px, calc(100% - 28px)); }
.dialog-description .status { margin-left: 7px; }
.position-metrics { display: flex; flex-wrap: wrap; gap: 12px 30px; margin-bottom: 14px; }
.position-metrics dt { color: var(--muted); font-size: 12px; }
.position-metrics dd { margin: 4px 0 0; font-variant-numeric: tabular-nums; }
.wallet-fills-dialog :deep(.scrolling-table) { max-height: min(47vh, 450px); }
.wallet-fills-inline h3 { font-size: 18px; margin: 12px 0 6px; }
.wallet-fill-tabs { margin-bottom: 12px; }
.reduction-summary { display: flex; flex-wrap: wrap; gap: 6px 15px; margin-bottom: 10px; font-size: 13px; color: var(--muted); }
.reduction-summary strong { color: var(--ink); }
.wallet-fills-inline :deep(.scrolling-table-content) { width: 100%; }
.wallet-fills-inline table { table-layout: fixed; }
.wallet-fills-inline th { position: sticky; top: 0; z-index: 1; }
.wallet-fills-inline :is(th, td) { padding: 8px; overflow-wrap: anywhere; white-space: normal; }
.wallet-fills-inline :is(th, td):first-child { width: 20%; }
@media (max-width: 690px) {
  .wallet-fills-inline :is(table, tbody) { display: block; }
  .wallet-fills-inline thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .wallet-fills-inline tbody tr {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px 8px;
    border-bottom: 1px solid var(--line);
    padding: 9px 0;
  }
  .wallet-fills-inline td { padding: 0; border: 0; text-align: left; }
  .wallet-fills-inline td:first-child { grid-column: span 2; width: auto; }
  .wallet-fills-inline td::before { display: block; content: attr(data-label); font-size: 11px; color: var(--muted); }
}
</style>
