<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { Bottom, Download, Top, VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { downloadPaperCandles, readPaperFutures, writePaperFutures,
  type PaperAction, type PaperPosition, type PaperRunSummary, type PaperSettings, type PaperSnapshot, type PaperTrade } from '../paper-futures'
import { formatTradeTime } from '../trades'
import ScrollingTable from './ScrollingTable.vue'

const snapshot = shallowRef<PaperSnapshot>()
const config = ref<PaperSettings>()
const selectedRun = ref<number | null>(null)
const rounds = shallowRef<PaperRunSummary[]>([])
const nextRunsBefore = ref<number | null>(null)
const loadingRounds = ref(false)
const roundsError = ref('')
const trades = shallowRef<PaperTrade[]>([])
const nextTradesBefore = ref<number | null>(null)
const loadingTrades = ref(false)
const tradesError = ref('')
const tradesRevision = ref(0)
const changing = ref<'start' | 'stop'>()
const downloading = ref(false)
const loadError = ref('')
const actionError = ref('')
const run = computed(() => snapshot.value?.run)
const active = computed(() => snapshot.value?.active)
const plannedNotional = computed(() => Number(config.value?.margin) * Number(config.value?.leverage))
const activeStatus = computed(() => {
  if (active.value?.phase === 'stopping') return '正在结束'
  if (!active.value) return run.value?.phase === 'stopped' ? '已结束' : '待开始'
  if (run.value?.id !== active.value.id) return '运行中'
  const labels = { online: '运行中', waiting: '等待行情', syncing: '正在补齐 K 线', unavailable: '行情暂不可用' }
  return labels[run.value.feed]
})
const moneyFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const priceFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 12 })
const quantityFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 10 })
const intervalLabels = { '1m': '1 分钟', '5m': '5 分钟', '15m': '15 分钟', '1h': '1 小时' }
const phaseLabels = { running: '运行中', stopping: '正在结束', stopped: '已结束' }

let mounted = false
let pending: AbortController | undefined
let roundsRequest: AbortController | undefined
let tradesRequest: AbortController | undefined
let browsingRounds = false
let browsingTrades = false
let timer: number | undefined

function money(value: number) { return moneyFormat.format(value) }
function price(value: number) { return priceFormat.format(value) }
function pnl(value: number) { return (value > 0 ? '+' : '') + money(value) }
function pnlClass(value: number) { return value > 0 ? 'gain' : value < 0 ? 'loss' : '' }
function time(value: number) { return formatTradeTime(value) }

function entryRule({ direction, entry }: PaperPosition) {
  if (!entry.basis) return '依据暂不可核对'
  const { bars, close, high, low } = entry.basis
  return direction === 'LONG'
    ? `收盘 ${price(close)} 突破前 ${bars} 根最高价 ${price(high)}`
    : `收盘 ${price(close)} 跌破前 ${bars} 根最低价 ${price(low)}`
}

function cancelRefresh() {
  window.clearTimeout(timer)
  pending?.abort()
  pending = undefined
}

function resetTrades() {
  tradesRequest?.abort()
  tradesRequest = undefined
  browsingTrades = false
  trades.value = []
  nextTradesBefore.value = null
  loadingTrades.value = false
  tradesError.value = ''
  tradesRevision.value++
}

function applySnapshot(data: PaperSnapshot) {
  if (!config.value || (data.active && data.active.id !== active.value?.id)) {
    config.value = { ...(data.active?.config ?? data.run?.config ?? data.defaults) }
  }
  const oldestRecent = data.runs.at(-1)?.id
  if (browsingRounds && oldestRecent !== undefined && data.runs.some(row => row.id === rounds.value[0]?.id)) {
    const viewed = data.run
    const older = rounds.value.filter(row => row.id < oldestRecent)
    rounds.value = [...data.runs, ...older.map(row => viewed?.id === row.id ? viewed : row)]
  } else {
    browsingRounds = false
    rounds.value = data.runs
    nextRunsBefore.value = data.nextRunsBefore
  }
  if (data.run?.id !== run.value?.id) resetTrades()
  snapshot.value = data
  const newestKnown = trades.value[0]?.id ?? 0
  const headAdvanced = (data.trades[0]?.id ?? 0) > newestKnown
  if (browsingTrades && headAdvanced && !data.trades.some(trade => trade.id === newestKnown)) resetTrades()
  if (!browsingTrades) {
    trades.value = data.trades
    nextTradesBefore.value = data.nextTradesBefore
  } else if (headAdvanced) {
    trades.value = [...data.trades.filter(trade => trade.id > newestKnown), ...trades.value]
  }
}

