<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { FuturesError, requestEntryWindow, requestFundingReview } from '../futures'
import { entrySummary, exitSummary, pricePosition, roundTotals, type ReviewReport, type ReviewRound } from '../funding-review'
import { formatTradeTime } from '../trades'

const props = defineProps<{ token: string; series?: string; symbol?: string; revision?: string }>()
const report = ref<ReviewReport>()
const error = ref('')
const paused = ref(false)
const busy = ref(false)
const reload = ref(0)
const detail = ref<'entry' | 'exit' | 'position'>()
const rows = computed(() => report.value?.rows ?? [])
const totals = computed(() => roundTotals(rows.value))
const entry = computed(() => entrySummary(rows.value))
const exit = computed(() => exitSummary(rows.value))
const onlyExit = computed(() => exit.value.comparisons.length === 1 ? exit.value.comparisons[0] : undefined)
const covered = computed(() => rows.value.filter(r => r.archive).length)
const symbols = computed(() => new Set(rows.value.map(r => r.symbol)).size)
const actualLead = computed(() => {
  const times = new Set(rows.value.map(r => r.openBeforeMs))
  return times.size === 1 ? rows.value[0]?.openBeforeMs : undefined
})
const side = computed(() => rows.value.every(r => r.side === 'LONG') ? 'LONG'
  : rows.value.every(r => r.side === 'SHORT') ? 'SHORT' : undefined)
const sign = (n: number) => n < 0 ? 'loss' : n > 0 ? 'gain' : ''
const signed = (n: number, digits = 2) => (n > 0 ? '+' : '') + n.toFixed(digits)
const lead = (ms: number) => '提前 ' + ms / 1000 + ' 秒'
function position(row: ReviewRound) {
  const level = pricePosition(row)
  if (level == null) return '—'
  return (level >= .75 ? '高位' : level <= .25 ? '低位' : '中段') + ' · ' + Math.round(level * 100) + '%'
}
function toggle(key: NonNullable<typeof detail.value>) {
  detail.value = detail.value === key ? undefined : key
}

