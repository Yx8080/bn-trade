<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { DataAnalysis, Tickets } from '@element-plus/icons-vue'
import { getQuote, type BoundSession, type CopyConfig, type Environment } from '../futures'
import { subscribeMarketQuote } from '../market-stream'
import { useTradingAccount } from '../useTradingAccount'
import { useFuturesLeverage } from '../useFuturesLeverage'
import type { LeadPortfolio } from '../portfolios'
import { formatMarketPrice } from '../trades'
import { isAppLeverage, MIN_LEVERAGE } from '../../shared/leverage.js'
import MarketSymbolPicker from './MarketSymbolPicker.vue'
import OrderTicket from './OrderTicket.vue'
import AccountOverview from './AccountOverview.vue'
import PositionPnlEstimate from './PositionPnlEstimate.vue'
import CopyTrading from './CopyTrading.vue'

const props = defineProps<{
  environment: Environment
  session: BoundSession | null
  token: string
  entries: LeadPortfolio[]
  monitorEntries: LeadPortfolio[]
}>()
const futuresTab = defineModel<'copy' | 'manual'>('futuresTab', { required: true })
const copyDraft = defineModel<CopyConfig | null>('copyDraft', { required: true })
const emit = defineEmits<{ edit: [] }>()
const symbol = defineModel<string>('symbol', { required: true })
const price = ref('')
const markPrice = ref('')
const quoteSource = ref<Environment | ''>('')
const lastQuote = ref(0)
const lastTradeTime = ref(0)
const quoteError = ref('')
const loading = ref(false)
const refresh = ref(0)
const manual = computed(() => futuresTab.value === 'manual')
const manualVisited = ref(manual.value)
watch(manual, selected => { if (selected) manualVisited.value = true })
const pageVisible = ref(!document.hidden)
const activeSession = computed(() => props.session?.environment === props.environment && props.session.markets.includes('futures')
  ? props.session : null)
const orderTicket = useTemplateRef('orderTicket')
const orderPanel = useTemplateRef('orderPanel')
const orderHeading = useTemplateRef('orderHeading')
const pnlDraft = ref<{ entry: string; margin: string; leverage: number } | null>(null)
const needsQuote = computed(() => pageVisible.value && (manual.value || pnlDraft.value !== null))
const { info: leverageInfo, publicMaxLeverage, error: leverageError, loading: leverageLoading, refresh: refreshLeverage } =
  useFuturesLeverage(() => manual.value || pnlDraft.value ? symbol.value : '',
    () => activeSession.value, () => props.token, () => props.environment)
const currentLeverage = computed(() => leverageInfo.value?.leverage ?? undefined)
const symbolMaxLeverage = computed(() => leverageInfo.value?.symbolMaxLeverage ?? publicMaxLeverage.value)
const orderMaxLeverage = computed(() => leverageInfo.value?.maxLeverage ?? symbolMaxLeverage.value)

async function selectContract(pair: string) {
  symbol.value = pair
  futuresTab.value = 'manual'
  await nextTick()
  const panel = orderPanel.value
  if (!panel) return
  panel.scrollTop = 0
  const { top } = panel.getBoundingClientRect()
  if (top < 0 || top >= window.innerHeight) panel.scrollIntoView({ block: 'start' })
  orderHeading.value?.focus({ preventScroll: true })
}

function freshPrice() {
  return quoteSource.value === props.environment && lastTradeTime.value > 0
    && Math.abs(Date.now() - lastTradeTime.value) < 60_000 ? price.value : ''
}

function openPnl() {
  const defaults = manual.value ? orderTicket.value?.pnlDefaults() : undefined
  const leverage = defaults?.leverage ?? currentLeverage.value
  pnlDraft.value = {
    entry: defaults?.entry || freshPrice(),
    margin: defaults?.margin ?? '',
    leverage: leverage != null && isAppLeverage(leverage, symbolMaxLeverage.value) ? leverage : MIN_LEVERAGE,
  }
}

watch(symbol, () => { pnlDraft.value = null })
const { account, fetchedAt, loading: loadingAccount, error: accountError, live, fundingRevision, funds, refreshAccount } =
  useTradingAccount(() => 'futures', () => activeSession.value, () => props.token)
const orderQuoteTime = computed(() => Math.min(lastQuote.value, lastTradeTime.value))

const visibility = () => { pageVisible.value = !document.hidden }
onMounted(() => document.addEventListener('visibilitychange', visibility))
onUnmounted(() => document.removeEventListener('visibilitychange', visibility))

