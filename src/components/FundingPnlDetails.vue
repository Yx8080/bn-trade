<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { LiveRow } from '../funding-live'
import type { SimulationRun } from '../funding-arbitrage'
import { pnlQuery, type FundingPnlPage, type FundingPnlPoint } from '../funding-pnl'
import FundingPnlChart from './FundingPnlChart.vue'
import FundingOrderTiming from './FundingOrderTiming.vue'
import { requestLivePnl } from '../futures'
import { formatTradeTimeMs, requestSimulationPnl } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ row: LiveRow | SimulationRun; token?: string }>()
const emit = defineEmits<{ close: [] }>()
const live = computed(() => typeof props.row.id === 'string')
const result = computed(() => 'result' in props.row ? props.row.result : undefined)
const data = shallowRef<FundingPnlPage>()
const loading = ref(false)
const error = ref('')
const pages = ref<number[]>([])
const table = ref<HTMLElement>()
let controller: AbortController | undefined
let timer: number
const value = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8, minimumFractionDigits: 2, signDisplay: 'exceptZero' })
const amount = (v?: number | null) => v == null ? '—' : value.format(v)
const sign = (v?: number | null) => v == null ? '' : v > 0 ? 'gain' : v < 0 ? 'loss' : ''
const moment = (at: number) => formatTradeTimeMs(at).slice(11)
const label = (p: FundingPnlPoint) => p.event === 'external' ? '其他订单平仓' : p.event === 'exit' ? (Number(p.remaining) ? '部分平仓' : '平仓')
  : p.event === 'entry' ? '开仓' : p.event === 'depth' ? '深度不足' : '盘口'
const active = computed(() => ['opening', 'open', 'closing', 'retrying', 'verifying'].includes(props.row.state))
const observing = computed(() => !!data.value?.serverNow && data.value.serverNow < props.row.scheduledAt + 6500)

async function load(cursors = pages.value) {
  window.clearTimeout(timer)
  controller?.abort()
  const current = new AbortController()
  controller = current
  loading.value = true
  try {
    const id = props.row.id
    const query = pnlQuery(id, cursors.at(-1))
    const page = typeof id === 'number' ? await requestSimulationPnl(current.signal, query)
      : await requestLivePnl(props.token ?? '', current.signal, query)
    if (current.signal.aborted) return
    if (!Array.isArray(page?.points)) throw new Error('无法读取盈亏明细。')
    if (table.value && cursors !== pages.value) table.value.scrollTop = 0
    pages.value = cursors
    data.value = page
    error.value = ''
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取失败，请重试。'
  } finally {
    if (!current.signal.aborted) {
      loading.value = false
      if (!pages.value.length && (active.value || observing.value)) timer = window.setTimeout(() => load(), 800)
    }
  }
}
onMounted(() => load())
watch(() => props.token, () => emit('close'))
watch([() => props.row.state, () => props.row.pnl?.totals?.[0]?.net,
  () => 'income' in props.row ? props.row.income?.checkedAt : result.value?.fundingAt], () => {
  if (!pages.value.length) void load()
})
onUnmounted(() => { window.clearTimeout(timer); controller?.abort() })

</script>

