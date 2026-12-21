<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { Coin, Refresh, Tickets } from '@element-plus/icons-vue'
import {
  HyperliquidRequestError, hyperliquidAccountPath, hyperliquidMessage, requestHyperliquid, useHyperliquidRead,
  type HyperliquidAccount, type HyperliquidFill, type HyperliquidLeverage, type HyperliquidMarginMode,
  type HyperliquidMarketList, type HyperliquidOrder, type HyperliquidOrderStatus, type HyperliquidOrderType,
  type HyperliquidPosition, type HyperliquidPreview, type HyperliquidReceipt, type HyperliquidSettings,
  type HyperliquidSide, type HyperliquidTarget,
} from '../hyperliquid-trading'
import { formatFee, formatFundingRate, formatMarketPrice, formatPnlAmount, formatTradeTime } from '../trades'
import type { MonitorPortfolio } from '../portfolios'
import { readPending, writePending, type PendingOrder } from './pendingOrder'
import HyperliquidCopy from './HyperliquidCopy.vue'
import HyperliquidWallets from './HyperliquidWallets.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ entries: MonitorPortfolio[]; tradingTab: 'manual' | 'copy' }>()
const network = defineModel<HyperliquidTarget['network'] | undefined>('network', { required: true })
const walletAddress = defineModel<string>('wallet', { required: true })
const accountAddress = defineModel<string>('account', { required: true })
const coin = defineModel<string>('coin', { required: true })
const walletRevision = ref(0)
const settingsRevision = ref(0)
const dataRevision = ref(0)
const fillsRevision = ref(0)
const type = ref<HyperliquidOrderType>('market')
const side = ref<HyperliquidSide>('buy')
const size = ref('')
const price = ref('')
const reduceOnly = ref(false)
const tab = ref<'positions' | 'orders' | 'fills'>('positions')
const quantityInput = ref<HTMLInputElement>()
const busy = ref(false)
const lookingUp = ref(false)
const checkedPending = ref(false)
const notice = shallowRef<{ text: string; tone: 'error' | 'warning' | 'success' }>()
const draft = shallowRef<HyperliquidPreview>()
const cancelDraft = shallowRef<{ order: HyperliquidOrder; target: HyperliquidTarget }>()
const leverageDraft = ref<{ coin: string; target: HyperliquidTarget; mode: HyperliquidMarginMode; leverage: string;
  maxLeverage: number; isolatedOnly: boolean; previewOnly: boolean }>()
const leveragePlans = ref(new Map<string, HyperliquidLeverage>())
const leverageKey = computed(() => pendingKey.value + ':' + coin.value)
const plan = computed(() => leveragePlans.value.get(leverageKey.value))

const settings = useHyperliquidRead<HyperliquidSettings>(() => {
  if (!network.value) return 'settings'
  const params = new URLSearchParams({ network: network.value })
  if (walletAddress.value) {
    params.set('wallet', walletAddress.value)
    params.set('address', accountAddress.value || walletAddress.value)
  }
  return 'settings?' + params
}, settingsRevision)
const { value: config, error: settingsError, loading: loadingSettings } = settings
const target = computed<HyperliquidTarget | null>(() => config.value?.address
  ? { network: config.value.network, address: config.value.address, ...(walletAddress.value && { wallet: walletAddress.value }) } : null)
const networkLabel = computed(() => config.value?.network === 'testnet' ? '测试网' : '主网')
const canTrade = computed(() => Boolean(config.value?.canTrade && !settingsError.value))

const { value: quotes, error: quoteError, loading: loadingQuotes } = useHyperliquidRead<HyperliquidMarketList>(
  () => network.value ? 'markets?network=' + network.value : 'markets', dataRevision,
)
const selectedCoin = computed(() => quotes.value?.network === config.value?.network
  ? quotes.value?.markets.find(market => market.coin === coin.value) : undefined)
