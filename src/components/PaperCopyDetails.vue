<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import { fetchPaperCopyDetail, formatNumber, formatPnlAmount, formatPnlPrice, formatTradeTime,
  type PaperCopyDetail, type PaperCopyFill, type PaperCopyPositionRow } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'
import PaperCopyPoints from './PaperCopyPoints.vue'

const props = defineProps<{ row: PaperCopyPositionRow; name: string; token: string }>()
const emit = defineEmits<{ close: [] }>()
const data = shallowRef<PaperCopyDetail>()
const loading = ref(false)
const retry = ref(0)
const error = ref('')
const table = ref<HTMLElement>()
const page = ref(0)
const pageSize = 30
const selected = ref<number>()
const stateNames = { open: '持仓中', closed: '已平仓', interrupted: '已中断' }
const tone = (net: number) => net > 0 ? 'gain' : net < 0 ? 'loss' : ''
const time = (at: number) => formatTradeTime(at).slice(5)
const isExit = (f: PaperCopyFill) => f.action === 'reduce' || f.action === 'close'
function label(f: PaperCopyFill) {
  if (f.action === 'open') return '首次开仓'
  if (f.action === 'add') return '加仓'
  return (f.net > 0 ? '盈利' : f.net < 0 ? '亏损' : '保本') + (f.action === 'close' ? '平仓' : '减仓')
}
const fills = computed(() => data.value?.fills ?? [])
const first = computed(() => fills.value[0])
const last = computed(() => fills.value.at(-1))
const groups = computed(() => ({
  all: fills.value,
  add: fills.value.filter(f => f.action === 'add'),
  exits: fills.value.filter(isExit),
  profits: fills.value.filter(f => isExit(f) && f.net > 0),
  losses: fills.value.filter(f => isExit(f) && f.net < 0),
}))
const tabs = { all: '全部', add: '加仓', exits: '减仓和平仓', profits: '盈利退出', losses: '亏损退出' }
type Filter = keyof typeof tabs
const filter = ref<Filter>('all')
const filtered = computed(() => groups.value[filter.value])
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)))
const visible = computed(() => filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
const firstProfit = computed(() => groups.value.profits[0])
const totalNet = (items: PaperCopyFill[]) => items.reduce((sum, fill) => sum + fill.net, 0)
const entryFees = computed(() => -totalNet(fills.value.filter(f => !isExit(f))))

function showPage(index: number, tab = filter.value) {
  page.value = index
  filter.value = tab
  selected.value = undefined
  table.value?.scrollTo(0, 0)
}

async function locate(fill: PaperCopyFill) {
  showPage(Math.floor(fills.value.indexOf(fill) / pageSize), 'all')
  selected.value = fill.id
  await nextTick()
  const container = table.value
  const row = container?.querySelector('.located')
  if (!row || !container) return
  container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top -
    (container.clientHeight - row.clientHeight) / 2
  container.scrollIntoView({ block: 'nearest' })
}

watch([() => props.token, () => props.row.fillCount, () => props.row.state, retry], async (_, __, onCleanup) => {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  loading.value = true
  error.value = ''
  try {
    const detail = await fetchPaperCopyDetail(props.token, controller.signal, props.row)
    if (!controller.signal.aborted) data.value = detail
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取模拟成交。'
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <WorkspaceDialog class="copy-detail" :title="row.symbol + (row.direction === 'long' ? ' · 多仓明细' : ' · 空仓明细')" @close="emit('close')">
    <p class="muted">{{ name }} · 模拟成交 · 北京时间</p>
    <p v-if="error" class="notice error" role="alert">{{ error }}
      <button type="button" class="text-button" @click="retry++">重试</button>
    </p>
    <p v-if="!data && loading" class="blank-row" role="status">正在读取模拟成交…</p>
    <p v-else-if="data && !first" class="blank-row">这笔仓位没有可核对的模拟成交。</p>
    <template v-else-if="data && first && last">
      <div class="result">
        <span>{{ stateNames[data.position.state] }} · 已实现净额
          <strong :class="tone(data.position.net)">{{ formatPnlAmount(data.position.net, true) }} USD</strong>
        </span>
        <span>毛盈亏 {{ formatPnlAmount(data.gross, true) }}　手续费 {{ formatPnlAmount(data.fees) }}</span>
        <button class="text-button" type="button" :disabled="loading" @click="retry++"><Refresh aria-hidden="true" />刷新</button>
      </div>
      <div class="milestones">
        <button type="button" @click="locate(first)">
          <span>首次开仓 · {{ formatPnlAmount(first.quantity * first.price) }} USD</span><strong>{{ formatNumber(first.price) }}</strong>
          <span>{{ time(first.executedAt) }}</span>
        </button>
        <button type="button" :disabled="!firstProfit" @click="locate(firstProfit)">
          <span>首次盈利退出 <b v-if="firstProfit" class="gain">{{ formatPnlAmount(firstProfit.net, true) }}</b></span>
          <strong>{{ formatNumber(firstProfit?.price) }}</strong>
          <span>{{ firstProfit ? time(firstProfit.executedAt) : '暂无盈利退出' }}</span>
        </button>
        <button type="button" @click="locate(last)">
          <span>{{ last.action === 'close' ? '最终平仓' : '最近成交' }}
            <b v-if="isExit(last)" :class="tone(last.net)">{{ formatPnlAmount(last.net, true) }}</b>
          </span>
          <strong>{{ formatNumber(last.price) }}</strong>
          <span>{{ time(last.executedAt) }}</span>
        </button>
        <div>
          <span>峰值仓位（USD）</span><strong>{{ formatPnlAmount(data.peakCost) }}</strong>
          <span>按持仓均价计算</span>
        </div>
      </div>
      <PaperCopyPoints v-if="fills.length > 1" :fills="fills" :selected="selected" @locate="locate" />
      <p v-if="data.position.state === 'interrupted'" class="notice warning">模拟已中断，以下仅含中断前的成交。该仓位不计入已平仓净盈亏。</p>
      <div v-if="groups.exits.length" class="exit-summary">
        <strong>止盈情况</strong>
        <span>{{ groups.profits.length }} 笔盈利 <b class="gain">{{ formatPnlAmount(totalNet(groups.profits), true) }}</b></span>
        <span>{{ groups.losses.length }} 笔亏损 <b class="loss">{{ formatPnlAmount(totalNet(groups.losses), true) }}</b></span>
        <span>开仓及加仓手续费 {{ formatPnlAmount(entryFees) }}</span>
        <span :title="formatNumber(data.exitPrice)">退出均价 {{ formatPnlPrice(data.exitPrice) }}</span>
        <span>剩余数量 {{ formatNumber(data.position.quantity) }}</span>
      </div>
      <p v-else class="exit-summary">尚无减仓或平仓成交，剩余数量 {{ formatNumber(data.position.quantity) }}。</p>
      <p class="muted">按减仓或平仓的单笔净额判断盈亏，已扣本次手续费。信号未记录是否触发止盈单或止损单。</p>
      <div class="toolbar">
        <div role="group" aria-label="筛选模拟成交">
          <button v-for="(name, key) in tabs" :key="key" type="button" :aria-pressed="filter === key"
            @click="showPage(0, key)">{{ name }} {{ groups[key].length }}</button>
        </div>
        <div v-if="pages > 1" class="pagination">
          <button type="button" class="text-button" :disabled="page === 0" @click="showPage(0)">首页</button>
          <button type="button" class="text-button" :disabled="page === 0" @click="showPage(page - 1)">上一页</button>
          {{ page + 1 }} / {{ pages }}
          <button type="button" class="text-button" :disabled="page + 1 === pages" @click="showPage(page + 1)">下一页</button>
          <button type="button" class="text-button" :disabled="page + 1 === pages" @click="showPage(pages - 1)">末页</button>
        </div>
      </div>
      <div ref="table" class="table-scroll" role="region" aria-label="单仓全部模拟成交" tabindex="0">
        <table>
          <thead><tr>
            <th>模拟成交 / 信号时间</th><th>操作</th><th class="numeric">成交价 / 来源价</th>
            <th class="numeric">数量 / 金额</th><th class="numeric">剩余数量 / 均价</th>
            <th class="numeric">手续费</th><th class="numeric">本笔净额</th><th class="numeric">累计净额</th>
          </tr></thead>
          <tbody>
            <tr v-for="f in visible" :key="f.id" :class="{ located: selected === f.id }">
              <td>{{ time(f.executedAt) }}<small>{{ time(f.time) }}</small></td>
              <td :class="isExit(f) ? tone(f.net) : ''">{{ label(f) }}</td>
              <td class="numeric">{{ formatNumber(f.price) }}<small>{{ formatNumber(f.sourcePrice) }}</small></td>
              <td class="numeric">{{ formatNumber(f.quantity) }}<small>{{ formatPnlAmount(f.quantity * f.price) }}</small></td>
              <td class="numeric">{{ formatNumber(f.remaining) }}<small :title="formatNumber(f.entryPrice)">{{ f.remaining ? formatPnlPrice(f.entryPrice) : '—' }}</small></td>
              <td class="numeric">{{ formatPnlAmount(f.fee) }}</td>
              <td class="numeric" :class="tone(f.net)">{{ formatPnlAmount(f.net, true) }}</td>
              <td class="numeric pnl-cell" :class="tone(f.cumulativeNet)">{{ formatPnlAmount(f.cumulativeNet, true) }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!visible.length" class="blank-row">当前筛选下没有成交。</p>
      </div>
      <p class="muted footnote">按执行顺序排列，金额单位为 USD。累计净额含开仓和加仓手续费，按未舍入数值计算。</p>
    </template>
  </WorkspaceDialog>
</template>

<style scoped>
.copy-detail { width: min(1130px, calc(100% - 28px)); max-height: 94dvh; font-variant-numeric: tabular-nums; font-size: 13px; overscroll-behavior: contain; }
.copy-detail[open] { display: flex; flex-direction: column; }
.copy-detail > :not(.table-scroll) { flex-shrink: 0; }
.copy-detail :deep(.dialog-heading) { margin-bottom: 4px; }
.muted { line-height: 1.6; font-size: 12px; }
.result, .exit-summary, .toolbar, .pagination { display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center; }
.result { margin-block: 14px; }
.result strong { margin-left: 6px; font-size: 20px; }
.result button { margin-left: auto; }
.milestones { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); background: #f4f8f6; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.milestones > * { text-align: left; display: grid; gap: 4px; border: none; padding: 12px 16px; background: none; color: var(--muted); font-size: 12px; }
.milestones button:hover:not(:disabled) { background: #e5f1eb; }
.milestones button:focus-visible { outline-offset: -3px; }
.milestones strong { color: var(--ink); font-size: 17px; }
.exit-summary { margin: 16px 0 6px; }
.toolbar { justify-content: space-between; margin: 14px 0 10px; }
.toolbar [role="group"] { display: flex; flex-wrap: wrap; gap: 4px; }
.toolbar [aria-pressed] { padding: 7px 10px; background: none; color: var(--muted); font-size: 12px; border: 0; border-radius: 6px; }
.toolbar [aria-pressed="true"], .toolbar [aria-pressed]:hover { color: var(--green); background: #e5f1eb; font-weight: 650; }
.table-scroll { min-height: min-content; max-height: min(40vh, 420px); border: 1px solid var(--line); border-radius: 9px; }
.table-scroll:has(tbody tr:nth-child(3)) { min-height: 168px; }
th, td { padding: 9px 12px; font-size: 12px; }
th { position: sticky; top: 0; }
td small { display: block; margin-top: 3px; font-size: 11px; }
.located { background: #e3f3eb; box-shadow: inset 3px 0 var(--green); }
.footnote { margin-top: 10px; }
@media (max-height: 850px) {
  .copy-detail { padding: 13px 18px; }
  .copy-detail :deep(.dialog-heading) { margin-bottom: 0; }
  .result { margin-block: 6px; }
  .milestones > * { padding-block: 8px; gap: 2px; }
  .exit-summary { margin: 9px 0 3px; }
  .toolbar { margin: 8px 0; }
  .footnote { margin-top: 5px; }
  th, td { padding-block: 7px; }
}
@media (max-width: 700px) {
  .copy-detail { padding: 14px; }
  .copy-detail :deep(.dialog-heading) { position: sticky; top: -14px; z-index: 1; background: #fff; padding-block: 6px; }
  .milestones { grid-template-columns: 1fr 1fr; }
  .milestones > * { padding: 10px 8px; }
  .milestones strong { font-size: 15px; }
}
</style>
