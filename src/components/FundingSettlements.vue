<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { getFundingSettlements, type FundingLatencyReport, type FundingSettlementReport } from '../futures'
import { formatFundingRate, formatTradeTime, type FundingSnapshot } from '../trades'
import FundingTimingGuide from './FundingTimingGuide.vue'
import FundingTradeReview from './FundingTradeReview.vue'

const props = defineProps<{ account?: FundingLatencyReport; snapshot?: FundingSnapshot; stale?: boolean; focusSymbol?: string
  token: string; series?: string; revision?: string }>()
const input = ref('')
const selected = ref('')
const all = ref(false)
const task = computed(() => !selected.value && !all.value ? props.series : undefined)
const publicOpen = ref(!props.token)
const report = shallowRef<FundingSettlementReport>()
const error = ref('')
const key = (symbol: string, at: number) => symbol + '/' + at
const time = (at: number) => formatTradeTime(at).slice(11) + '.' + String(at % 1000).padStart(3, '0')

watch([selected, publicOpen], ([symbol, open], _, onCleanup) => {
  if (!open) return
  const controller = new AbortController()
  const { signal } = controller
  let timer: number
  report.value = undefined
  error.value = ''
  async function refresh() {
    let refreshMs = 5000
    try {
      const result = await getFundingSettlements(symbol, signal)
      if (signal.aborted) return
      report.value = result
      error.value = ''
      const elapsed = result.now - result.period
      refreshMs = elapsed < 10_000 ? 500 : Math.min(5000, 3_600_000 - elapsed + 100)
    } catch (cause) {
      if (!signal.aborted) error.value = cause instanceof Error ? cause.message : '无法读取标的结算记录。'
    }
    if (!signal.aborted) timer = window.setTimeout(refresh, refreshMs)
  }
  void refresh()
  onCleanup(() => { controller.abort(); window.clearTimeout(timer) })
}, { immediate: true })

const next = computed(() => props.snapshot?.rows.find(row => row.symbol === selected.value
  && (!row.platform || row.platform === 'binance'))?.nextFundingTime)
const rows = computed(() => {
  const accountRows = props.stale || props.account?.storageError ? [] : props.account?.rows ?? []
  const matches = new Map(accountRows.filter(r => r.scheduledAt != null).map(r => [key(r.symbol, r.scheduledAt!), r]))
  return (report.value?.rows ?? []).map(row => ({
    ...row, account: matches.get(key(row.symbol, row.scheduledAt)),
  })).sort((a, b) => b.scheduledAt - a.scheduledAt || Number(!!b.account) - Number(!!a.account))
})
const measured = computed(() => rows.value.flatMap(row => row.firstSeenMs == null ? [] : [row.firstSeenMs]))
const responseCount = computed(() => new Set(rows.value.flatMap(row =>
  row.pollReceivedAt == null ? [] : [row.pollReceivedAt])).size)
const publicMedian = computed(() => {
  const list = [...measured.value].sort((a, b) => a - b)
  return list.length ? (list[Math.floor((list.length - 1) / 2)]! + list[Math.floor(list.length / 2)]!) / 2 : null
})
function select(symbol: string, showAll = false) {
  all.value = showAll
  const term = symbol.trim().toUpperCase()
  const pair = term + 'USDT'
  const known = (s: string) => props.account?.timing.symbols[s] || props.snapshot?.rows.some(row =>
    (!row.platform || row.platform === 'binance') && row.symbol === s)
  input.value = selected.value = term && !known(term) && (known(pair) || !term.endsWith('USDT')) ? pair : term
}
</script>