const priority = ['BTC', 'ETH', 'SOL', 'HYPE']
const markets = computed(() => {
  const list = quotes.value?.network === network.value ? quotes.value?.markets ?? [] : []
  return [...priority.flatMap(symbol => list.filter(market => market.coin === symbol)),
    ...list.filter(market => !priority.includes(market.coin)).sort((a, b) => a.coin.localeCompare(b.coin))]
})
watch(markets, rows => {
  if (rows.length && !rows.some(row => row.coin === coin.value)) coin.value = rows[0].coin
})
watch(coin, () => {
  size.value = ''
  price.value = ''
  reduceOnly.value = false
})
const { value: account, error: accountError, loading: loadingAccount } = useHyperliquidRead<HyperliquidAccount>(
  () => props.tradingTab === 'manual' ? hyperliquidAccountPath('account', target.value) : null, dataRevision,
)
const { value: contract, error: leverageError } = useHyperliquidRead<HyperliquidLeverage>(
  () => props.tradingTab === 'manual' && selectedCoin.value ? hyperliquidAccountPath('contract', target.value, { coin: coin.value }) : null, dataRevision,
)
const { value: fills, error: fillsError, loading: loadingFills } = useHyperliquidRead<HyperliquidFill[]>(
  () => props.tradingTab === 'manual' && tab.value === 'fills' ? hyperliquidAccountPath('fills', target.value) : null, fillsRevision,
)

const pending = shallowRef<PendingOrder | null>(null)
const pendingKey = computed(() => target.value ? 'bn-trade:pending:hyperliquid:' +
  JSON.stringify([target.value.network, target.value.address]) : '')
watch(pendingKey, key => {
  pending.value = key ? readPending(key) : null
  checkedPending.value = false
}, { immediate: true })

const editable = computed(() => canTrade.value && !busy.value && !pending.value)
const currentPosition = computed(() => account.value?.positions.find(position => position.coin === coin.value))
const accountMode = computed(() => {
  const mode = account.value?.mode
  if (mode === 'unifiedAccount') return '统一账户'
  if (mode === 'portfolioMargin') return '组合保证金'
  if (mode === 'dexAbstraction') return 'DEX 抽象'
  return mode ? '标准账户' : ''
})

const displayPrice = (value: string | null | undefined) => value == null ? '—' : formatMarketPrice(value)
const displayAmount = (value: string | null | undefined, signed = false) =>
  value == null ? '—' : formatPnlAmount(Number(value), signed)
const pnlClass = (value: string) => Number(value) > 0 ? 'gain' : Number(value) < 0 ? 'loss' : ''
const sideName = (value: HyperliquidSide) => value === 'buy' ? '买入' : '卖出'
const marginName = (value: HyperliquidMarginMode) => value === 'cross' ? '全仓' : '逐仓'
const targetName = (network: HyperliquidTarget['network']) => network === 'mainnet' ? 'Hyperliquid 主网' : 'Hyperliquid 测试网'

function netPosition(value: string, symbol: string) {
  if (Number(value) === 0) return '无持仓'
  return value.startsWith('-') ? '空 ' + value.slice(1) + ' ' + symbol : '多 ' + value + ' ' + symbol
}

function refresh() {
  settingsRevision.value++
  dataRevision.value++
  fillsRevision.value++
}

function refreshPage() {
  walletRevision.value++
  refresh()
}

watch([network, walletAddress, accountAddress], () => {
  draft.value = cancelDraft.value = leverageDraft.value = undefined
  notice.value = undefined
  size.value = price.value = ''
  reduceOnly.value = false
})

let timer: number | undefined
let ticks = 0
onMounted(() => {
  timer = window.setInterval(() => {
    if (document.hidden) return
    dataRevision.value++
    if (++ticks % 4 === 0) settingsRevision.value++
  }, 12_000)
})
onUnmounted(() => window.clearInterval(timer))

async function prepareClose(position: HyperliquidPosition) {
  if (!editable.value) return
  coin.value = position.coin
  await nextTick()
  side.value = position.side === 'long' ? 'sell' : 'buy'
  type.value = 'market'
  size.value = position.size
  reduceOnly.value = true
  quantityInput.value?.focus()
}