async function loadOlderRounds() {
  const before = nextRunsBefore.value
  if (before === null || roundsRequest || changing.value) return
  const controller = new AbortController()
  roundsRequest = controller
  loadingRounds.value = true
  roundsError.value = ''
  try {
    const data = await readPaperFutures({ run: null, runsBefore: before }, controller.signal)
    if (controller.signal.aborted || before !== nextRunsBefore.value) return
    if (data.nextRunsBefore !== null && data.nextRunsBefore >= before) throw new Error('暂时无法读取更早的模拟轮次。')
    browsingRounds = true
    rounds.value = [...rounds.value, ...data.runs.filter(row => row.id < before)]
    nextRunsBefore.value = data.nextRunsBefore
  } catch (error) {
    if (!controller.signal.aborted) roundsError.value = error instanceof Error ? error.message : '模拟轮次加载失败。'
  } finally {
    if (roundsRequest === controller) {
      roundsRequest = undefined
      loadingRounds.value = false
    }
  }
}

async function loadOlderTrades() {
  const runId = run.value?.id
  const before = nextTradesBefore.value
  if (!runId || before === null || tradesRequest || changing.value) return
  browsingTrades = true
  const controller = new AbortController()
  tradesRequest = controller
  loadingTrades.value = true
  tradesError.value = ''
  try {
    const data = await readPaperFutures({ run: runId, tradesBefore: before }, controller.signal)
    if (controller.signal.aborted) return
    if (data.run?.id !== runId || (data.nextTradesBefore !== null && data.nextTradesBefore >= before)) {
      throw new Error('暂时无法读取更早的模拟成交。')
    }
    trades.value = [...trades.value, ...data.trades.filter(trade => trade.id < before)]
    nextTradesBefore.value = data.nextTradesBefore
  } catch (error) {
    if (!controller.signal.aborted) tradesError.value = error instanceof Error ? error.message : '模拟成交加载失败。'
  } finally {
    if (tradesRequest === controller) {
      tradesRequest = undefined
      loadingTrades.value = false
    }
  }
}

async function refresh() {
  if (!mounted || changing.value) return
  cancelRefresh()
  const controller = new AbortController()
  pending = controller
  try {
    const data = await readPaperFutures({ run: selectedRun.value }, controller.signal)
    if (controller.signal.aborted) return
    applySnapshot(data)
    loadError.value = ''
  } catch (error) {
    if (!controller.signal.aborted) loadError.value = error instanceof Error ? error.message : '模拟数据加载失败。'
  } finally {
    if (pending === controller) {
      pending = undefined
      timer = window.setTimeout(refresh, snapshot.value?.pollMs ?? 3000)
    }
  }
}

function selectRun(id: number | null) {
  if (id === selectedRun.value || changing.value) return
  selectedRun.value = id
  resetTrades()
  void refresh()
}

async function perform(action: PaperAction) {
  if (changing.value) return
  changing.value = action.action
  actionError.value = ''
  cancelRefresh()
  try {
    const data = await writePaperFutures(action)
    if (!mounted) return
    selectedRun.value = action.action === 'stop' ? action.runId : null
    resetTrades()
    applySnapshot(data)
    loadError.value = ''
  } catch (error) {
    if (mounted) actionError.value = error instanceof Error ? error.message : '操作失败，请重试。'
  } finally {
    changing.value = undefined
    void refresh()
  }
}

async function download() {
  const current = run.value
  if (!current?.data || downloading.value) return
  downloading.value = true
  actionError.value = ''
  try {
    await downloadPaperCandles(current.id, [current.config.symbol, current.config.interval, current.id, 'klines.csv'].join('-'))
  } catch (error) {
    if (mounted) actionError.value = error instanceof Error ? error.message : '下载失败，请重试。'
  } finally {
    downloading.value = false
  }
}

