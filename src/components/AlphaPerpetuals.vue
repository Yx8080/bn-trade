<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { ArrowDown, ArrowRight, ArrowUp, QuestionFilled, Refresh, Search, Sort } from '@element-plus/icons-vue'
import { fetchAlphaPerpetuals, fetchAlphaReview, formatTradeTime, TradeRequestError, type AlphaPerpetuals, type AlphaRow } from '../trades'
import { subscribeAlphaFeed } from '../alpha-feed'
import { dexBoard } from '../alpha-dex'
import AlphaAccumulation from './AlphaAccumulation.vue'
import { amount, color, opportunity, pct, quote, ratio, share, signalLabels, statusText, trendLine, type AlphaReview, type SignalKind } from '../alpha'
import AlphaOpportunities from './AlphaOpportunities.vue'
import AlphaSignalDetails from './AlphaSignalDetails.vue'
import AlphaSignalReview from './AlphaSignalReview.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const pages = { board: '机会监控', dex: '链上吸筹', market: '全部行情', review: '信号复盘' }
const page = ref<keyof typeof pages>(new URLSearchParams(location.search).get('tab') === 'dex' ? 'dex' : 'board')
const dexMinimum = ref(10_000)
const dexRange = ref(2)
const holderThreshold = ref(80)
const offline = ref(false)
let receivedAt = 0
const views = { summary: '综合指标', prices: '价格趋势', positions: '合约数据' }
const headings = {
  marketCap: '流通市值', price: 'Alpha 现价', change24h: '24h 涨跌', change1h: '1h 涨跌', change4h: '4h 涨跌',
  change7d: '7 日涨跌', position: '30 日位置', fromHigh: '距历史高', upDays: '收涨 / 连涨',
  ratio: '4h 量比', buy4h: '链上买入', oiChange: '4h OI', rate: '资金费率', spread: '价差',
  trend: '费率变化', nextAt: '下次结算', contract: '合约最新价',
}
type SortKey = keyof typeof headings
type View = keyof typeof views
const columns: Record<View, SortKey[]> = {
  summary: ['marketCap', 'price', 'change24h', 'change7d', 'ratio', 'oiChange', 'rate'],
  prices: ['change1h', 'change4h', 'change7d', 'upDays', 'position', 'fromHigh', 'buy4h'],
  positions: ['contract', 'spread', 'oiChange', 'rate', 'trend', 'nextAt'],
}
const tips: Record<SortKey, string> = {
  marketCap: '美元，悬停查看完整金额', price: 'Alpha 单币价格（USD）', change24h: 'Alpha 近 24 小时涨跌',
  change1h: '已收盘合约小时线', change4h: '已收盘合约小时线', change7d: '合约近 168 小时涨跌与走势',
  position: '合约现价在前 30 个完整 UTC 交易日的高低区间位置', fromHigh: '合约现价距上市以来最高成交价的变化',
  upDays: '近七个 24 小时段收涨次数 / 截至最近整点连续收涨天数（最多 7 天）',
  ratio: 'Alpha 主交易对近 4 个完整小时成交额 ÷ 此前 7 天的 4 小时成交额中位数',
  buy4h: '币安 Web3 近 4 小时链上买入额占买卖总额的比例', oiChange: '按合约数量计算的 4 小时持仓量变化',
  rate: '本期资金费率预估值与结算周期，负数表示空头付费', spread: '合约按单币换算后，相对 Alpha 现价的价差',
  trend: '本期预估费率与 1 小时前之差，单位为百分点，需同一结算周期', nextAt: '北京时间',
  contract: '每行优先取 USDT 永续作为指标来源，合约价格按实际报价单位显示',
}
const feed = shallowRef<AlphaPerpetuals>()
const streams = { alpha: 'Alpha', futures: '永续', funding: '费率' }
const connected = ref(false)
const reconnecting = ref(false)
const isLive = computed(() => connected.value && feed.value && Object.values(feed.value.sources).every(Boolean))
let previous = new Map<string, AlphaRow>()
function accept(data: AlphaPerpetuals) {
  if (feed.value && data.updatedAt <= feed.value.updatedAt) return
  receivedAt = Date.now()
  offline.value = false
  previous = new Map(feed.value?.rows.map(row => [row.alphaId, row]))
  feed.value = data
}
function motion(row: AlphaRow, symbol?: string) {
  const before = previous.get(row.alphaId)
  if (!before) return
  const value = (r: AlphaRow) => symbol ? r.contracts.find(pair => pair.symbol === symbol)?.price : r.price
  const last = value(before), current = value(row)
  if (last && current && last !== current) return current > last ? 'tick-up' : 'tick-down'
}
const report = shallowRef<AlphaReview>()
const review = computed(() => page.value === 'review')
const focus = ref<number>()
const ended = computed(() => report.value?.rows.filter(e => e.endedAt)
  .sort((a,b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, 3) ?? [])
function openRecord(id: number) {
  focus.value = id
  page.value = 'review'
}
const loading = ref(false)
const error = ref('')
const ruleTitles = { all: '信号规则', breakout: '怎样确认突破？', short: '怎样确认破位？' }
const rules = ref<keyof typeof ruleTitles>()
const exampleId = ref('')
const search = ref('')
const query = computed(() => search.value.trim().toUpperCase())
const view = ref<View>('summary')
const sort = ref<SortKey>('marketCap')
const ascending = ref(false)
const table = ref<HTMLElement>()
const selected = ref('')
const detail = computed(() => feed.value?.rows.find(row => row.alphaId === selected.value))
const initial = ref<SignalKind>('base')
const total = computed(() => feed.value?.rows ?? [])
const dex = computed(() => dexBoard(total.value, dexMinimum.value, dexRange.value, offline.value, holderThreshold.value))
const missingQuotes = computed(() => total.value.some(row => row.contracts.some(pair => pair.price == null)))
const contracts = computed(() => total.value.reduce((n, row) => n + row.contracts.length, 0))
const entries = computed(() => total.value.flatMap(row => {
  const item = opportunity(row.analysis)
  return item ? [{ row, item }] : []
}))
const opportunities = computed(() => new Map(entries.value.map(({ row, item }) => [row.alphaId, item])))
const example = computed(() => total.value.find(row => row.alphaId === exampleId.value))

function explain(kind: 'breakout' | 'short') {
  // Keep the selected example stable while quotes and rankings change.
  const candidates = entries.value.filter(({ item }) => item.kind === kind)
  const match = candidates.find(({ item }) => item.status === 'triggered') ?? candidates[0] ??
    (kind === 'short' ? entries.value.find(({ item }) => item.kind === 'risk') : undefined)
  exampleId.value = match?.row.alphaId ?? ''
  rules.value = kind
}
function showExample() {
  if (!example.value || !rules.value || rules.value === 'all') return
  show(example.value, rules.value)
  rules.value = undefined
}

function value(row: AlphaRow, key: SortKey) {
  if (key === 'marketCap' || key === 'price' || key === 'change24h') return row[key]
  return row.analysis?.[key === 'contract' ? 'price' : key] ?? null
}
function compare(a: AlphaRow, b: AlphaRow) {
  const left = value(a, sort.value), right = value(b, sort.value)
  if (left == null || right == null) return Number(left == null) - Number(right == null)
  return (ascending.value ? left - right : right - left) || a.symbol.localeCompare(b.symbol)
}
const marketRows = computed(() => {
  const term = query.value
  return total.value.filter(row => !term ||
    [row.symbol, row.name, row.chain, ...row.contracts.map(pair => pair.symbol)]
      .some(text => text?.toUpperCase().includes(term))).sort(compare)
    .map(row => ({ row, item: opportunities.value.get(row.alphaId) }))
})
function show(row: AlphaRow, kind?: SignalKind) {
  initial.value = kind ?? opportunities.value.get(row.alphaId)?.kind ?? (row.analysis?.breakoutProof ? 'breakout' : 'base')
  selected.value = row.alphaId
}
function sortBy(key: SortKey) {
  ascending.value = sort.value === key && !ascending.value
  sort.value = key
}
watch(view, mode => {
  sort.value = columns[mode][0]
  ascending.value = false
})
watch([query, sort, ascending], () => { if (table.value) table.value.scrollTop = 0 })

let request: AbortController | undefined
let timer: number
let unsubscribe: (() => void) | undefined
let historyRequest: AbortController | undefined
async function recent() {
  if (document.hidden || page.value !== 'board' || historyRequest) return
  const current = new AbortController()
  historyRequest = current
  try {
    const history = await fetchAlphaReview(current.signal)
    if (!current.signal.aborted) report.value = history
  } catch {
    // A history outage must not interrupt the active price feed.
    if (!current.signal.aborted) report.value = undefined
  } finally {
    if (historyRequest === current) historyRequest = undefined
  }
}
async function refresh() {
  if (document.hidden || request) return
  const current = new AbortController()
  request = current
  loading.value = true
  try {
    if (review.value) report.value = await fetchAlphaReview(current.signal)
    else {
      const data = await fetchAlphaPerpetuals(current.signal)
      if (!current.signal.aborted) accept(data)
    }
    error.value = ''
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof TradeRequestError ? cause.message : '暂时无法读取 Alpha 数据。'
  } finally {
    if (request === current) {
      request = undefined
      loading.value = false
    }
  }
}
function syncPage() {
  historyRequest?.abort()
  historyRequest = undefined
  request?.abort()
  request = undefined
  loading.value = false
  unsubscribe?.()
  unsubscribe = undefined
  connected.value = reconnecting.value = false
  if (document.hidden) return
  if (!review.value) {
    void recent()
    unsubscribe = subscribeAlphaFeed(data => {
      connected.value = !!data
      reconnecting.value = !data
      if (data) {
        accept(data)
        error.value = ''
      }
    })
  }
  void refresh()
}
watch(review, () => {
  error.value = ''
  if (!review.value) focus.value = undefined
  syncPage()
})
onMounted(() => {
  syncPage()
  timer = window.setInterval(() => {
    offline.value = Date.now() - receivedAt > 90_000
    if (review.value || !connected.value) void refresh()
    void recent()
  }, 15_000)
  document.addEventListener('visibilitychange', syncPage)
})
onUnmounted(() => {
  historyRequest?.abort()
  request?.abort()
  unsubscribe?.()
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', syncPage)
})
</script>

<template>
  <header class="page-heading alpha-heading">
    <div>
      <h1>Alpha 永续</h1>
      <p v-if="review">币安 Alpha · 模拟观察，不执行交易</p>
      <p v-else-if="page === 'dex'">跟踪链上前十持仓变化与 DEX 分批净买入 · 仅观察</p>
      <p v-else-if="feed" class="live-status">
        <strong :class="{ online: isLive }">
          {{ isLive ? 'WS 实时' : connected ? '部分推送' : reconnecting ? '重连中' : '连接中' }}
        </strong>
        <span v-for="(name, key) in streams" :key="key" :class="{ online: connected && feed.sources[key] }">
          {{ name }}{{ connected && feed.sources[key] ? '' : '快照' }}
        </span>
        <time :title="'北京时间 · 完整快照 ' + formatTradeTime(feed.fetchedAt)">更新 {{ formatTradeTime(feed.updatedAt).slice(11) }}</time>
      </p>
    </div>
    <div class="actions">
      <button class="text-button rules" type="button" @click="rules = 'all'"><QuestionFilled />信号规则</button>
      <button class="btn primary" type="button" :disabled="loading" @click="refresh"><Refresh aria-hidden="true" />刷新</button>
    </div>
  </header>
  <nav class="pages" aria-label="Alpha 永续视图">
    <button v-for="(label, key) in pages" :key="key" type="button" :aria-pressed="page === key" @click="page = key">
      {{ label }}<span v-if="feed && key === 'market'">{{ total.length }}</span>
      <span v-if="feed && key === 'dex'" :class="{ 'dex-count': dex.focus.length }" title="前十持仓集中且价格横盘的币种">{{ dex.watch.length }}</span>
    </button>
    <span v-if="feed && page === 'dex'" class="coverage">持仓数据 {{ dex.measured }} / {{ total.length }}</span>
    <span v-else-if="feed && !review" class="coverage">
      {{ feed.ready < feed.supported ? '小时线 ' + feed.ready + ' / ' + feed.supported : '已扫描 ' + feed.ready + ' 个币种' }} · {{ contracts }} 个合约
    </span>
  </nav>
  <p v-if="error" class="notice warning" role="alert">{{ error }} 已有数据保留至下次刷新成功。</p>
  <p v-if="!review && reconnecting" class="notice warning" role="status">实时连接中断，正在重连。期间每 15 秒请求一次快照。</p>
  <p v-if="!review && feed?.stale" class="notice warning" role="status">Alpha 行情快照已超过 90 秒未更新，缺少最新行情的币种已暂停判断合约信号。</p>
  <template v-if="review">
    <AlphaSignalReview v-if="report" :report="report" :focus="focus" />
    <div v-else-if="!error" class="empty-state" role="status">正在读取复盘记录…</div>
  </template>
  <template v-else-if="page === 'dex'">
    <AlphaAccumulation v-if="feed" v-model:minimum="dexMinimum" v-model:range="dexRange" v-model:threshold="holderThreshold"
      :board="dex" :retry-at="feed.dexRetryAt" :offline="offline" />
    <div v-else-if="!error" class="empty-state" role="status">正在读取链上持仓与成交…</div>
  </template>
  <template v-else-if="page === 'board'">
    <button v-if="dex.focus.length" type="button" class="dex-link" @click="page = 'dex'">
      <strong>集中横盘中有 {{ dex.focus.length }} 个币种出现持仓占比上升或大额分批净买入</strong>
      <span>{{ dex.focus.slice(0, 3).map(e => e.row.symbol).join('、') }}</span>
      <span>查看前十持仓和分批买入 <ArrowRight aria-hidden="true" /></span>
    </button>
    <AlphaOpportunities v-if="feed" :entries="entries" :ready="feed.ready" :supported="feed.supported"
      @open="show" @market="page = 'market'" @rules="explain" />
    <div v-else-if="!error" class="empty-state" role="status">正在核对行情与信号条件…</div>
    <section v-if="ended.length" class="panel recent-rounds" aria-label="最近结束的信号">
      <header><h2>最近结束</h2><button type="button" class="text-button" @click="page = 'review'">全部复盘</button></header>
      <button v-for="event in ended" :key="event.id" type="button" class="recent-event" @click="openRecord(event.id)">
        <strong>{{ event.token }}</strong>
        <span>{{ signalLabels[event.kind] }} · {{ formatTradeTime(event.endedAt!).slice(5,16) }}</span>
        <span class="why">{{ event.endReason }}</span>
        <span>最大涨幅 <b class="gain">{{ pct(event.range?.rise) }}</b></span>
        <span>最大跌幅 <b class="loss">{{ pct(event.range?.fall) }}</b></span>
        <ArrowRight aria-hidden="true" />
      </button>
    </section>
  </template>
  <template v-else>
    <section class="panel ledger-card alpha-panel" aria-label="Alpha 永续行情">
      <div class="ledger-heading">
        <nav class="trade-tabs" aria-label="指标视图">
          <button v-for="(label, key) in views" :key="key" type="button" :aria-pressed="view === key"
            @click="view = key">{{ label }}</button>
        </nav>
        <span v-if="feed" class="scan" role="status">{{ query ? '匹配 ' + marketRows.length + ' 个币种' : feed.scanning ? '更新指标中' : '' }}</span>
        <label class="field search">
          <Search aria-hidden="true" />
          <input v-model="search" type="search" aria-label="搜索币种、名称、网络或合约" placeholder="搜索币种、名称、网络或合约"
            autocomplete="off" spellcheck="false" />
        </label>
      </div>
      <p v-if="feed?.coinUnavailable || missingQuotes" class="notice warning" role="status">
        <span v-if="feed?.coinUnavailable">币本位合约列表暂不可用，仅显示 U 本位合约。</span>
        <span v-if="missingQuotes">部分合约最新价暂不可用，已标为「—」。</span>
      </p>
      <div v-if="marketRows.length" ref="table" class="table-scroll" role="region" aria-label="Alpha 币种与永续合约" tabindex="0">
        <table>
          <thead><tr>
            <th scope="col">币种</th>
            <th v-for="key in columns[view]" :key="key" scope="col" class="numeric" :title="tips[key]"
              :aria-sort="sort === key ? (ascending ? 'ascending' : 'descending') : undefined">
              <button type="button" @click="sortBy(key)">
                {{ headings[key] }} <component :is="sort === key ? (ascending ? ArrowUp : ArrowDown) : Sort" aria-hidden="true" />
              </button>
            </th>
            <th scope="col" class="numeric">信号</th>
          </tr></thead>
          <tbody>
            <tr v-for="{ row, item } in marketRows" :key="row.alphaId" class="asset-row" @click="show(row)">
              <td>
                <button type="button" class="asset" :aria-label="'查看 ' + row.symbol + ' 信号详情'" @click.stop="show(row)">
                  <img v-if="row.icon" :src="row.icon" alt="" loading="lazy" referrerpolicy="no-referrer"
                    @error="($event.target as HTMLImageElement).hidden = true" />
                  <span><strong>{{ row.symbol }}</strong>
                    <small :title="row.name + ' · ' + row.chain">{{ row.chain }}</small>
                  </span>
                </button>
              </td>
              <td v-for="key in columns[view]" :key="key" class="numeric" :class="key">
                <template v-if="key === 'marketCap'">
                  <strong :title="row.marketCap == null ? undefined : row.marketCap.toLocaleString('zh-CN') + ' USD'">{{ amount(row.marketCap) }}</strong>
                  <small>FDV {{ amount(row.fdv) }}</small>
                </template>
                <template v-else-if="key === 'price'">
                  <span :key="row.price ?? 'empty'" :class="motion(row)" :title="row.liveAt ? 'Alpha 推送 ' + formatTradeTime(row.liveAt) : 'Alpha 行情快照'">{{ quote(row.price) }}</span>
                  <small v-if="row.analysis?.price" :title="row.analysis.symbol + ' · 折算为单币价格'">
                    永续 <span :key="row.analysis.price" :class="motion(row, row.analysis.symbol)">{{ quote(row.analysis.price / row.multiplier) }}</span>
                  </small>
                </template>
                <template v-else-if="key === 'contract'">
                  <div v-for="pair in row.contracts" :key="pair.symbol">
                    <span :key="pair.price ?? 'empty'" :class="motion(row, pair.symbol)"
                      :title="pair.liveAt ? '成交推送 ' + formatTradeTime(pair.liveAt) : '行情快照'">{{ quote(pair.price) }}</span>
                    <small>{{ pair.symbol }}</small>
                  </div>
                </template>
                <template v-else-if="key === 'change7d'">
                  <span :class="color(row.analysis?.change7d)">{{ pct(row.analysis?.change7d) }}</span>
                  <svg v-if="row.analysis?.series.length" class="spark" :class="color(row.analysis.change7d)" aria-hidden="true"
                    viewBox="0 0 100 30" preserveAspectRatio="none">
                    <polyline :points="trendLine(row.analysis.series)" fill="none" stroke="currentColor" stroke-width="1.25" vector-effect="non-scaling-stroke" />
                  </svg>
                </template>
                <template v-else-if="key === 'rate'">
                  <span :class="{ extreme: (row.analysis?.rate ?? 0) <= -1 }">{{ pct(row.analysis?.rate, 4) }}</span>
                  <small v-if="row.analysis?.interval">每 {{ row.analysis.interval }} 小时</small>
                </template>
                <template v-else-if="key === 'ratio'">{{ ratio(row.analysis?.ratio) }}</template>
                <template v-else-if="key === 'buy4h'">{{ share(row.analysis?.buy4h) }}</template>
                <template v-else-if="key === 'position'">
                  {{ share(row.analysis?.position) }}
                  <span v-if="row.analysis?.position != null" class="range"><i :style="{ width: row.analysis.position + '%' }"></i></span>
                </template>
                <template v-else-if="key === 'upDays'">{{ row.analysis?.upDays == null ? '—' : row.analysis.upDays + ' / ' + row.analysis.streak + ' 天' }}</template>
                <template v-else-if="key === 'nextAt'">{{ row.analysis?.nextAt ? formatTradeTime(row.analysis.nextAt).slice(5, 16) : '—' }}</template>
                <template v-else-if="key === 'trend'">{{ row.analysis?.trend == null ? '—' : row.analysis.trend.toFixed(4) + ' pp' }}</template>
                <template v-else>
                  <span :class="color(value(row, key))">{{ pct(value(row, key)) }}</span>
                  <small v-if="key === 'oiChange' && view === 'positions'">持仓 {{ amount(row.analysis?.oi) }}</small>
                </template>
              </td>
              <td class="numeric signal-cell">
                <button type="button" class="detail-link" :aria-label="row.symbol + ' 条件详情'" @click.stop="show(row)">
                  <span v-if="item" class="badge" :class="item.status === 'extended' ? 'risk' : item.status === 'pending' ? 'pending' : item.kind">
                    {{ signalLabels[item.status === 'extended' ? 'extended' : item.kind] }}
                  </span>
                  <span v-else>{{ !row.analysis ? '仅行情' : row.analysis.barAt ? '详情' : '待更新' }}</span>
                  <ArrowRight aria-hidden="true" />
                </button>
                <small v-if="item">{{ statusText[item.status] }}</small>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else-if="feed" class="empty-state">
        <strong>{{ query ? '没有匹配的币种或合约' : '暂无符合条件的币种' }}</strong>
        <button v-if="query" class="text-button" type="button" @click="search = ''">清除搜索</button>
      </div>
      <div v-else-if="!error" class="empty-state" role="status">正在读取币安 Alpha 和永续合约行情…</div>
      <p class="caption">市值与 Alpha 现价以美元计。趋势、OI 和资金费率优先取 USDT 永续。选择币种查看合约报价和信号依据。</p>
    </section>
  </template>
  <AlphaSignalDetails v-if="detail" :row="detail" :initial="initial" @close="selected = ''" />
  <WorkspaceDialog v-if="rules" :title="ruleTitles[rules]" class="signal-rules" @close="rules = undefined">
    <p v-if="rules === 'all'">全部条件同时满足才记录。只差一项且通过初筛时列为待确认，盘中变化保留观察至小时线更新。高位预警单独提示风险。</p>
    <dl>
      <template v-if="rules === 'all'">
        <dt>链上吸筹 · 独立观察</dt>
        <dd>页签数字为集中横盘的币种数。前十地址持仓占比 ≥ {{ holderThreshold }}%，链上近 1 小时涨跌在 ±{{ dexRange }}% 内，4 小时涨幅 ≤ 5%，24 小时涨幅 ≤ 8%。其中占比持续上升或 DEX 分批净买入达到 {{ dexMinimum / 10000 }} 万美元且价格符合条件时，在机会监控中单独提示。两项独立统计，无法确认交易来自前十地址。不参与合约信号或复盘。</dd>
        <dt>低位埋伏</dt><dd>流通市值低于 5000 万美元，30 日价格位置不高于 30%，Alpha 24h 涨幅低于 8%，4h 量比至少 2 倍，4h 持仓量增长超过 15%，链上买入占比超过 55%。</dd>
      </template>
      <template v-if="rules !== 'short'">
        <dt>{{ rules === 'all' ? '突破做多' : '第一步 · 等小时线收盘' }}</dt>
        <dd>永续合约 1 小时收盘价必须高于此前 24 根小时线的最高价。盘中越过前高不算突破。</dd>
        <dt v-if="rules === 'breakout'">第二步 · 看回踩能否守住</dt>
        <dd>随后 3 根小时线内，至少一根最低价 ≤ 前高 × 1.01。盘中可以跌破，但每根收盘价和当前合约价都要 ≥ 前高。</dd>
        <dt v-if="rules === 'breakout'">第三步 · 核对成交额和持仓量</dt>
        <dd>Alpha 近 4 个完整小时的成交额至少为此前 7 天各 4 小时成交额中位数的 3 倍，同时合约 4h 持仓量增长 > 0%。</dd>
        <dt>过滤追高风险</dt>
        <dd>合约价最多高出前高与回踩低点中较低者 3%，合约最近 4 个完整小时涨幅低于 10%，Alpha 24h 涨幅低于 15%。待确认期间超限，等下一根小时线重新判断。其余条件齐备时超限，本轮只观察，回落不补发。已触发后超限保留原统计。阈值为试用值，不能限制实际亏损。</dd>
      </template>
      <template v-if="rules !== 'breakout'">
        <dt>{{ rules === 'all' ? '高位预警' : '第一步 · 先有高位预警' }}</dt>
        <dd>近 7 日涨幅超过 80%，至少 5 日上涨，4h 持仓量增长超过 15%，预估资金费率不高于 −1%。仅凭 −2% 费率不会触发做空。</dd>
        <dt>{{ rules === 'all' ? '破位做空' : '第二步 · 等破位后反抽' }}</dt>
        <dd>预警后 48 小时内，小时收盘跌破前 4 小时低点。随后 3 根小时线内，最高价至少一次达到该低点的 99%，每根收盘价和现价都低于该低点。</dd>
        <dt v-if="rules === 'short'">第三步 · 核对买盘和费率</dt>
        <dd>Alpha 4h 量比至少 2 倍，1h 链上买入占比低于 4h，费率从预警后低点回升且高于 −2%。合约价需低于预警高点，突破该高点即失效。</dd>
      </template>
    </dl>
    <p v-if="rules !== 'short'">突破后锁定首次突破的前高。盘中跌破或量仓走弱标记为转弱，站回并恢复后沿用原记录。小时收盘跌破支撑才确认破位。低位埋伏以触发前 24 小时低点为支撑，条件持续一小时未恢复也会失效。</p>
    <p v-if="rules !== 'breakout'">破位后锁定压力位，小时收盘收回压力位或突破预警高点即失效。</p>
    <p>首次触发后最多跟踪 72 小时，失效后仍记录最高、最低价。复盘按首次触发计一次，历史突破按合约、突破时间和前高合并。缺少关键价位的旧低位记录按相邻失效与再触发间隔不足一小时合并。</p>
    <template v-if="rules === 'all'">
      <p>7 日按最近 168 个已收盘小时分为 7 段。30 日位置取前 30 个完整 UTC 日。量比以 Alpha 主交易对前 7 天的 4 小时成交额中位数为基准。链上买入占比来自币安 Web3，缺数据时不判为达标。</p>
      <p>后台每秒汇总价格和费率，重新判断信号。无新成交时保留最近价格，断线时使用快照。持仓量和链上数据约 5 分钟更新，K 线按整点更新。阈值为初稿，未验证盈利能力。</p>
    </template>
    <template v-else>
      <p>所有条件同时满足才触发。仅用于模拟观察，不自动下单。</p>
      <button v-if="example" type="button" class="text-button example" @click="showExample">
        对照 {{ example.symbol }} 的当前数据 <ArrowRight aria-hidden="true" />
      </button>
    </template>
  </WorkspaceDialog>
</template>

<style scoped>
.alpha-heading { margin-bottom: 18px; }
.alpha-heading p { font-size: 13px; }
.live-status { display: flex; align-items: center; gap: 5px 11px; flex-wrap: wrap; }
.live-status strong, .live-status span { color: #946000; font-size: 12px; }
.live-status strong { padding: 2px 6px; border-radius: 5px; background: #fcf2dd; }
.live-status strong.online { color: var(--green); background: #e1f3e9; }
.live-status span.online { color: var(--muted); }
.live-status span::before { content: ''; display: inline-block; background: #d08b1f; width: 6px; height: 6px; margin: 0 4px 2px 0; border-radius: 50%; }
.live-status span.online::before { background: #199266; }
.live-status time { font-size: 12px; }
@media (prefers-reduced-motion: no-preference) {
  .tick-up, .tick-down { animation: price-change .85s ease-out; }
  .tick-up { --move: #078253; }
  .tick-down { --move: #c74340; }
  @keyframes price-change { 0%, 40% { color: var(--move); } }
}
time { font-variant-numeric: tabular-nums; padding-left: 4px; }
.actions, .asset, .detail-link, th button, .scan { display: inline-flex; align-items: center; }
.actions { gap: 9px; }
.rules { margin-right: 6px; }
.pages { display: flex; align-items: center; gap: 26px; border-bottom: 1px solid var(--line); margin-bottom: 16px; }
.pages button { background: none; padding: 8px 0 13px; font-weight: 600; color: var(--muted); border: 0; border-bottom: 3px solid transparent; }
.pages button[aria-pressed=true] { color: var(--green); border-bottom-color: var(--green); }
.pages button span { margin-left: 6px; font-size: 12px; font-variant-numeric: tabular-nums; }
.dex-count { background: #dcf2e6; color: var(--green); padding: 1px 6px; border-radius: 5px; }
.dex-link { width: 100%; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 16px; padding: 12px 16px; border: 1px solid #c7e3d4; background: #edf8f2; color: var(--green); margin-bottom: 14px; border-radius: 10px; font-size: 13px; }
.dex-link span:last-child { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
.dex-link svg { width: 13px; }
.coverage { margin-left: auto; font-size: 12px; color: var(--muted); }
.recent-rounds { margin-top: 20px; }
.recent-rounds header, .recent-event { display: flex; align-items: center; padding: 14px 20px; gap: 12px; }
.recent-rounds header { justify-content: space-between; }
.recent-rounds h2 { font-size: 16px; }
.recent-event { width: 100%; text-align: left; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; border: 0; border-top: 1px solid var(--line); background: transparent; flex-wrap: wrap; }
.recent-event strong { min-width: 84px; color: var(--ink, #1e3530); font-size: 13px; }
.recent-event .why { flex: 1 1 180px; }
.recent-event svg { width: 14px; }
.recent-event:hover { background: #f4f8f5; }
.pending { --tone: #526981; }
.base { --tone: #2267a4; }
.breakout { --tone: #117552; }
.risk { --tone: #a3610a; }
.short { --tone: #ac493d; }
.ledger-heading { padding: 14px 18px; flex-wrap: wrap; gap: 10px 14px; }
.trade-tabs { margin: 0; }
.trade-tabs button { font-size: 13px; padding: 6px 13px; }
.scan { gap: 6px; color: var(--muted); font-size: 12px; margin-left: auto; }
.search { position: relative; width: min(270px, 35%); }
.search svg { position: absolute; top: 10px; left: 10px; width: 16px; height: 16px; color: var(--muted); }
.search input { height: 36px; padding-left: 32px; }
.table-scroll { max-height: max(340px, calc(100dvh - 367px)); }
.table-scroll:focus-visible { outline-offset: -2px; }
table { border-collapse: separate; border-spacing: 0; }
th { position: sticky; top: 0; z-index: 1; }
.asset, .detail-link, th button { padding: 0; background: none; border: 0; }
th button { gap: 4px; }
th button svg, .detail-link svg { width: 12px; height: 12px; }
th[aria-sort], th button:hover, .asset:hover, .asset-row:hover .detail-link { color: var(--green); }
th, td { padding: 11px 9px; }
td { line-height: 1.5; }
td strong { font-size: 14px; }
td small { display: block; margin-top: 1px; font-size: 11px; }
.asset-row { cursor: pointer; }
.asset { gap: 9px; text-align: left; }
.asset img { width: 28px; height: 28px; border-radius: 50%; }
.detail-link { gap: 4px; color: var(--muted); font-size: 12px; }
.detail-link svg { color: #809289; }
.badge { color: var(--tone); background: color-mix(in srgb, var(--tone) 9%, white); font-weight: 640; border-radius: 5px; padding: 3px 6px; }
.spark, .range { display: block; margin: 3px 0 0 auto; width: 76px; height: 19px; }
.range { background: #e5ece8; height: 4px; border-radius: 4px; overflow: hidden; }
.range i { display: block; background: #538a74; height: 100%; }
.extreme { color: #ac493d; font-weight: 700; }
.caption { padding: 10px 18px; color: var(--muted); font-size: 12px; line-height: 1.6; border-top: 1px solid var(--line); }
.signal-rules { width: min(615px, calc(100% - 24px)); font-size: 13px; line-height: 1.75; }
.signal-rules p { margin-top: 10px; color: var(--muted); }
.signal-rules dt { margin-top: 14px; font-weight: 680; color: var(--green); }
.signal-rules .example { margin-top: 12px; display: inline-flex; align-items: center; gap: 6px; }
.example svg { width: 14px; }
@media (max-width: 1350px) {
  th, td { padding-inline: 6px; }
  :is(th,td):first-child { padding-left: 15px; }
  :is(th,td):last-child { padding-right: 15px; }
}
@media (max-width: 1150px) {
  .asset img { display: none; }
  .scan { display: none; }
  .search { margin-left: auto; }
}
@media (max-width: 1000px) {
  .asset-row td:first-child, th:first-child { position: sticky; left: 0; z-index: 1; box-shadow: 2px 0 2px #162d2607; }
  .asset-row td:first-child { background: white; }
  th:first-child { z-index: 2; }
}
@media (max-width: 740px) {
  .alpha-heading { flex-direction: column; align-items: stretch; gap: 10px; }
  .actions { justify-content: flex-end; }
  .actions .rules { margin-right: auto; }
  .actions .btn { min-height: 34px; padding-inline: 9px; font-size: 12px; }
  .pages { gap: 14px; overflow-x: auto; white-space: nowrap; }
  .pages button { font-size: 13px; }
  .coverage { display: none; }
  .ledger-heading { padding: 12px; }
  .trade-tabs { width: 100%; }
  .trade-tabs button { flex: 1; padding-inline: 1px; }
  .search { width: 100%; }
  .scan { display: inline-flex; order: 3; margin: 0; }
  .table-scroll { max-height: max(330px, calc(100dvh - 470px)); }
  .asset-row td:first-child, th:first-child { padding-left: 10px; }
  td { font-size: 12px; }
  td strong { font-size: 13px; }
  .caption { padding-inline: 12px; }
}
@media (max-width: 420px) {
  .pages { gap: 8px; justify-content: space-between; }
  .pages button span { margin-left: 3px; }
  .pages button { font-size: 12px; }
}
</style>