async function previewOrder() {
  if (!editable.value || !target.value || !selectedCoin.value || !size.value.trim()) return
  notice.value = undefined
  busy.value = true
  try {
    draft.value = await requestHyperliquid<HyperliquidPreview>('preview', { data: {
      ...target.value, coin: coin.value, type: type.value, side: side.value, size: size.value,
      price: price.value, reduceOnly: reduceOnly.value,
    } })
  } catch (cause) {
    notice.value = { text: hyperliquidMessage(cause), tone: 'error' }
  } finally {
    busy.value = false
  }
}

function setPending(key: string, order: PendingOrder | null) {
  writePending(key, order)
  if (key === pendingKey.value) {
    pending.value = order
    checkedPending.value = false
  }
}

async function submitOrder() {
  const order = draft.value
  const key = pendingKey.value
  if (!order || !key || !editable.value || order.network !== target.value?.network || order.address !== target.value?.address) return
  busy.value = true
  notice.value = undefined
  draft.value = undefined
  setPending(key, { symbol: order.coin, clientOrderId: order.clientOrderId })
  try {
    const receipt = await requestHyperliquid<HyperliquidReceipt>('order', { data: {
      network: order.network, address: order.address, wallet: order.wallet, clientOrderId: order.clientOrderId,
    } })
    if (receipt.state !== 'pending') {
      setPending(key, null)
      const heading = order.coin + ' · ' + sideName(order.side)
      const text = receipt.state === 'open' ? heading + ' · 限价委托已挂单。'
        : heading + ' · 成交 ' + displayPrice(receipt.filledSize) + ' / ' + order.size + '，均价 ' +
          displayPrice(receipt.averagePrice) + ' USDC。'
      notice.value = { text, tone: 'success' }
      size.value = ''
    }
  } catch (cause) {
    if (cause instanceof HyperliquidRequestError && cause.code && !['HL_ACTION_UNKNOWN', 'INTERNAL_ERROR'].includes(cause.code)) {
      setPending(key, null)
      notice.value = { text: cause.message, tone: 'error' }
    }
  } finally {
    refresh()
    busy.value = false
  }
}

function exchangeStatus(state: string) {
  if (state === 'filled') return '已成交'
  if (state === 'open') return '挂单中'
  if (state.toLowerCase().includes('reject')) return '已拒绝'
  if (state.toLowerCase().includes('cancel')) return '已取消'
  return state
}

async function lookup() {
  const order = pending.value
  const key = pendingKey.value
  if (!order || busy.value || lookingUp.value) return
  const path = hyperliquidAccountPath('order-status', target.value, { clientOrderId: order.clientOrderId })
  if (!path) return
  lookingUp.value = true
  notice.value = undefined
  try {
    const status = await requestHyperliquid<HyperliquidOrderStatus>(path)
    if ('orderId' in status) {
      setPending(key, null)
      notice.value = { text: order.symbol + ' · 原订单状态 ' + exchangeStatus(status.state) + ' · ' + status.orderId, tone: 'success' }
      refresh()
    } else {
      notice.value = { text: '交易所暂未返回原订单，请在 Hyperliquid 委托和成交记录中核对。', tone: 'warning' }
      checkedPending.value = true
    }
  } catch (cause) {
    notice.value = { text: hyperliquidMessage(cause), tone: 'error' }
  } finally {
    lookingUp.value = false
  }
}

async function runCommand(path: 'cancel' | 'leverage', data: object, success: string) {
  if (!canTrade.value || busy.value) return
  busy.value = true
  notice.value = undefined
  try {
    await requestHyperliquid(path, { data })
    notice.value = { text: success, tone: 'success' }
    return true
  } catch (cause) {
    notice.value = { text: hyperliquidMessage(cause), tone: 'error' }
  } finally {
    refresh()
    busy.value = false
  }
}

function prepareCancel(order: HyperliquidOrder) {
  if (target.value && canTrade.value) cancelDraft.value = { order, target: target.value }
}

