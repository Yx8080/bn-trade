<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { hyperliquidAddress } from '../../shared/lead-portfolios.js'
import { portfolioDisplayName, type MonitorPortfolio } from '../portfolios'
import { formatAmount, formatNumber, formatTradeAmount, formatTradeTime } from '../trades'
import {
  hyperliquidAccountPath, hyperliquidMessage, hyperliquidSymbols, requestHyperliquid, useHyperliquidRead,
  type HyperliquidCopyConfig, type HyperliquidCopyState, type HyperliquidMarket, type HyperliquidTarget,
} from '../hyperliquid-trading'
import HyperliquidSymbolPicker from './HyperliquidSymbolPicker.vue'
import ScrollingTable from './ScrollingTable.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ target: HyperliquidTarget | null; canTrade: boolean; entries: MonitorPortfolio[]
  markets: HyperliquidMarket[]; marketError: string }>()
const revision = ref(0)
const { value: current, error, loading } = useHyperliquidRead<HyperliquidCopyState>(
  () => hyperliquidAccountPath('copy', props.target), revision,
)
const portfolioIds = ref<string[]>([])
const symbols = ref('')
const leverage = ref<number | ''>('')
const byName = computed(() => new Map(props.markets.map(market => [market.coin.toUpperCase(), market])))
const selectedSymbols = computed(() => hyperliquidSymbols(symbols.value))
const invalidSymbols = computed(() => {
  if (selectedSymbols.value.length > 50) return '最多选择 50 个标的。'
  const unknown = selectedSymbols.value.filter(name => !byName.value.has(name))
  return unknown.length ? '当前网络没有可交易的合约 ' + unknown.join('、') + '。' : ''
})
const leverageLimit = computed(() => {
  if (!props.markets.length) return undefined
  const selected = selectedSymbols.value.flatMap(name => byName.value.get(name)?.maxLeverage ?? [])
  return selected.length ? Math.min(...selected) : Math.max(...props.markets.map(market => market.maxLeverage))
})
const invalidLeverage = computed(() => leverage.value !== '' &&
  (!Number.isInteger(leverage.value) || leverage.value < 1 || leverage.value > (leverageLimit.value ?? 0)))
const invalidSelection = computed(() => !!invalidSymbols.value || !!props.marketError || !props.markets.length || invalidLeverage.value)
const amount = ref(100)
const stopLoss = ref(20)
const maxPositions = ref(3)
const maxSlippagePercent = ref(0.5)
const maxDelaySeconds = ref(15)
const busy = ref(false)
const issue = ref('')
const saved = ref(false)
const confirm = ref<HyperliquidCopyConfig>()
const available = computed(() => props.entries.flatMap(entry =>
  hyperliquidAddress(entry.id) && ![props.target?.address, props.target?.wallet].includes(hyperliquidAddress(entry.id))
    ? [{ id: entry.id, name: portfolioDisplayName(entry) }] : []))
const names = computed(() => new Map(available.value.map(entry => [entry.id, entry.name])))
const locked = computed(() => Boolean(current.value?.enabled || current.value?.positions.length || current.value?.pending))

function restore(config: HyperliquidCopyConfig | null | undefined) {
  if (!config) return
  portfolioIds.value = [...config.portfolioIds]
  symbols.value = config.symbols.join(', ')
  leverage.value = config.leverage ?? ''
  amount.value = config.amount
  stopLoss.value = config.stopLoss
  maxPositions.value = config.maxPositions
  maxSlippagePercent.value = config.maxSlippagePercent
  maxDelaySeconds.value = config.maxDelaySeconds
}

let initial = true
watch(current, state => {
  if (!state || !initial) return
  initial = false
  restore(state.config)
})

let timer: number | undefined
onMounted(() => { timer = window.setInterval(() => { if (!document.hidden && props.target) revision.value++ }, 3000) })
onUnmounted(() => window.clearInterval(timer))

function leaderName(id: string) {
  const address = hyperliquidAddress(id)
  return names.value.get(id) ?? (address ? address.slice(0, 8) + '…' + address.slice(-6) : id)
}