watch(() => [props.token, props.series, props.symbol, props.revision, reload.value] as const, async (_, __, cleanup) => {
  const controller = new AbortController()
  const { signal } = controller
  cleanup(() => controller.abort())
  report.value = undefined
  error.value = ''
  paused.value = false
  busy.value = true
  detail.value = undefined
  try {
    const data = await requestFundingReview(props.token, signal, props.series, props.symbol)
    if (signal.aborted) return
    report.value = data
    // Load on demand, one public price window at a time. Fills and actual
    // results are visible immediately, independent of the archive service.
    for (const row of rows.value.filter(r => !r.archive).slice(0, 20)) {
      if (signal.aborted) return
      try {
        const window = await requestEntryWindow(props.token, signal, row.id)
        if (signal.aborted) return
        row.archive = window
      } catch (cause) {
        if (signal.aborted) return
        paused.value = true
        if (!(cause instanceof FuturesError && [404, 409].includes(cause.status))) break
      }
      await new Promise(resolve => setTimeout(resolve, 180))
    }
  } catch (cause) {
    if (!signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取实盘数据'
  } finally {
    if (!signal.aborted) busy.value = false
  }
}, { immediate: true })
</script>

<template>
  <div class="review">
    <p v-if="error" role="alert" class="loss">{{ error }} <button type="button" class="text-button" @click="reload++">重试</button></p>
    <p v-else-if="!report">正在核对实盘记录…</p>
    <p v-else-if="!rows.length">{{ symbol || (series ? '当前任务' : '本账户') }} 近 30 天暂无已核对、一次平完的实盘记录。</p>
    <template v-else>
      <div class="cards">
        <button type="button" :aria-expanded="detail === 'entry'" @click="toggle('entry')">
          <span>开仓比价 · 历史回放</span>
          <strong v-if="busy">比价中 {{ covered }}/{{ rows.length }}</strong>
          <strong v-else-if="entry.best">{{ lead(entry.best.ms) }}</strong>
          <strong v-else>{{ entry.count < 3 ? '样本不足' : '无明显优势' }}</strong>
          <small v-if="entry.best && !busy">比实际开仓均价好 {{ entry.best.delta.toFixed(3) }}% · {{ entry.count }} 轮</small>
          <small v-else>{{ actualLead ? '实盘' + lead(actualLead) : '结算前 5 秒' }} · 可比 {{ entry.count }} 轮</small>
        </button>
        <button type="button" :aria-expanded="detail === 'exit'" @click="toggle('exit')">
          <span>{{ onlyExit ? '平仓发单 · 仅一种设置' : '平仓发单 · 实盘对比（每组 ≥ 3 轮）' }}</span>
          <strong v-if="exit.best">延后 {{ exit.best.ms }} ms <i>{{ exit.best.channel?.toUpperCase() }}</i></strong>
          <strong v-else-if="onlyExit">延后 {{ onlyExit.ms }} ms <i>{{ onlyExit.channel?.toUpperCase() }}</i></strong>
          <strong v-else>{{ exit.eligible < 2 ? '可比组不足' : '多组持平' }}</strong>
          <small v-if="exit.best">净收益率最高 · {{ exit.best.count }} 轮净 <b :class="sign(exit.best.net)">{{ signed(exit.best.net) }} U</b> · {{ exit.best.paid }} 轮到账</small>
          <small v-else-if="onlyExit">{{ onlyExit.count }} 轮 · {{ onlyExit.paid }} 轮到账 · 暂无其他时点可比</small>
          <small v-else>每组至少 3 轮 · 已达标 {{ exit.eligible }} 组</small>
        </button>
        <button type="button" :aria-expanded="detail === 'position'" @click="toggle('position')">
          <span>开仓位置 · 结算前 5 秒</span>
          <strong v-if="busy">分析中…</strong>
          <strong v-else-if="entry.located">{{ side === 'LONG' ? '买在高位' : side === 'SHORT' ? '卖在低位' : '高买或低卖' }} {{ entry.highBuys + entry.lowSells }}/{{ entry.located }} 轮</strong>
          <strong v-else>暂无可比价格</strong>
          <small>{{ actualLead ? '实盘' + lead(actualLead) + '发单' : '各轮实际成交价' }} · 逐轮查看</small>
        </button>
      </div>
      <div class="balance">
        <b>{{ totals.count }} 轮 · {{ totals.wins }} 盈 {{ totals.losses }} 亏</b>
        <b :class="sign(totals.net)">净 {{ signed(totals.net) }} U</b>
        <span>资金费 {{ signed(totals.funding) }}　价差 {{ signed(totals.gross) }}　手续费 {{ signed(-totals.fee) }} U</span>
        <small v-if="symbols > 1">{{ symbols }} 个合约合计，不能推断单币最佳时间</small>
      </div>
      <p v-if="!busy && covered < rows.length">
        已查 {{ covered }}/{{ rows.length }} 轮开仓行情{{ paused ? '，部分行情暂不可用' : '' }}
        <button type="button" class="text-button" @click="reload++">{{ paused ? '重试' : '继续加载' }}</button>
      </p>
      <div v-if="detail" class="breakdown">
        <template v-if="detail === 'entry'">
          <div v-if="entry.count" class="table-scroll"><table>
            <thead><tr><th>开仓发单</th><th>均价改善</th><th>价格更好的轮次</th></tr></thead>
            <tbody><tr v-for="g in entry.comparisons" :key="g.ms" :class="{ best: g.ms === entry.best?.ms && !busy }">
              <td>{{ lead(g.ms) }}</td><td :class="sign(g.delta)">{{ signed(g.delta, 4) }}%</td><td>{{ g.better }} / {{ entry.count }}</td>
            </tr></tbody>
          </table></div>
          <p>按各轮实际开仓耗时，在目标时刻后 250 ms 内取首笔同向公开成交。只比较六档都有报价的轮次，正值代表买得更低或卖得更高。无法保证同价成交或收到资金费。</p>
        </template>
        <template v-else-if="detail === 'exit'">
          <div class="table-scroll"><table>
            <thead><tr><th>结算后发单</th><th>末笔成交中位数</th><th>合约</th><th>到账 / 总轮</th><th>盈利 / 总轮</th><th>净盈亏</th><th>净收益率</th></tr></thead>
            <tbody><tr v-for="g in exit.comparisons" :key="g.key" :class="{ best: g.key === exit.best?.key }">
              <td>+{{ g.ms }} ms · {{ g.channel?.toUpperCase() || '未知' }}</td>
              <td>+{{ g.median }} ms</td><td>{{ g.symbols.map(s => s.slice(0, -4)).join('、') }}</td>
              <td>{{ g.paid }}/{{ g.count }}</td><td>{{ g.wins }}/{{ g.count }}</td>
              <td :class="sign(g.net)">{{ signed(g.net, 3) }} U</td><td :class="sign(g.netPercent)">{{ signed(g.netPercent, 3) }}%</td>
            </tr></tbody>
          </table></div>
          <p>净收益率按合计净盈亏除以合计开仓名义价值计算。相同发单设置和实际通道至少 3 轮才参与比较。到账只表示查到正向资金费，同合约其他交易可能影响账单。</p>
        </template>
        <template v-else>
          <div class="table-scroll"><table>
            <thead><tr><th>结算时间</th><th>合约</th><th>开仓发单</th><th>实际均价</th><th>前 5 秒低点 ～ 高点</th><th>开仓位置</th><th>平仓成交</th><th>资金费</th><th>净盈亏</th></tr></thead>
            <tbody><tr v-for="r in rows" :key="r.id">
              <td>{{ formatTradeTime(r.scheduledAt).slice(5, 16) }}</td><td>{{ r.symbol }} · {{ r.side === 'LONG' ? '多' : '空' }}</td>
              <td>{{ lead(r.openBeforeMs) }}</td><td>{{ r.entryPrice }}</td>
              <td>{{ r.archive?.low != null ? r.archive.low + ' ～ ' + r.archive.high : '—' }}</td>
              <td>{{ position(r) }}</td><td>+{{ r.exitMs }} ms</td>
              <td>{{ signed(r.funding, 3) }}</td><td :class="sign(r.net)">{{ signed(r.net, 3) }} U</td>
            </tr></tbody>
          </table></div>
          <p>以结算前 5 秒成交区间为准，最低价为 0%，最高价为 100%。买在顶部 25% 或卖在底部 25% 计入上方统计。区间外或价格不变时不判断。</p>
        </template>
        <p>近 30 天最近 100 轮已核对实盘，仅计成交完整、一次平完的 USDT 轮次{{ report.excluded ? '，已排除 ' + report.excluded + ' 轮' : '' }}。</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.review { padding: 0 22px 14px; color: var(--muted); font-size: 13px; }
.cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.cards button { display: grid; text-align: left; position: relative; gap: 6px; padding: 15px 18px; cursor: pointer;
  font: inherit; color: var(--muted); border: 1px solid var(--line); border-radius: 10px; background: #f8faf9; }
.cards button:hover, .cards button[aria-expanded=true] { border-color: #82b6a7; background: #f0f8f5; }
.cards span { display: flex; justify-content: space-between; gap: 6px; align-items: center; }
.cards span::after { content: ''; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); }
.cards button[aria-expanded=true] span::after { transform: rotate(225deg); }
.cards strong { font-size: clamp(18px, 1.55vw, 22px); color: var(--ink); }
.cards i { font-size: 12px; font-style: normal; color: var(--green); }
.balance { display: flex; gap: 6px 16px; align-items: baseline; flex-wrap: wrap; margin-top: 14px; }
.balance b:first-child { color: var(--ink); }
small { font-size: 12px; }
.balance small { margin-left: auto; }
.breakdown { margin-top: 14px; }
.table-scroll { max-height: 310px; border: 1px solid var(--line); border-radius: 8px; }
table { min-width: 100%; }
th, td { white-space: nowrap; text-align: right; padding: 9px 12px; font-size: 12px; }
th { position: sticky; top: 0; }
th:first-child, td:first-child { text-align: left; }
.best { background: #edf7f3; font-weight: 650; }
.review p { font-size: 12px; margin: 8px 0 0; line-height: 1.65; }
@media (max-width: 820px) {
  .review { padding-inline: 14px; }
  .cards { grid-template-columns: 1fr; gap: 7px; }
  .cards button { padding: 10px 12px; gap: 3px; }
  .balance small { margin-left: 0; }
}
</style>