function submitCancel() {
  const confirmation = cancelDraft.value
  if (!confirmation) return
  cancelDraft.value = undefined
  const { order, target: account } = confirmation
  void runCommand('cancel', { ...account, coin: order.coin, orderId: order.orderId }, order.coin + ' · 撤单已确认。')
}

function prepareLeverage() {
  const market = selectedCoin.value
  const desired = plan.value ?? contract.value
  if (!market || !target.value) return
  leverageDraft.value = { ...market, mode: market.isolatedOnly ? 'isolated' : desired?.mode ?? 'cross',
    target: target.value, leverage: String(desired?.leverage ?? ''), previewOnly: !canTrade.value }
}

async function saveLeverage() {
  const change = leverageDraft.value
  if (!change || change.target.address !== target.value?.address || change.target.network !== target.value.network || change.coin !== coin.value) return
  const key = leverageKey.value
  const setting = { mode: change.mode, leverage: Number(change.leverage) }
  if (change.previewOnly || !canTrade.value) {
    leveragePlans.value.set(key, setting)
    leverageDraft.value = undefined
    return
  }
  if (!editable.value || !contract.value || leverageError.value) return
  leverageDraft.value = undefined
  const applied = await runCommand('leverage', { ...change.target, coin: change.coin, ...setting },
    change.coin + ' · 杠杆已调整为 ' + marginName(change.mode) + ' ' + change.leverage + '×。')
  if (applied) leveragePlans.value.delete(key)
}
</script>