onMounted(() => { mounted = true; void refresh() })
onUnmounted(() => { mounted = false; cancelRefresh(); roundsRequest?.abort(); tradesRequest?.abort() })
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>合约模拟盘</h1>
      <p>虚拟用户 · 币安 USDT 永续公开行情</p>
    </div>
    <span class="status" :class="{ active: active?.phase === 'running' && activeStatus === '运行中' }" role="status">
      {{ activeStatus }}
    </span>
  </header>

  <section class="panel paper-panel" aria-label="策略配置">
    <div class="paper-heading">
      <div>
        <h2>区间突破策略</h2>
        <p>空仓时，收盘价突破开仓区间最高价做多，跌破最低价做空。持仓后按平仓区间判断反向突破。</p>
      </div>
    </div>
    <p v-if="!config && !loadError" class="muted" role="status">正在读取模拟配置…</p>
    <form v-if="config && snapshot" class="paper-form" @submit.prevent="perform({ action: 'start', config })">
      <fieldset :disabled="!!active || !!changing">
        <label class="field">
          <span>交易对</span>
          <input v-model.trim="config.symbol" required maxlength="64" autocomplete="off" spellcheck="false" />
        </label>
        <label class="field">
          <span>K 线周期</span>
          <select v-model="config.interval">
            <option v-for="interval in snapshot.intervals" :key="interval" :value="interval">{{ intervalLabels[interval] }}</option>
          </select>
        </label>
        <label class="field">
          <span>虚拟本金（USDT）</span>
          <input v-model.number="config.initialBalance" required type="number" min="10" max="10000000" step="0.01" />
        </label>
        <label class="field">
          <span>单笔保证金（USDT）</span>
          <input v-model.number="config.margin" required type="number" min="1" :max="config.initialBalance" step="0.01" />
        </label>
        <label class="field">
          <span>杠杆倍数</span>
          <input v-model.number="config.leverage" required type="number" min="1" :max="snapshot.maxLeverage" step="1" />
        </label>
        <label class="field">
          <span>开仓区间（根）</span>
          <input v-model.number="config.entryBars" required type="number" min="2" max="100" step="1" />
        </label>
        <label class="field">
          <span>平仓区间（根）</span>
          <input v-model.number="config.exitBars" required type="number" min="2" max="100" step="1" />
        </label>
        <label class="field">
          <span>单边手续费（基点）</span>
          <input v-model.number="config.feeBps" required type="number" min="0" max="100" step="0.1" />
        </label>
        <label class="field">
          <span>单边滑点（基点）</span>
          <input v-model.number="config.slippageBps" required type="number" min="0" max="100" step="0.1" />
        </label>
      </fieldset>
      <div class="paper-controls">
        <div>
          <p>单笔名义金额 <strong>{{ plannedNotional > 0 ? money(plannedNotional) : '—' }} USDT</strong>（保证金 × 杠杆）</p>
          <p v-if="active?.phase === 'stopping'">已停止发出信号。若有仓位，将用可用盘口模拟平仓后结束。</p>
          <p v-else-if="active">结束时会按盘口模拟平仓。</p>
          <p v-else>开始时拉取最多 {{ snapshot.warmupBars }} 根已收盘 K 线。1 基点 = 0.01%。</p>
        </div>
        <button v-if="!active" class="btn primary" type="submit" :disabled="!!changing">
          <VideoPlay aria-hidden="true" /> {{ changing === 'start' ? '正在拉取历史行情' : '开始模拟' }}
        </button>
        <button v-else class="btn" type="button" :disabled="!!changing || active.phase === 'stopping'"
          @click="perform({ action: 'stop', runId: active.id })">
          <VideoPause aria-hidden="true" /> 结束第 {{ active.id }} 轮
        </button>
      </div>
    </form>
  </section>

  <p v-if="loadError" class="notice warning paper-notice" role="status">
    {{ loadError }} <button class="text-button" type="button" @click="refresh">重试</button>
  </p>
  <p v-if="actionError" class="notice error paper-notice" role="alert">{{ actionError }}</p>

  <section v-if="rounds.length" class="panel paper-panel paper-history" aria-label="轮次记录">
    <div class="paper-heading">
      <h2>轮次记录</h2>
      <button v-if="selectedRun" class="btn small" type="button" :disabled="!!changing" @click="selectRun(null)">
        {{ active ? '回到当前轮次' : '查看最近一轮' }}
      </button>
    </div>
    <ScrollingTable label="模拟轮次记录" :has-more="nextRunsBefore !== null" :loading="loadingRounds"
      :paused="!!changing" :error="roundsError" @more="loadOlderRounds">
      <table>
        <thead>
          <tr>
            <th scope="col">轮次</th><th scope="col">合约</th><th scope="col">周期</th>
            <th scope="col" class="numeric">杠杆</th><th scope="col">开始时间</th><th scope="col">状态</th>
            <th scope="col" class="numeric">净盈亏（USDT）</th><th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in rounds" :key="item.id" :class="{ 'viewed-round': item.id === run?.id }">
            <td>第 {{ item.id }} 轮</td>
            <td><strong>{{ item.config.symbol }}</strong></td>
            <td>{{ intervalLabels[item.config.interval] }}</td>
            <td class="numeric">{{ item.config.leverage }}×</td>
            <td class="time-cell">{{ time(item.startedAt) }}</td>
            <td>{{ phaseLabels[item.phase] }}</td>
            <td class="numeric" :class="pnlClass(item.equity - item.config.initialBalance)">
              {{ pnl(item.equity - item.config.initialBalance) }}
            </td>
            <td>
              <div class="paper-round-actions">
                <button class="text-button" type="button" :aria-pressed="item.id === run?.id" :disabled="!!changing"
                  @click="selectRun(item.id)">{{ item.id === run?.id ? '查看中' : '查看' }}</button>
                <button v-if="item.phase === 'running'" class="text-button" type="button" :disabled="!!changing"
                  :aria-label="`结束第 ${item.id} 轮`" @click="perform({ action: 'stop', runId: item.id })">结束</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </ScrollingTable>
  </section>

  <section v-if="run && snapshot" class="panel paper-panel paper-results" aria-label="模拟轮次">
    <div class="paper-heading">
      <div>
        <h2>模拟账本</h2>
        <p>第 {{ run.id }} 轮 · {{ run.config.symbol }} · {{ intervalLabels[run.config.interval] }} · {{ time(run.startedAt) }} 开始</p>
      </div>
      <span class="status" :class="{ active: run.phase === 'running' }">{{ phaseLabels[run.phase] }}</span>
    </div>

    <div class="paper-holding"
      :class="{ 'is-long': run.position?.direction === 'LONG', 'is-short': run.position?.direction === 'SHORT' }">
      <div class="paper-holding-header">
        <div>
          <h3>{{ run.phase === 'stopped' ? '本轮模拟持仓' : '当前模拟持仓' }}</h3>
          <div v-if="run.position" class="paper-holding-state">
            <strong>{{ run.config.symbol }} · {{ run.config.leverage }}×</strong>
            <span class="paper-side">
              <Top v-if="run.position.direction === 'LONG'" aria-hidden="true" />
              <Bottom v-else aria-hidden="true" />
              {{ run.position.direction === 'LONG' ? '做多持仓中' : '做空持仓中' }}
            </span>
          </div>
          <p v-else class="paper-holding-empty">
            <strong>空仓</strong><span v-if="run.phase === 'running'">等待开仓信号</span>
          </p>
        </div>
        <div v-if="run.position" class="paper-holding-pnl">
          <span>浮动盈亏</span>
          <strong :class="pnlClass(run.unrealizedPnl)">{{ pnl(run.unrealizedPnl) }} <small>USDT</small></strong>
        </div>
      </div>
      <dl v-if="run.position" class="paper-holding-details">
        <div><dt>持仓数量</dt><dd>{{ quantityFormat.format(run.position.quantity) }}</dd></div>
        <div><dt>开仓保证金</dt><dd>{{ money(run.config.margin) }} USDT</dd></div>
        <div><dt>开仓价</dt><dd>{{ price(run.position.entry.price) }}</dd></div>
        <div><dt>标记价</dt><dd>{{ run.market ? price(run.market.mark) : '—' }}</dd></div>
        <div><dt>开仓时间</dt><dd>{{ time(run.position.entry.time) }}</dd></div>
      </dl>
      <p v-if="run.position" class="paper-entry-basis">
        <strong>开仓依据</strong>
        <span>{{ entryRule(run.position) }}</span>
        <span v-if="run.position.entry.signalAt" class="muted">信号时间 {{ time(run.position.entry.signalAt) }}</span>
      </p>
    </div>

    <dl class="paper-stats">
      <div><dt>虚拟净值</dt><dd>{{ money(run.equity) }} <small>USDT</small></dd></div>
      <div><dt>已平仓净盈亏</dt><dd :class="pnlClass(run.realizedPnl)">{{ pnl(run.realizedPnl) }} <small>USDT</small></dd></div>
      <div><dt>已付模拟手续费</dt><dd>{{ money(run.fees) }} <small>USDT</small></dd></div>
    </dl>

    <dl v-if="run.market" class="paper-market">
      <div v-if="!run.position"><dt>最近标记价</dt><dd>{{ price(run.market.mark) }}</dd></div>
      <div><dt>买一 / 卖一</dt><dd>{{ price(run.market.bid) }} / {{ price(run.market.ask) }}</dd></div>
      <div><dt>最近行情</dt><dd>{{ time(run.market.observedAt) }}</dd></div>
    </dl>

    <p v-if="run.feed === 'unavailable' && run.phase !== 'stopped'" class="notice warning paper-notice">
      公开盘口暂不可用，当前仓位按最近有效标记价展示。行情恢复后将补齐期间的 K 线。
    </p>
    <p class="paper-caption">
      本轮本金 {{ money(run.config.initialBalance) }} USDT ·
      单笔 {{ money(run.config.margin) }} USDT × {{ run.config.leverage }} = {{ money(run.config.notional) }} USDT 名义金额 ·
      开仓 {{ run.config.entryBars }} 根 / 平仓 {{ run.config.exitBars }} 根 ·
      手续费 {{ run.config.feeBps }} 基点 / 滑点 {{ run.config.slippageBps }} 基点
    </p>

    <div v-if="run.data" class="paper-data">
      <div>
        <h2>本轮历史行情</h2>
        <p>{{ run.data.count }} 根已收盘 K 线 · {{ time(run.data.first) }} 至 {{ time(run.data.last) }}</p>
      </div>
      <button class="btn small" type="button" :disabled="downloading" @click="download">
        <Download aria-hidden="true" /> {{ downloading ? '正在下载' : '下载 K 线 CSV' }}
      </button>
    </div>

    <div class="paper-heading paper-trades-heading"><h2>平仓记录 <small>{{ run.tradeCount }} 笔</small></h2></div>
    <ScrollingTable v-if="trades.length" label="模拟平仓记录" :has-more="nextTradesBefore !== null"
      :loading="loadingTrades" :paused="!!changing" :error="tradesError" :reset-key="tradesRevision" @more="loadOlderTrades">
      <table>
        <thead>
          <tr>
            <th scope="col">方向</th><th scope="col" class="numeric">数量</th><th scope="col">开仓时间</th><th scope="col" class="numeric">开仓价</th>
            <th scope="col">开仓依据</th>
            <th scope="col">平仓时间</th><th scope="col" class="numeric">平仓价</th><th scope="col">平仓原因</th>
            <th scope="col" class="numeric">手续费（USDT）</th><th scope="col" class="numeric">净盈亏（USDT）</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="trade in trades" :key="trade.id">
            <td :class="trade.direction === 'LONG' ? 'long' : 'short'">{{ trade.direction === 'LONG' ? '做多' : '做空' }}</td>
            <td class="numeric">{{ quantityFormat.format(trade.quantity) }}</td>
            <td class="time-cell">{{ time(trade.entry.time) }}</td><td class="numeric">{{ price(trade.entry.price) }}</td>
            <td class="paper-trade-basis">
              {{ entryRule(trade) }}
              <small v-if="trade.entry.signalAt" class="muted">信号时间 {{ time(trade.entry.signalAt) }}</small>
            </td>
            <td class="time-cell">{{ time(trade.exit.time) }}</td><td class="numeric">{{ price(trade.exit.price) }}</td>
            <td>{{ trade.exit.reason === 'stopped' ? '结束本轮' : '反向突破' }}</td>
            <td class="numeric">{{ money(trade.fees) }}</td><td class="numeric" :class="pnlClass(trade.netPnl)">{{ pnl(trade.netPnl) }}</td>
          </tr>
        </tbody>
      </table>
    </ScrollingTable>
    <p v-else class="paper-caption paper-empty">{{ run.phase === 'stopped' ? '本轮没有平仓成交。' : '等待策略信号及平仓成交。' }}</p>
  </section>