<template>
  <section class="panel ledger-card market-funding" aria-label="标的结算观察">
    <div class="ledger-heading heading">
      <div>
        <h2>{{ token ? '开平仓时机' : '资金费结算监控' }}</h2>
        <p v-if="token">{{ selected || (task ? '当前任务 · 历史全部合约' : '全部实盘') }} · 近 30 天</p>
      </div>
      <form @submit.prevent="select(input)">
        <button v-if="series && !task" type="button" @click="select('')">当前任务</button>
        <button v-if="selected || task" type="button" @click="select('', true)">{{ token ? '全部实盘' : '返回本期' }}</button>
        <button v-if="focusSymbol && focusSymbol !== selected" type="button" @click="select(focusSymbol)">{{ focusSymbol }}</button>
        <input v-model="input" aria-label="查询合约结算历史" maxlength="48" placeholder="币种或 USDT 合约" />
        <button type="submit">查询</button>
      </form>
    </div>
    <FundingTradeReview v-if="token" :token="token" :series="task" :symbol="selected" :revision="revision" />
    <details v-if="account?.timing && !stale && !account.storageError" class="more">
      <summary>到账与通道延迟</summary>
      <p v-if="account.measurementStart" class="since">本轮检测始于 {{ formatTradeTime(account.measurementStart) }}（北京时间）</p>
      <FundingTimingGuide :timing="account.timing" :symbol="selected" :next="next" @select="select" />
    </details>
    <details class="more" :open="!token" @toggle="publicOpen = ($event.currentTarget as HTMLDetailsElement).open">
    <summary>公开费率与查询记录</summary>
    <div class="summary">
      <h3>首次查到本期费率 · REST 主动查询</h3>
      <p v-if="selected">{{ selected }} · 近 30 天最新 100 条<template v-if="next"> · 下次计划 {{ formatTradeTime(next) }}</template></p>
      <p v-else-if="report">{{ formatTradeTime(report.period) }} · 全市场本期 · 有账户结算记录的合约优先</p>
      <p>从整点开始查询币安资金费率历史，计时到本地服务首次读到该合约的本期费率，包含轮询间隔和请求往返。</p>
      <p>同一响应里首次查到的合约共用一个时间，不能据此判断账户派发时间。</p>
      <p v-if="measured.length">
        {{ selected || '本期全市场' }} · 整点至首次查到的中位数 <b>+{{ publicMedian }} ms</b> ·
        {{ measured.length }} 条实测<template v-if="!selected">，分 {{ responseCount }} 批返回</template> ·
        250 ms 内 {{ measured.filter(ms => ms <= 250).length }} 条 ·
        1 秒内 {{ measured.filter(ms => ms <= 1000).length }} 条
      </p>
      <p v-else-if="rows.length">暂无主动查询计时。历史补查、查询中断或未校时的记录只显示费率。</p>
    </div>
    <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
    <p v-if="report?.storageError" class="notice error" role="alert">查询记录写入失败，部分计时结果可能缺失。</p>
    <p v-if="report?.historyError" class="notice warning">公开费率查询不完整，部分合约可能缺失。</p>
    <div v-if="rows.length" class="table-scroll" tabindex="0" aria-label="费率查询时间及账户流水对照">
      <table>
        <thead>
          <tr>
            <th>合约</th><th>计划结算</th><th class="numeric">本期费率</th>
            <th title="前一次未查到本期费率的响应时间">上次未查到</th>
            <th title="首次查到本期费率的这次请求">发起查询</th><th>首次查到</th>
            <th class="numeric">整点至首次查到</th><th>账户流水时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="key(row.symbol, row.scheduledAt)">
            <td><button class="symbol" type="button" @click="select(row.symbol)">{{ row.symbol }}</button></td>
            <td>{{ formatTradeTime(row.scheduledAt).slice(5) }}</td>
            <td class="numeric" :title="row.fundingAt ? '币安资金费时间 ' + time(row.fundingAt) : ''">
              {{ row.fundingRate != null ? formatFundingRate(Number(row.fundingRate)) : '—' }}
            </td>
            <td>{{ row.previousMissAt != null ? time(row.previousMissAt) : '—' }}</td>
            <td>{{ row.pollSentAt != null ? time(row.pollSentAt) : '—' }}</td>
            <td>{{ row.pollReceivedAt != null ? time(row.pollReceivedAt) : '—' }}
              <small v-if="row.pollReceivedAt != null && row.pollSentAt != null">本次请求 {{ row.pollReceivedAt - row.pollSentAt }} ms</small>
            </td>
            <td class="numeric">
              <strong v-if="row.firstSeenMs != null">+{{ row.firstSeenMs }} ms</strong>
              <span v-else>未实测</span>
            </td>
            <td>{{ row.account?.incomeAt != null ? time(row.account.incomeAt) : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="!error" class="empty-state"><strong>
      {{ !report ? '正在读取公开数据…' : selected ? '近期未采集到该合约，请核对完整合约名' : '暂未查到本期公开费率' }}
    </strong></div>
    <footer>点击合约查看历史 · 北京时间 · 账户流水时间取自币安资金费账单，仅匹配最近 100 条账户记录。“—”表示暂无数据，不能据此判断是否收付。</footer>
    </details>
  </section>
</template>

<style scoped>
.market-funding { margin-bottom: 18px; font-variant-numeric: tabular-nums; }
.more { border-top: 1px solid var(--line); }
.more summary { padding: 13px 22px; color: var(--green); font-weight: 600; font-size: 13px; cursor: pointer; }
.since { padding: 0 22px; font-size: 12px; color: var(--muted); }
.heading, form { display: flex; flex-wrap: wrap; align-items: center; }
.heading p, .summary, footer { font-size: 12px; line-height: 1.7; color: var(--muted); }
.heading p { margin-top: 4px; }
form { gap: 7px; }
input, button { border: 1px solid var(--line); border-radius: 6px; font: inherit; font-size: 13px; padding: 8px 11px; }
input { width: 165px; }
button { color: var(--green); font-weight: 600; background: #f5f8f5; cursor: pointer; }
button:hover { background: #e9f3e7; }
.symbol { border: none; padding: 0; background: transparent; }
.symbol:hover { text-decoration: underline; }
.summary, footer { padding: 11px 22px; border-top: 1px solid var(--line); }
.summary { background: #f7faf8; color: var(--ink); }
.summary h3 { font-size: 14px; margin: 0 0 4px; }
.table-scroll { max-height: 345px; }
th { position: sticky; top: 0; }
td, th { padding-inline: 10px; }
td small { display: block; }
@media (max-width: 820px) {
  .summary, footer { padding-inline: 14px; }
}
</style>