watch(
  [symbol, refresh, needsQuote, () => props.environment],
  ([pair, , active, selected], _, cleanUp) => {
    price.value = ''
    markPrice.value = ''
    lastQuote.value = 0
    lastTradeTime.value = 0
    quoteSource.value = ''
    quoteError.value = ''
    if (!active) return
    const stop = subscribeMarketQuote('futures', selected, pair, signal => getQuote(pair, signal, selected),
      quote => {
        price.value = quote.price
        markPrice.value = quote.mark
        lastQuote.value = quote.markTime
        lastTradeTime.value = quote.priceTime
        quoteSource.value = selected
        if (Date.now() - orderQuoteTime.value < 60_000) quoteError.value = ''
      },
      message => { quoteError.value = message },
      busy => { loading.value = busy },
    )
    cleanUp(stop)
  },
  { immediate: true },
)
</script>

<template>
  <div class="futures-desk">
    <div class="futures-grid">
      <section ref="orderPanel" class="panel futures-workspace">
        <header class="ledger-heading">
          <div class="section-title"><Tickets /><h2 ref="orderHeading" tabindex="-1">{{ manual ? '手动下单' : '跟单设置' }}</h2></div>
          <div class="order-heading-actions">
            <button type="button" class="btn small" aria-haspopup="dialog" @click="openPnl">
              <DataAnalysis aria-hidden="true" /> 盈亏试算
            </button>
            <span class="env live">实盘</span>
          </div>
        </header>
        <div role="region" aria-label="合约下单表单">
          <CopyTrading v-if="!manual" :entries="entries" :session="activeSession" :token="token"
            :funds="funds" v-model:draft="copyDraft" @edit="emit('edit')" @refresh="refreshAccount" />
          <OrderTicket
            v-if="manualVisited"
            v-show="manual"
            ref="orderTicket"
            :active="manual"
            market="futures"
            :environment="environment"
            :symbol="symbol"
            :price="price"
            :quote-time="orderQuoteTime"
            :quote-environment="quoteError ? '' : quoteSource"
            :session="activeSession"
            :token="token"
            :funds="funds"
            :positions="account?.positions ?? []"
            :current-leverage="currentLeverage"
            :max-leverage="orderMaxLeverage"
            :leverage-error="leverageError"
            :leverage-loading="leverageLoading"
            @refresh="refreshAccount"
            @refresh-leverage="refreshLeverage"
            @ordered="refreshAccount"
          >
            <template #market>
              <MarketSymbolPicker v-model="symbol" />
              <dl class="manual-quotes" :aria-label="symbol + ' 行情'" :aria-busy="loading">
                <div>
                  <dt>最新价格</dt>
                  <dd>{{ price ? formatMarketPrice(price) : '—' }} <small v-if="price">USDT</small></dd>
                </div>
                <div>
                  <dt>标记价格</dt>
                  <dd>{{ markPrice ? formatMarketPrice(markPrice) : '—' }} <small v-if="markPrice">USDT</small></dd>
                </div>
              </dl>
              <p v-if="quoteError" class="notice error" role="status">
                {{ quoteError }} <button class="text-button" type="button" @click="refresh++">重试</button>
              </p>
            </template>
          </OrderTicket>
        </div>
      </section>
      <AccountOverview
        class="futures-account"
        market="futures"
        :monitor-entries="monitorEntries"
        :session="activeSession"
        :token="token"
        :account="account"
        :loading="loadingAccount"
        :error="accountError"
        :fetched-at="fetchedAt"
        :live="live"
        :funding-revision="fundingRevision"
        :order-symbol="manual ? symbol : undefined"
        @select-contract="selectContract"
        @refresh="refreshAccount"
      />
    </div>
  </div>
  <PositionPnlEstimate
    v-if="pnlDraft"
    :symbol="symbol"
    :initial-entry="pnlDraft.entry"
    :initial-margin="pnlDraft.margin"
    :initial-leverage="pnlDraft.leverage"
    :max-leverage="symbolMaxLeverage"
    :latest-price="freshPrice()"
    @close="pnlDraft = null"
  />
</template>

<style scoped>
.futures-desk { container: futures-desk / inline-size; }
.futures-grid { display: grid; align-items: start; gap: 18px; }
.futures-workspace { scroll-margin-block-start: 16px; }
@container futures-desk (min-width: 1480px) {
  .futures-grid {
    grid-template-columns: minmax(0, 1fr) clamp(360px, 24%, 400px);
    grid-template-areas: "account order";
  }
  .futures-account { grid-area: account; }
  .futures-workspace {
    --order-gutter: 17px;
    grid-area: order;
    position: sticky;
    top: 16px;
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
  }
}
.manual-quotes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #f4f7f5;
}
.manual-quotes > div + div {
  padding-inline-start: 12px;
  border-inline-start: 1px solid var(--line);
}
.manual-quotes dt { color: var(--muted); font-size: 12px; }
.manual-quotes dd {
  margin-top: 4px;
  font-size: 18px;
  font-variant-numeric: tabular-nums;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.manual-quotes small { color: var(--muted); font-size: 11px; font-weight: 500; white-space: nowrap; }
</style>