function prepare(event: SubmitEvent) {
  if (!props.target || busy.value || current.value?.enabled || !portfolioIds.value.length) return
  const save = (event.submitter as HTMLButtonElement)?.value === 'save'
  if (locked.value && !save && props.canTrade && current.value?.config) {
    confirm.value = current.value.config
    return
  }
  if (invalidSelection.value || locked.value) return
  const config = { portfolioIds: [...portfolioIds.value], symbols: selectedSymbols.value.map(name => byName.value.get(name)!.coin),
    leverage: leverage.value === '' ? null : Number(leverage.value),
    amount: Number(amount.value), stopLoss: Number(stopLoss.value), maxPositions: Number(maxPositions.value),
    maxSlippagePercent: Number(maxSlippagePercent.value), maxDelaySeconds: Number(maxDelaySeconds.value) }
  if (save) void control('save', config)
  else if (props.canTrade) confirm.value = config
}

async function control(action: 'start' | 'pause' | 'save', config?: HyperliquidCopyConfig) {
  if (!props.target || busy.value || (action === 'start' && (!config || !props.canTrade))) return
  busy.value = true
  issue.value = ''
  saved.value = false
  try {
    const state = await requestHyperliquid<HyperliquidCopyState>('copy-control',
      { data: { ...props.target, action, config } })
    current.value = state
    restore(state.config)
    saved.value = action === 'save'
    confirm.value = undefined
    revision.value++
  } catch (cause) {
    issue.value = hyperliquidMessage(cause)
    confirm.value = undefined
  } finally { busy.value = false }
}
</script>