<template>
  <WorkspaceDialog :title="row.symbol + ' · ' + (live ? '实盘' : '策略') + '盈亏明细'" class="pnl-dialog" @close="emit('close')">
    <div class="pnl-body">
      <div class="tools">
        <span>{{ row.side === 'LONG' ? '开多' : '开空' }} · {{ row.leverage }}×　计划结算（北京时间）
          <span class="schedule">{{ formatTradeTimeMs(row.scheduledAt) }} · 0 ms</span>
        </span>
        <button type="button" class="text-button" :disabled="loading" @click="load([])">刷新最新</button>
      </div>
      <p v-if="error" class="loss" role="alert">{{ error }}</p>
      <p v-else-if="!data">正在读取盈亏记录…</p>
      <template v-if="data">
        <p v-if="data.error" class="loss">采集期间发生异常，部分记录可能缺失。</p>
        <p v-if="data.externalExit" class="loss">本计划未发出平仓单。根据币安记录，其他订单于 {{ moment(data.externalExit.time) }} 平仓，以下按实际成交核算。</p>
        <div class="stats">
          <div>最高浮盈 <span v-if="data.highAt && data.high != null && data.high > 0">{{ moment(data.highAt) }}</span>
            <b class="gain">{{ data.high == null ? '—' : data.high > 0 ? amount(data.high) + ' U' : '未出现' }}</b></div>
          <div>最大浮亏 <span v-if="data.lowAt && data.low != null && data.low < 0">{{ moment(data.lowAt) }}</span>
            <b class="loss">{{ data.low == null ? '—' : data.low < 0 ? amount(data.low) + ' U' : '未出现' }}</b></div>
          <div>有效盘口<b>{{ data.samples }} 次</b></div>
        </div>
        <div v-if="data.totals" class="summary">
          <div v-for="t in data.totals" :key="t.asset">
            <strong :class="sign(t.net)">{{ t.funding == null ? '交易净额' : '净额' }} {{ amount(t.net) }} {{ t.asset }}</strong>
            <span>价差 {{ amount(t.gross) }}　手续费 {{ t.fee }}　资金费 {{ t.funding == null ? '未计入' : amount(t.funding) }}</span>
          </div>
        </div>
        <div v-else-if="result" class="summary">
          <div><strong>未计资金费 {{ amount(result.withoutFunding) }} U</strong><strong>计入后 {{ result.withFunding == null ? '待核算' : amount(result.withFunding) + ' U' }}</strong></div>
          <p>预估价差盈亏 {{ amount(result.pricePnl) }}　手续费 {{ amount(-result.fees) }}　额外滑点 {{ amount(-result.slippage) }}　资金费 {{ amount(result.funding) }} U</p>
        </div>
        <p v-else-if="live">实盘价差按成交回执估算，待开平仓成交明细齐全后核算净额。资金费以到账记录为准。</p>
        <FundingPnlChart v-if="data.settlement" :key="row.id" :at="row.scheduledAt" :data="data.settlement"
          :id="row.id" :token="token" :observing="observing" :confirmed-exit="!!(data.fillTimes?.exit || data.externalExit)" />
        <FundingOrderTiming v-if="'entryTiming' in row || 'exitTiming' in row" :row="row" />
        <details v-if="data.trades?.length">
          <summary>币安逐笔成交（{{ data.trades.length }} 笔）</summary>
          <p>资金费按同账户、同合约本轮账单核算，可能包含其他交易。不同币种分列，未折算。</p>
          <div class="scroll"><table>
            <thead><tr><th>成交时间</th><th>操作</th><th>成交价</th><th>数量</th><th>本笔已实现</th><th>手续费</th></tr></thead>
            <tbody><tr v-for="(t, i) in data.trades" :key="i">
              <td>{{ moment(t.time) }}</td><td>{{ t.event === 'entry' ? '开仓' : data.externalExit ? '其他订单平仓' : '平仓' }}</td><td>{{ t.price }}</td><td>{{ t.quantity }}</td>
              <td :class="sign(t.realized)">{{ amount(t.realized) }} {{ t.realizedAsset }}</td><td>{{ t.fee }} {{ t.feeAsset }}</td>
            </tr></tbody>
          </table></div>
        </details>
        <p v-if="!data.total">暂无持仓过程记录。历史未采集的盘口无法补录。</p>
        <template v-else>
          <p>持仓记录 · 按 20 档盘口估算浮盈亏（U）。{{ data.insufficient ? '有 ' + data.insufficient + ' 次深度不足，未估价。' : '' }}
            <span v-if="!data.samples">尚无有效盘口，无法判断持仓期间的浮动盈亏。</span></p>
          <div ref="table" class="scroll"><table>
            <thead><tr><th>时间</th><th>节点</th><th>成交或预估价</th><th>成交量</th><th>剩余数量</th><th>累计已实现估值</th><th>浮动盈亏</th></tr></thead>
            <tbody><tr v-for="p in data.points" :key="p.seq" :class="{ execution: p.quantity != null }">
              <td>{{ moment(p.time) }}</td><td>{{ label(p) }}</td><td>{{ p.price ?? '—' }}</td>
              <td>{{ p.quantity ?? '—' }}</td><td>{{ p.remaining }}</td>
              <td :class="sign(p.realized)">{{ amount(p.realized) }}</td><td :class="sign(p.floating)">{{ amount(p.floating) }}</td>
            </tr></tbody>
          </table></div>
          <div class="tools">
            <span>共 {{ data.total }} 条，最新在前</span>
            <div>
              <button v-if="pages.length" type="button" class="text-button" :disabled="loading" @click="load(pages.slice(0, -1))">较新记录</button>
              <button v-if="data.next" type="button" class="text-button" :disabled="loading" @click="load([...pages, data.next])">更早记录</button>
            </div>
          </div>
        </template>
      </template>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.pnl-dialog { width: min(900px, calc(100% - 28px)); }
.pnl-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; font-size: 12px; line-height: 1.65; color: var(--muted); font-variant-numeric: tabular-nums; }
.tools, .summary div { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; justify-content: space-between; }
.schedule { display: inline-block; white-space: nowrap; }
.stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.stats div { padding: 10px 14px; border-radius: 8px; background: #f3f7f4; }
.stats b { display: block; font-size: 17px; overflow-wrap: anywhere; }
.summary strong { font-size: 14px; }
.summary p { margin-top: 3px; }
.stats span { display: inline-block; font-size: 11px; }
.scroll { overflow: auto; max-height: 32dvh; border: 1px solid var(--line); border-radius: 9px; }
table { width: 100%; min-width: 640px; }
td, th { text-align: right; font-size: 12px; padding: 7px 10px; white-space: nowrap; }
th { position: sticky; top: 0; background: #f3f6f4; }
td:first-child, th:first-child, td:nth-child(2), th:nth-child(2) { text-align: left; }
.execution { font-weight: 600; background: #f7faf8; }
summary { color: var(--green); cursor: pointer; }
.text-button { font-size: 12px; }
@media (max-width: 550px) {
  .stats div { padding: 6px 8px; }
  .stats b { font-size: 13px; }
}
</style>