</template>

<style scoped>
.paper-panel { padding: 20px 22px; }
.paper-heading, .paper-controls, .paper-data {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.paper-heading h2, .paper-data h2 { font-size: 16px; }
.paper-heading p, .paper-controls p, .paper-data p, .paper-caption {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}
.paper-heading p, .paper-data p { margin-top: 4px; }
.paper-form { margin-top: 16px; }
.paper-form fieldset {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  padding: 0;
  margin: 0;
  border: 0;
  min-width: 0;
}
.paper-controls { margin-top: 16px; }
.paper-results, .paper-history, .paper-notice { margin-top: 16px; }
.paper-history .scrolling-table { max-height: min(38vh, 17rem); margin-top: 10px; }
.paper-history table { min-width: 640px; }
.paper-round-actions { display: flex; align-items: center; gap: 12px; }
.viewed-round td { background: #f1f7f4; }
.paper-holding {
  margin-top: 16px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-inline-start: 4px solid #9baea4;
  border-radius: 10px;
  background: #f5f8f6;
}
.paper-holding.is-long {
  --paper-side-ink: #17633f;
  --paper-side-bg: #dcede1;
  border-color: #c3dccc;
  border-inline-start-color: #267851;
  background: #f2f8f3;
}
.paper-holding.is-short {
  --paper-side-ink: #963f36;
  --paper-side-bg: #f8e1de;
  border-color: #e8cbc6;
  border-inline-start-color: #ad5247;
  background: #fdf5f3;
}
.paper-holding-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 16px;
  flex-wrap: wrap;
}
.paper-holding h3 { margin: 0; font-size: 14px; }
.paper-holding-state,
.paper-holding-empty {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  margin-top: 8px;
}
.paper-holding-state > strong { font-size: 19px; overflow-wrap: anywhere; }
.paper-side {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 5px;
  color: var(--paper-side-ink);
  background: var(--paper-side-bg);
  font-size: 12px;
  font-weight: 650;
}
.paper-side svg { width: 13px; height: 13px; }
.paper-holding-empty span, .paper-holding-pnl > span { color: var(--muted); font-size: 12px; }
.paper-holding-pnl { margin-inline-start: auto; text-align: end; }
.paper-holding-pnl strong {
  display: block;
  margin-top: 2px;
  font-size: clamp(20px, 2.1vw, 27px);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.paper-holding-details {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px 16px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.paper-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin: 12px 0;
}
.paper-stats div {
  background: #f5f8f6;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 12px;
  min-width: 0;
}
.paper-stats dt, .paper-holding-details dt, .paper-market dt { color: var(--muted); font-size: 12px; }
.paper-stats dd, .paper-holding-details dd, .paper-market dd {
  margin: 5px 0 0;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.paper-stats dd { font-size: clamp(16px, 2vw, 23px); }
.paper-holding-details dd, .paper-market dd { font-size: 13px; }
.paper-entry-basis { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 10px; font-size: 12px; }
.paper-entry-basis strong { font-weight: 650; }
.paper-trade-basis { min-width: 207px; white-space: normal; }
.paper-trade-basis small { display: block; margin-top: 3px; }
.paper-stats small, .paper-holding-pnl small, .paper-trades-heading small {
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
}
.paper-market { display: flex; flex-wrap: wrap; gap: 10px 22px; }
.paper-caption { margin-top: 10px; }
.paper-data {
  border-block: 1px solid var(--line);
  margin: 16px 0;
  padding: 12px 0;
}
.paper-trades-heading { margin-bottom: 8px; }
.paper-empty { padding: 8px 0; }
@media (max-width: 780px) {
  .paper-form fieldset, .paper-holding-details { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 480px) {
  .paper-panel { padding: 14px; }
  .paper-controls .btn { width: 100%; }
  .paper-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .paper-stats > div:last-child { grid-column: 1 / -1; }
}
</style>