<template>
  <div class="hy-copy-grid">
    <section class="panel hy-copy-panel" aria-labelledby="hy-copy-settings">
      <header class="ledger-heading">
        <h2 id="hy-copy-settings">跟单设置</h2>
        <span v-if="current" class="status" :class="{ active: current.enabled && canTrade }">
          {{ current.enabled ? canTrade ? '运行中' : '等待解锁' : current.positions.length ? '已暂停新开仓' : '未启用' }}
        </span>
      </header>
      <p v-if="!target" class="notice warning">可先查看合约和杠杆上限。选择钱包和交易账户后可保存设置。</p>
      <p v-else-if="!canTrade" class="notice warning">可先保存设置。授权或解锁 API 钱包后才能启用跟单。</p>
      <p v-if="error || issue || current?.error" class="notice error" role="status">{{ error || issue || current?.error }}</p>
      <p v-if="current?.pending" class="notice warning" role="status">
        {{ current.pending.symbol }} 委托待核实 · {{ current.pending.clientOrderId }}
      </p>
      <form class="hy-copy-form" @submit.prevent="prepare" @input="saved = false">
        <fieldset :disabled="locked || busy || (!!target && !current)" class="hy-copy-fields">
          <legend>带单员</legend>
          <div v-if="available.length" class="hy-copy-leaders">
            <label v-for="entry in available" :key="entry.id">
              <input v-model="portfolioIds" type="checkbox" :value="entry.id" /> {{ entry.name }}
            </label>
          </div>
          <p v-else class="ticket-hint">先在「带单监控」添加 Hyperliquid 钱包。</p>
          <p v-if="portfolioIds.some(id => !names.has(id))" class="ticket-hint">
            其他已选带单员 {{ portfolioIds.filter(id => !names.has(id)).map(leaderName).join('、') }}
          </p>
          <HyperliquidSymbolPicker v-model="symbols" :markets="markets" :error="marketError" :invalid="invalidSymbols"
            @update:model-value="saved = false" />
          <div class="hy-copy-values">
            <label class="field">每笔名义金额（USDC）
              <input v-model.number="amount" type="number" min="10" step="0.01" required />
            </label>
            <label class="field">跟单杠杆（倍）
              <input v-model.number="leverage" type="number" min="1" :max="leverageLimit" step="1" placeholder="沿用账户杠杆" />
            </label>
            <label class="field">单仓止损（USDC）
              <input v-model.number="stopLoss" type="number" min="0.01" step="0.01" required />
            </label>
            <label class="field">持仓上限
              <input v-model.number="maxPositions" type="number" min="1" max="20" step="1" required />
            </label>
            <label class="field">最大跟单价差（%）
              <input v-model.number="maxSlippagePercent" type="number" min="0.01" max="5" step="0.01" required />
            </label>
            <label class="field">最长开仓延迟（秒）
              <input v-model.number="maxDelaySeconds" type="number" min="1" max="30" step="1" required />
            </label>
          </div>
        </fieldset>
        <p v-if="leverageLimit" class="ticket-hint">
          {{ selectedSymbols.length ? '所选合约统一可设' : '当前网络可设' }} 1–{{ leverageLimit }}×，留空沿用账户杠杆。
          <template v-if="leverage !== ''">
            开仓前调整倍数，保留全仓或逐仓模式。名义金额不随倍数放大。{{ !selectedSymbols.length ? '超出合约上限时跳过开仓。' : '' }}
          </template>
        </p>
        <p v-if="leverageLimit && invalidLeverage" class="notice warning">杠杆倍数请输入 1 至 {{ leverageLimit }} 之间的整数。</p>
        <p class="ticket-hint">跟带单员的首笔开仓和全平。暂停新开仓后仍执行跟单平仓和止损。</p>
        <p v-if="target?.network === 'testnet'" class="ticket-hint">测试网执行，使用主网带单员的成交信号。</p>
        <div class="hy-copy-actions">
          <button v-if="current?.enabled" class="btn" type="button" :disabled="busy" @click="control('pause')">暂停新开仓</button>
          <template v-else>
            <button v-if="!locked" class="btn" type="submit" value="save"
              :disabled="!target || busy || !current || !portfolioIds.length || invalidSelection">保存设置</button>
            <button class="btn primary" type="submit" value="start"
              :disabled="!target || !canTrade || busy || !current || !portfolioIds.length || (!locked && invalidSelection)">
              {{ current?.positions.length || current?.pending ? '恢复新开仓' : '启用跟单' }}
            </button>
          </template>
        </div>
        <p v-if="saved" class="ticket-hint" role="status">跟单设置已保存到本机，尚未启用。</p>
      </form>
    </section>
    <section class="panel hy-copy-panel" aria-labelledby="hy-copy-ledger">
      <header class="ledger-heading"><h2 id="hy-copy-ledger">跟单记录</h2></header>
      <p v-if="loading && !current" class="blank-row" role="status">正在读取跟单记录…</p>
      <p v-else-if="!current?.positions.length && !current?.rows.length && !current?.events.length" class="blank-row">暂无跟单记录。</p>
      <template v-else-if="current">
        <div v-if="current.positions.length" class="hy-copy-ledger-summary">
          <strong>{{ current.positions.length }} 个跟单持仓</strong>
          <span>浮动盈亏 {{ formatAmount(current.unrealized, true) }} USDC</span>
        </div>
        <ScrollingTable v-if="current.positions.length" label="跟单持仓">
          <table>
            <thead><tr><th>合约</th><th>带单员</th><th>方向</th><th class="numeric">数量</th><th class="numeric">开仓均价</th></tr></thead>
            <tbody>
              <tr v-for="row in current.positions" :key="row.symbol">
                <td>{{ row.symbol }} <small v-if="row.exit">待退出</small></td><td>{{ leaderName(row.portfolioId) }}</td>
                <td>{{ row.direction === 'LONG' ? '多' : '空' }}</td><td class="numeric">{{ formatNumber(row.quantity) }}</td>
                <td class="numeric">{{ formatTradeAmount(row.entryPrice) }}</td>
              </tr>
            </tbody>
          </table>
        </ScrollingTable>
        <ScrollingTable v-if="current.rows.length" label="最近跟单成交">
          <table>
            <thead><tr><th>成交时间</th><th>合约</th><th>动作</th><th class="numeric">成交量</th><th class="numeric">均价</th></tr></thead>
            <tbody>
              <tr v-for="row in current.rows" :key="row.clientOrderId">
                <td class="time-cell">{{ formatTradeTime(row.time) }}</td><td>{{ row.symbol }}</td>
                <td>{{ row.kind === 'open' ? '开' : '平' }}{{ row.direction === 'LONG' ? '多' : '空' }}</td>
                <td class="numeric">{{ formatNumber(row.quantity) }}</td><td class="numeric">{{ formatTradeAmount(row.price) }}</td>
              </tr>
            </tbody>
          </table>
        </ScrollingTable>
        <div v-if="current.events.length" class="hy-copy-events">
          <h3>执行日志</h3>
          <ul>
            <li v-for="(event, index) in current.events.slice(0, 20)" :key="event.time + ':' + index">
              <time>{{ formatTradeTime(event.time) }}</time> {{ event.message }}
            </li>
          </ul>
        </div>
      </template>
    </section>
  </div>
  <WorkspaceDialog v-if="confirm && target" title="确认启用 Hyperliquid 跟单" @close="!busy && (confirm = undefined)">
    <p class="dialog-description hy-copy-address">{{ target.network === 'testnet' ? '测试网' : '主网' }} · 交易账户 {{ target.address }}</p>
    <p>{{ confirm.portfolioIds.map(leaderName).join('、') }}</p>
    <p class="footnote">{{ confirm.symbols.join('、') || '全部受支持合约' }} · 每笔 {{ confirm.amount }} USDC · 最多 {{ confirm.maxPositions }} 个持仓</p>
    <p class="footnote">单仓止损 {{ confirm.stopLoss }} USDC · {{ confirm.leverage ? '开仓前调整至 ' + confirm.leverage + '×，保留原保证金模式' : '沿用账户现有杠杆' }}</p>
    <p v-if="confirm.leverage" class="footnote">调整会保留在该账户的合约设置中，即使随后未成交。超出合约上限时跳过开仓。</p>
    <div class="dialog-actions">
      <button type="button" class="btn" :disabled="busy" @click="confirm = undefined">返回</button>
      <button type="button" class="btn primary" :disabled="busy || !canTrade" @click="control('start', confirm)">确认启用</button>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.hy-copy-grid { display: grid; grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr); gap: 16px; align-items: start; }