<template>
  <HyperliquidWallets v-model:network="network" v-model:wallet="walletAddress" v-model:account="accountAddress"
    :revision="walletRevision" @changed="refresh">
    <template #status>
      <span v-if="config" class="env" :class="{ live: config.network === 'mainnet' && canTrade }">
        {{ networkLabel }} · {{ canTrade ? '交易已启用' : '只读' }}
      </span>
    </template>
    <template #actions>
      <button type="button" class="btn small" :disabled="loadingSettings || loadingQuotes || loadingAccount" @click="refreshPage">
        <Refresh aria-hidden="true" /> 刷新
      </button>
    </template>
  </HyperliquidWallets>
  <p v-if="settingsError" class="notice error" role="status">{{ settingsError }}</p>
  <p v-else-if="config && !canTrade && tradingTab === 'manual'" class="notice warning hy-setup" role="status">
    {{ config.message ?? (config.address
      ? '当前账户可查看。授权或解锁所选网络的 API 钱包后可交易。'
      : '选择或生成主钱包后可查看账户。') }}
  </p>
  <p v-if="notice" class="notice hy-notice" :class="notice.tone" role="status">{{ notice.text }}</p>
  <aside v-if="pending" class="notice warning hy-pending" aria-label="待核实的委托">
    <div>
      <strong>{{ pending.symbol }} 委托待核实</strong>
      <p class="ticket-hint">客户订单号 {{ pending.clientOrderId }}</p>
    </div>
    <div class="hy-heading-actions">
      <button type="button" class="btn small" :disabled="lookingUp || busy" @click="lookup">{{ lookingUp ? '查询中…' : '查询原订单' }}</button>
      <button v-if="checkedPending" type="button" class="text-button" @click="setPending(pendingKey, null)">已核对，清除提示</button>
    </div>
  </aside>

  <HyperliquidCopy v-if="tradingTab === 'copy'" :key="pendingKey || network" :target="target" :can-trade="canTrade"
    :entries="props.entries" :markets="markets" :market-error="quoteError" />
  <div v-else class="hy-desk">
    <div class="hy-grid">
      <section class="panel hy-order" aria-labelledby="hy-order-heading">
        <header class="ledger-heading hy-panel-heading">
          <div class="section-title"><Tickets aria-hidden="true" /><h2 id="hy-order-heading">手动下单</h2></div>
        </header>
        <form class="hy-ticket" @submit.prevent="previewOrder">
          <label class="field">
            合约
            <select v-model="coin" :disabled="!markets.length || busy">
              <option v-if="!markets.length" :value="coin">{{ loadingQuotes ? '正在读取合约…' : '暂无合约行情' }}</option>
              <option v-for="market in markets" :key="market.coin" :value="market.coin">{{ market.coin }}-USD 永续</option>
            </select>
          </label>
          <dl class="hy-quotes">
            <div><dt>盘口中间价</dt><dd>{{ displayPrice(selectedCoin?.midPrice) }}</dd></div>
            <div><dt>标记价格</dt><dd>{{ displayPrice(selectedCoin?.markPrice) }}</dd></div>
            <div><dt>资金费率</dt><dd>{{ selectedCoin?.funding == null ? '—' : formatFundingRate(Number(selectedCoin.funding)) }}</dd></div>
          </dl>
          <p v-if="quoteError" class="notice error" role="status">{{ quoteError }}</p>
          <div v-if="target && selectedCoin" class="hy-leverage">
            <span v-if="contract">{{ marginName(contract.mode) }} {{ contract.leverage }}×</span>
            <span v-else>当前杠杆待查询</span>
            <button type="button" class="text-button" :disabled="busy || !!pending || (canTrade && (!contract || !!leverageError))"
              @click="prepareLeverage">{{ !canTrade ? '预设杠杆' : plan ? '确认调整' : '调整' }}</button>
          </div>
          <p v-if="plan" class="ticket-hint">本页暂存 {{ marginName(plan.mode) }} {{ plan.leverage }}×，尚未提交。
            <button type="button" class="text-button" @click="leveragePlans.delete(leverageKey)">清除</button>
          </p>
          <p v-if="leverageError" class="ticket-hint" role="status">{{ leverageError }}</p>
          <fieldset class="hy-order-inputs" :disabled="!editable || !selectedCoin">
            <div class="hy-dual">
              <label class="field">订单类型
                <select v-model="type">
                  <option value="market">市价（IOC）</option>
                  <option value="limit">限价（GTC）</option>
                </select>
              </label>
              <label class="field">方向
                <select v-model="side">
                  <option value="buy">买入</option>
                  <option value="sell">卖出</option>
                </select>
              </label>
            </div>
            <label v-if="type === 'limit'" class="field">限价（USDC）
              <input v-model.trim="price" type="text" inputmode="decimal" maxlength="39" placeholder="输入委托价格" required />
            </label>
            <label class="field">
              数量<span v-if="selectedCoin" class="hy-visually-hidden">（{{ coin }}）</span>
              <input ref="quantityInput" v-model.trim="size" type="text" inputmode="decimal" maxlength="39"
                :placeholder="selectedCoin ? '输入 ' + coin + ' 数量' : '输入数量'" required />
            </label>
            <label class="hy-check"><input v-model="reduceOnly" type="checkbox" /> 只减仓</label>
            <p v-if="currentPosition" class="ticket-hint">
              当前{{ currentPosition.side === 'long' ? '多' : '空' }}仓 {{ currentPosition.size }} {{ currentPosition.coin }}
            </p>
            <button type="submit" class="btn primary" :disabled="!size || (type === 'limit' && !price)">预览订单</button>
          </fieldset>
        </form>
      </section>

      <section class="panel account-card hy-account" aria-labelledby="hy-account-heading">
        <header class="ledger-heading hy-panel-heading">
          <div class="section-title"><Coin aria-hidden="true" /><h2 id="hy-account-heading">Hyperliquid 账户</h2></div>
          <span v-if="accountMode" class="muted hy-account-mode">{{ accountMode }}</span>
        </header>
        <div v-if="target" class="hy-account-identity">
          <span class="hy-address" :title="target.address">{{ target.address }}</span>
          <span v-if="account">更新于 {{ formatTradeTime(account.asOf) }}</span>
        </div>
        <p v-if="accountError" class="notice error" role="status">{{ accountError }}</p>
        <dl v-if="account" class="hy-account-values">
          <template v-if="account.usdcBalance !== null">
            <div><dt>USDC 余额</dt><dd>{{ displayAmount(account.usdcBalance) }}</dd></div>
            <div v-if="account.usdcAvailable !== null"><dt>扣除维持保证金后可用 USDC</dt><dd>{{ displayAmount(account.usdcAvailable) }}</dd></div>
          </template>
          <template v-else>
            <div><dt>永续权益</dt><dd>{{ displayAmount(account.equity) }} <small>USDC</small></dd></div>
            <div><dt>可提余额</dt><dd>{{ displayAmount(account.withdrawable) }} <small>USDC</small></dd></div>
            <div><dt>已用保证金</dt><dd>{{ displayAmount(account.marginUsed) }} <small>USDC</small></dd></div>
          </template>
        </dl>
        <div v-if="target" class="hy-account-tabs">
          <nav class="trade-tabs" aria-label="Hyperliquid 账户明细">
            <button type="button" :aria-pressed="tab === 'positions'" @click="tab = 'positions'">持仓</button>
            <button type="button" :aria-pressed="tab === 'orders'" @click="tab = 'orders'">挂单</button>
            <button type="button" :aria-pressed="tab === 'fills'" @click="tab = 'fills'">最近成交</button>
          </nav>
        </div>
        <p v-if="!target" class="hy-empty">配置主钱包地址后可查看余额、持仓、挂单和成交。</p>
        <template v-else-if="tab === 'positions'">
          <div v-if="account?.positions.length" class="table-scroll">
            <table aria-label="Hyperliquid 当前持仓">
              <thead><tr><th>合约</th><th>方向</th><th class="numeric">数量</th><th class="numeric">开仓均价</th>
                <th class="numeric">浮动盈亏（USDC）</th><th class="numeric">预估强平价</th><th v-if="canTrade">操作</th></tr></thead>
              <tbody>
                <tr v-for="position in account.positions" :key="position.coin">
                  <td><strong>{{ position.coin }}</strong> <small>{{ marginName(position.mode) }} {{ position.leverage }}×</small></td>
                  <td><span class="direction" :class="position.side">{{ position.side === 'long' ? '多' : '空' }}</span></td>
                  <td class="numeric">{{ position.size }}</td>
                  <td class="numeric">{{ displayPrice(position.entryPrice) }}</td>
                  <td class="numeric pnl-cell" :class="pnlClass(position.unrealizedPnl)">{{ displayAmount(position.unrealizedPnl, true) }}</td>
                  <td class="numeric">{{ displayPrice(position.liquidationPrice) }}</td>
                  <td v-if="canTrade"><button class="text-button" type="button" :disabled="!editable || Boolean(accountError)"
                    @click="prepareClose(position)">平仓</button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="!accountError" class="hy-empty">{{ loadingAccount && !account ? '正在读取持仓…' : '暂无永续持仓' }}</p>
        </template>
        <template v-else-if="tab === 'orders'">
          <div v-if="account?.orders.length" class="table-scroll">
            <table aria-label="Hyperliquid 当前挂单">
              <thead><tr><th>合约</th><th>方向</th><th class="numeric">剩余 / 委托数量</th>
                <th class="numeric">委托价</th><th>委托时间</th><th v-if="canTrade">操作</th></tr></thead>
              <tbody>
                <tr v-for="order in account.orders" :key="order.orderId">
                  <td><strong>{{ order.coin }}</strong> <small v-if="order.reduceOnly">只减仓</small></td>
                  <td>{{ sideName(order.side) }}</td>
                  <td class="numeric">{{ displayPrice(order.size) }} / {{ displayPrice(order.originalSize) }}</td>
                  <td class="numeric">{{ displayPrice(order.price) }}</td>
                  <td class="time-cell">{{ formatTradeTime(order.time) }}</td>
                  <td v-if="canTrade"><button class="text-button" type="button" :disabled="busy || Boolean(accountError)"
                    @click="prepareCancel(order)">撤单</button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="!accountError" class="hy-empty">{{ loadingAccount && !account ? '正在读取挂单…' : '暂无永续挂单' }}</p>
        </template>
        <template v-else>
          <p v-if="fillsError" class="notice error" role="status">{{ fillsError }}</p>
          <div v-if="fills?.length" class="table-scroll">
            <table aria-label="Hyperliquid 最近成交">
              <thead><tr><th>合约</th><th>方向</th><th class="numeric">数量</th><th class="numeric">成交价</th>
                <th class="numeric">平仓盈亏（USDC）</th><th class="numeric">手续费</th><th>成交时间</th></tr></thead>
              <tbody>
                <tr v-for="fill in fills" :key="fill.id">
                  <td><strong>{{ fill.coin }}</strong></td>
                  <td>{{ sideName(fill.side) }}</td>
                  <td class="numeric">{{ displayPrice(fill.size) }}</td>
                  <td class="numeric">{{ displayPrice(fill.price) }}</td>
                  <td class="numeric pnl-cell" :class="pnlClass(fill.closedPnl)">{{ displayAmount(fill.closedPnl, true) }}</td>
                  <td class="numeric">{{ formatFee(Number(fill.fee)) }} <small>{{ fill.feeAsset }}</small></td>
                  <td class="time-cell">{{ formatTradeTime(fill.time) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="!fillsError" class="hy-empty">{{ loadingFills ? '正在读取成交…' : '暂无永续成交' }}</p>
        </template>
      </section>
    </div>
  </div>

  <WorkspaceDialog v-if="draft" title="确认 Hyperliquid 委托" @close="draft = undefined">
    <p class="dialog-description hy-address">{{ targetName(draft.network) }} · {{ draft.address }}</p>
    <dl class="hy-review">
      <div><dt>合约</dt><dd>{{ draft.coin }}-USD</dd></div>
      <div><dt>方向与数量</dt><dd>{{ sideName(draft.side) }} {{ draft.size }} {{ draft.coin }}<span v-if="draft.reduceOnly"> · 只减仓</span></dd></div>
      <div><dt>订单类型</dt><dd>{{ draft.type === 'market' ? '市价（IOC）' : '限价（GTC）' }}</dd></div>
      <div v-if="draft.type === 'market'"><dt>盘口参考价</dt><dd>{{ displayPrice(draft.referencePrice) }} USDC</dd></div>
      <div><dt>{{ draft.type === 'limit' ? '委托限价' : draft.side === 'buy' ? '最高买入价' : '最低卖出价' }}</dt>
        <dd>{{ displayPrice(draft.price) }} USDC</dd></div>
      <div><dt>参考名义金额</dt><dd>{{ displayAmount(draft.notional) }} USDC</dd></div>
      <div><dt>当前净仓位</dt><dd>{{ netPosition(draft.currentPosition, draft.coin) }}</dd></div>
      <div><dt>全额成交后预计</dt><dd>{{ netPosition(draft.projectedPosition, draft.coin) }}</dd></div>
    </dl>
    <p v-if="draft.type === 'market'" class="footnote">价格保护为盘口对手价的 0.5%，未即时成交的余量自动取消。</p>
    <div class="dialog-actions">
      <button type="button" class="btn" @click="draft = undefined">返回</button>
      <button type="button" class="btn primary" :disabled="!editable" @click="submitOrder">确认下单</button>
    </div>
  </WorkspaceDialog>

  <WorkspaceDialog v-if="cancelDraft" title="确认撤单" @close="cancelDraft = undefined">
    <p class="dialog-description hy-address">{{ targetName(cancelDraft.target.network) }} · {{ cancelDraft.target.address }}</p>
    <p class="dialog-description">
      {{ cancelDraft.order.coin }} · {{ sideName(cancelDraft.order.side) }} · 委托号 {{ cancelDraft.order.orderId }}
    </p>
    <div class="dialog-actions">
      <button type="button" class="btn" @click="cancelDraft = undefined">返回</button>
      <button type="button" class="btn primary" @click="submitCancel">确认撤单</button>
    </div>
  </WorkspaceDialog>

  <WorkspaceDialog v-if="leverageDraft" :title="leverageDraft.coin + ' 杠杆设置'" @close="leverageDraft = undefined">
    <p class="dialog-description hy-address">{{ targetName(leverageDraft.target.network) }} · {{ leverageDraft.target.address }}</p>
    <p class="dialog-description">该合约最高 {{ leverageDraft.maxLeverage }}×。{{ leverageDraft.previewOnly
      ? '仅在本页暂存。授权或解锁交易后，请再次确认调整，预设不会自动生效。' : '确认后将修改此账户的合约设置。' }}</p>
    <form @submit.prevent="saveLeverage">
      <div class="hy-dual">
        <label class="field">保证金模式
          <select v-model="leverageDraft.mode">
            <option v-if="!leverageDraft.isolatedOnly" value="cross">全仓</option>
            <option value="isolated">逐仓</option>
          </select>
        </label>
        <label class="field">杠杆倍数
          <input v-model="leverageDraft.leverage" type="number" min="1" :max="leverageDraft.maxLeverage" step="1" required />
        </label>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" @click="leverageDraft = undefined">返回</button>
        <button type="submit" class="btn primary" :disabled="!leverageDraft.previewOnly && !canTrade">{{ leverageDraft.previewOnly ? '暂存预设' : '保存杠杆' }}</button>
      </div>
    </form>
  </WorkspaceDialog>
</template>

<style scoped>
.hy-heading-actions, .hy-panel-heading, .hy-leverage, .hy-pending {
  display: flex;
  align-items: center;
  gap: 10px;
}
.hy-leverage, .hy-pending { justify-content: space-between; flex-wrap: wrap; }
.hy-setup, .hy-notice, .hy-pending { margin-bottom: 14px; }
.hy-notice.success { background: #e7f2eb; color: #245b41; }
.hy-desk { container: hy-desk / inline-size; }
.hy-grid { display: grid; gap: 16px; align-items: start; }
.hy-ticket, .hy-order-inputs { display: grid; gap: 13px; }
.hy-ticket { padding: 0 20px 20px; }
.hy-order-inputs { min-width: 0; margin: 0; padding: 0; border: 0; }
.hy-order-inputs:disabled select { opacity: 0.65; }
.hy-leverage { min-height: 30px; font-size: 13px; color: var(--muted); }
.hy-dual { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.hy-check { display: flex; align-items: center; gap: 7px; font-size: 13px; color: #38574a; }
.hy-check input { margin: 0; width: 15px; height: 15px; accent-color: var(--green); }
.hy-quotes, .hy-account-values {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  padding: 10px 12px;
  background: #f4f7f5;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.hy-quotes dt, .hy-account-values dt, .hy-review dt { color: var(--muted); font-size: 12px; }
.hy-quotes dd, .hy-account-values dd, .hy-review dd {
  margin-top: 4px;
  font-variant-numeric: tabular-nums;
  font-weight: 640;
  overflow-wrap: anywhere;
}
.hy-quotes dd { font-size: 13px; }
.hy-account-values { grid-template-columns: repeat(auto-fit, minmax(min(132px, 100%), 1fr)); margin: 0 20px 16px; }
.hy-account-values dd { font-size: 17px; }
.hy-account-values small { margin-inline-start: 2px; color: var(--muted); font-size: 10px; font-weight: 500; }
.hy-account-mode, .hy-account-identity { font-size: 12px; }
.hy-account-identity { display: flex; gap: 5px 14px; flex-wrap: wrap; padding: 0 20px 12px; color: var(--muted); }
.hy-address { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.hy-account-tabs { padding: 0 20px 12px; }
.hy-empty { padding: 18px 20px 24px; color: var(--muted); font-size: 13px; }
.hy-review { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.hy-review dd { font-size: 14px; }
.hy-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
@container hy-desk (min-width: 900px) {
  .hy-grid { grid-template-columns: minmax(0, 1fr) minmax(320px, 34%); grid-template-areas: "account order"; }
  .hy-order { grid-area: order; position: sticky; top: 16px; }
  .hy-account { grid-area: account; }
}
</style>