.hy-copy-panel { overflow: hidden; }
.hy-copy-panel > :is(.notice, .blank-row) { margin-inline: 20px; }
.hy-copy-panel > .blank-row { margin-bottom: 20px; }
.hy-copy-form { display: grid; gap: 12px; padding: 0 20px 20px; }
.hy-copy-fields { display: grid; min-width: 0; gap: 10px; margin: 0; padding: 0; border: 0; }
.hy-copy-fields legend { margin-bottom: 7px; color: var(--muted); font-size: 12px; font-weight: 600; }
.hy-copy-leaders { display: flex; gap: 8px 15px; flex-wrap: wrap; font-size: 13px; }
.hy-copy-leaders label { display: flex; align-items: center; gap: 5px; }
.hy-copy-leaders input { accent-color: var(--green); }
.hy-copy-values { display: grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.hy-copy-actions { display: flex; gap: 8px; }
.hy-copy-ledger-summary, .hy-copy-events { padding: 12px 20px; font-size: 13px; }
.hy-copy-ledger-summary { display: flex; flex-wrap: wrap; gap: 5px 12px; color: var(--muted); }
.hy-copy-events { border-top: 1px solid var(--line); }
.hy-copy-events h3 { margin: 0; font-size: 14px; }
.hy-copy-events ul { display: grid; gap: 7px; max-height: 240px; overflow: auto; padding: 0; margin: 8px 0 0; list-style: none; }
.hy-copy-events time { color: var(--muted); font-variant-numeric: tabular-nums; }
.hy-copy-address { overflow-wrap: anywhere; }
@media (max-width: 1050px) { .hy-copy-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
