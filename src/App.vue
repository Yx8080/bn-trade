<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import {
  ArrowRight,
  Reading,
  Close,
  Coin,
  Compass,
  Timer,
  DataAnalysis,
  DataLine,
  Histogram,
  Lightning,
  Tickets,
  TrendCharts,
  User,
} from '@element-plus/icons-vue'
import { getLocalSession, setUnauthorizedHandler, tradingEnvironment, type BoundSession, type CopyConfig } from './futures'
import { useFundingLive } from './funding-live'
import type { HyperliquidNetwork } from './hyperliquid-trading'
import { defaultLeadPortfolios, isBinancePortfolioId, isLeadMailMode } from '../shared/lead-portfolios.js'
import { leadSourceNames, monitorPortfolios, readStoredWatchlist, saveWatchlist, type LeadPortfolio } from './portfolios'
import { fetchMonitoredPortfolios, fundingAnomalyChange, fundingAnomalyLabel, importMonitorNames, saveMonitoredPortfolios,
  subscribeFundingAnomalies, type FundingAnomaly, type FundingAnomalyFeed, type PaperCopyFocus, type SavedMonitorWatchlist } from './trades'
import { restorePreviousPending } from './components/pendingOrder'
import PortfolioMonitor from './components/PortfolioMonitor.vue'
import PaperCopy from './components/PaperCopy.vue'
import OpeningActivity from './components/OpeningActivity.vue'
import ExchangeClocks from './components/ExchangeClocks.vue'
import HyperliquidTrading from './components/HyperliquidTrading.vue'
import MarketConsultation from './components/MarketConsultation.vue'
import LiveNewsAlert from './components/LiveNewsAlert.vue'
import { useLiveNews } from './live-news'
import PriceMonitor from './components/PriceMonitor.vue'
import CopyPnl from './components/CopyPnl.vue'
import TradingDesk from './components/TradingDesk.vue'
import WatchlistEditor from './components/WatchlistEditor.vue'

const AlphaPerpetuals = defineAsyncComponent(() => import('./components/AlphaPerpetuals.vue'))
const FundingMonitor = defineAsyncComponent(() => import('./components/FundingMonitor.vue'))
const FundingArbitrage = defineAsyncComponent(() => import('./components/FundingArbitrage.vue'))

const nav = [
  { id: 'monitor', name: '带单监控', icon: DataAnalysis },
  { id: 'paper-copy', name: '策略验证', icon: Tickets },
  { id: 'openings', name: '持仓异动', icon: Lightning },
  { id: 'consultation', name: '市场资讯', icon: Reading },
  { id: 'prices', name: '市场行情', icon: DataLine },
  { id: 'alpha-perpetuals', name: 'Alpha 永续', icon: Compass },
  { id: 'funding', name: '资金费率监控', icon: Coin },
  { id: 'funding-arbitrage', name: '资金费套利', icon: Timer },
  { id: 'futures', name: '合约交易', icon: TrendCharts },
  { id: 'pnl', name: '盈亏情况', icon: Histogram },
] as const
type Section = (typeof nav)[number]['id']
const initialView = new URLSearchParams(location.search).get('view')
const active = ref<Section>(initialView === 'alpha-perpetuals' || initialView === 'consultation' || initialView === 'openings'
  ? initialView : initialView === 'adjustments' ? 'openings' : 'monitor')
const paperFocus = shallowRef<PaperCopyFocus>()
const newsSymbol = ref('')
const liveNews = useLiveNews()
const consultation = ref<InstanceType<typeof MarketConsultation>>()
function showAllNews() {
  openNews('')
  consultation.value?.resetFilters()
  document.documentElement.scrollTop = 0
}
function openPaperCopy(focus: PaperCopyFocus) {
  paperFocus.value = focus
  active.value = 'paper-copy'
}
function openNews(symbol: string) {
  newsSymbol.value = symbol
  active.value = 'consultation'
}
const fundingView = ref<'rates' | 'anomalies'>('rates')
const fundingPlatform = ref<FundingAnomaly['platform'] | 'all'>('all')
const fundingAnomalies = shallowRef<FundingAnomalyFeed>()
const anomaliesOffline = ref(false)
const fundingNotification = shallowRef<{ event: FundingAnomaly; more: number }>()
let lastAnomalyId: number | undefined
let unsubscribeAnomalies: (() => void) | undefined
onMounted(() => {
  unsubscribeAnomalies = subscribeFundingAnomalies(feed => {
    anomaliesOffline.value = !feed
    if (!feed) return
    fundingAnomalies.value = feed
    const newest = feed.events[0]?.id ?? 0
    if (lastAnomalyId !== undefined && newest > lastAnomalyId) {
      const seen = lastAnomalyId
      fundingNotification.value = { event: feed.events[0], more: feed.events.filter(event => event.id > seen).length - 1 }
    }
    lastAnomalyId = Math.max(lastAnomalyId ?? 0, newest)
  })
})
function openFundingAnomalies() {
  fundingPlatform.value = 'all'
  fundingView.value = 'anomalies'
  active.value = 'funding'
  fundingNotification.value = undefined
}

watch(active, section => {
  if (section !== 'paper-copy') paperFocus.value = undefined
  if (section !== 'consultation') newsSymbol.value = ''
  document.documentElement.scrollTop = 0
})
type TradingPlatform = 'binance' | 'hyperliquid'
const futuresPlatform = ref<TradingPlatform>('binance')
const futuresTabs = ref<Record<TradingPlatform, 'copy' | 'manual'>>({ binance: 'copy', hyperliquid: 'manual' })
const futuresSymbol = ref('BTCUSDT')
const copyDraft = ref<CopyConfig | null>(null)
const hyperliquidNetwork = ref<HyperliquidNetwork>()
const hyperliquidWallet = ref('')
const hyperliquidAccount = ref('')
const hyperliquidCoin = ref('BTC')
function openBinanceFutures(symbol?: string) {
  futuresPlatform.value = 'binance'
  if (symbol) futuresSymbol.value = symbol
  futuresTabs.value.binance = symbol ? 'manual' : 'copy'
  active.value = 'futures'
}
const activeName = computed(() => nav.find((item) => item.id === active.value)?.name)
const binding = shallowRef<{ session: BoundSession; token: string }>()
const session = computed(() => binding.value?.session ?? null)
const token = computed(() => binding.value?.token ?? '')
const accountNotice = ref('正在验证本地币安账户…')
const marketLabel = computed(() => session.value?.markets.map(market => market === 'futures' ? '合约' : '现货').join('、'))
const futuresAccess = computed(() => session.value?.markets.includes('futures'))
const liveFunding = useFundingLive(computed(() => futuresAccess.value ? token.value : ''))
function goToFundingLive() {
  active.value = 'funding-arbitrage'
}
const scope = computed(() => session.value ? 'live:owner:' + session.value.id : 'guest')
watch(scope, (_, previous) => {
  paperFocus.value = undefined
  if (previous !== 'guest') copyDraft.value = null
})
const entries = ref<LeadPortfolio[]>([])
const binanceEntries = computed(() => entries.value.filter(entry => isBinancePortfolioId(entry.id)))
const monitorEntries = computed(() => monitorPortfolios(entries.value))
const revision = ref(0)
const portfolioMonitor = ref<InstanceType<typeof PortfolioMonitor>>()
const editorOpen = ref(false)
const addingPortfolio = ref(false)
function openEditor(add = false) {
  addingPortfolio.value = add
  editorOpen.value = true
}
function viewMonitoredPortfolio(id: string) {
  editorOpen.value = false
  active.value = 'monitor'
  portfolioMonitor.value?.viewPortfolio(id)
}
watch(
  [scope, () => session.value?.previousWorkspaceId],
  async (_, __, onCleanup) => {
    const owner = scope.value
    const ownerToken = token.value
    const stored = readStoredWatchlist(owner, session.value?.previousWorkspaceId)
    entries.value = stored ?? defaultLeadPortfolios.map(portfolio => ({ ...portfolio }))
    editorOpen.value = false
    const current = new AbortController()
    const previousRevision = revision.value
    onCleanup(() => current.abort())
    const names = new Map([...defaultLeadPortfolios, ...(stored ?? [])].map(({ id, name }) => [id, name]))

    function apply({ portfolioIds, portfolioNames, portfolioMailModes }: SavedMonitorWatchlist) {
      if (!portfolioIds) return
      const list = portfolioIds.map(id => ({ id, name: portfolioNames[id] ?? names.get(id) ?? '', mailMode: portfolioMailModes[id] }))
      if (list.length !== entries.value.length || list.some(({ id, name, mailMode }, index) =>
        id !== entries.value[index].id || name !== entries.value[index].name || mailMode !== entries.value[index].mailMode)) {
        entries.value = list
        revision.value++
      }
      // Only cache authoritative names. Defaults in a new browser must not preempt legacy aliases from another browser.
      if (portfolioIds.every(id => Object.hasOwn(portfolioNames, id))) saveWatchlist(owner, list)
    }

    try {
      const saved = await fetchMonitoredPortfolios(ownerToken, current.signal)
      if (!saved.portfolioIds || current.signal.aborted || revision.value !== previousRevision) return
      apply(saved)
      const activeIds = new Set(saved.portfolioIds)
      const legacy = (stored ?? []).filter(({ id, name }) => activeIds.has(id) && name && name.length <= 80
        && !Object.hasOwn(saved.portfolioNames, id))
      if (!legacy.length) return
      const importingRevision = revision.value
      const merged = await importMonitorNames(Object.fromEntries(legacy.map(({ id, name }) => [id, name])), ownerToken, current.signal)
      if (!current.signal.aborted && revision.value === importingRevision) apply(merged)
    } catch {
      // The browser's list remains available when the service cannot be reached.
    }
  },
  { immediate: true },
)
async function save(entriesToSave: LeadPortfolio[]) {
  const owner = scope.value
  const names = Object.fromEntries(entriesToSave.map(({ id, name }) => [id, name]))
  const modes = Object.fromEntries(entriesToSave.flatMap(({ id, mailMode }) => isLeadMailMode(mailMode) ? [[id, mailMode]] : []))
  const saved = await saveMonitoredPortfolios(entriesToSave.map(entry => entry.id), token.value || undefined, 'all', names, modes)
  const combined = saved.portfolioIds.map(id => ({ id, name: saved.portfolioNames[id] ?? '', mailMode: saved.portfolioMailModes[id] }))
  saveWatchlist(owner, combined)
  if (scope.value === owner) {
    entries.value = combined
    revision.value++
  }
  return monitorPortfolios(combined)
}

let accountRequest: AbortController | undefined
let accountTimer: number | undefined
async function refreshLocalAccount() {
  if (accountRequest) return
  const current = new AbortController()
  accountRequest = current
  try {
    const local = await getLocalSession(current.signal)
    if (current.signal.aborted) return
    if (!local) {
      binding.value = undefined
      accountNotice.value = '在项目根目录的 .env 中填写 BINANCE_API_KEY 和 BINANCE_API_SECRET 后重启服务。'
      return
    }
    if (local.token !== token.value) {
      const { token: newToken, ...identity } = local
      restorePreviousPending(identity)
      binding.value = { session: identity, token: newToken }
    }
    accountNotice.value = ''
  } catch (cause) {
    if (current.signal.aborted) return
    if (session.value && session.value.expiresAt <= Date.now()) binding.value = undefined
    accountNotice.value = cause instanceof Error ? cause.message : '暂时无法读取本地币安账户。'
  } finally {
    accountRequest = undefined
  }
}
onMounted(() => {
  setUnauthorizedHandler(expired => {
    if (token.value !== expired) return
    binding.value = undefined
    accountNotice.value = '正在重新验证本地币安账户…'
    void refreshLocalAccount()
  })
  void refreshLocalAccount()
  accountTimer = window.setInterval(refreshLocalAccount, 30_000)
})
onUnmounted(() => {
  unsubscribeAnomalies?.()
  window.clearInterval(accountTimer)
  accountRequest?.abort()
  setUnauthorizedHandler()
})
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <b></b>
          <b></b>
          <b></b>
        </span>
        <span class="brand-name">
          <b>Trade</b>
          <span class="brand-light">Desk</span>
        </span>
      </div>
      <nav class="app-nav" aria-label="工作台导航">
        <button
          v-for="item in nav"
          :key="item.id"
          :class="{ selected: active === item.id }"
          :aria-current="active === item.id ? 'page' : undefined"
          @click="active = item.id"
        >
          <component :is="item.icon" />
          <span>{{ item.name }}</span>
        </button>
      </nav>
      <div class="identity">
        <span class="identity-avatar"><User /></span>
        <div>
          <strong>{{ session ? '币安 UID ' + session.uid : '本地工作台' }}</strong>
          <small>{{ session ? '实盘 · 已验证' + marketLabel : '公开数据' }}</small>
        </div>
      </div>
    </aside>
    <div class="main-shell">
      <header class="topbar">
        <div class="breadcrumb">
          <span>交易工作台</span>
          <ArrowRight />
          <strong>{{ activeName }}</strong>
        </div>
        <div class="topbar-tools">
          <ExchangeClocks />
        </div>
      </header>
      <main class="main-content">
        <aside v-if="active !== 'funding-arbitrage' && (liveFunding.urgent.length || liveFunding.active.length)"
          class="notice warning funding-notification" role="status">
          <strong v-if="liveFunding.urgent.length">资金费实盘有 {{ liveFunding.urgent.length }} 笔需立即核对币安持仓</strong>
          <strong v-else-if="liveFunding.continuous">资金费实盘 · {{ liveFunding.continuousLabel || '待指定合约' }} ·
            {{ !liveFunding.continuousLabel || liveFunding.continuous.limit?.pending || liveFunding.continuous.limit?.reached
              ? '持续任务已暂停新开仓' : liveFunding.continuous.selection === 'auto' ? '每个整点持续执行' : '按合约结算时间持续执行' }}
          </strong>
          <strong v-else>资金费实盘 · {{ liveFunding.active.length }} 个进行中的计划</strong>
          <button type="button" class="btn small" @click="goToFundingLive">查看实盘</button>
        </aside>
        <aside v-if="fundingNotification" class="notice warning funding-notification">
          <div role="status">
            <strong>{{ leadSourceNames[fundingNotification.event.platform] }} · {{ fundingNotification.event.symbol }} · {{ fundingAnomalyLabel(fundingNotification.event) }}</strong>
            <p>{{ fundingAnomalyChange(fundingNotification.event) }}
              <span v-if="fundingNotification.more"> · 另有 {{ fundingNotification.more }} 条异动</span>
            </p>
          </div>
          <div class="funding-notification-actions">
            <button type="button" class="btn small" @click="openFundingAnomalies">查看异动</button>
            <button type="button" class="icon-button" aria-label="关闭异动提醒" @click="fundingNotification = undefined">
              <Close aria-hidden="true" />
            </button>
          </div>
        </aside>
        <p v-if="accountNotice && active === 'pnl'" class="notice warning" role="status">{{ accountNotice }}</p>
        <p v-if="session && (active !== 'futures' || futuresPlatform === 'binance')" class="mobile-account-status" role="status">
          币安 UID {{ session.uid }} · 实盘 · 已验证{{ marketLabel }}访问
        </p>
        <div v-show="active === 'monitor'">
          <PortfolioMonitor
            ref="portfolioMonitor"
            :key="scope + ':' + revision"
            :entries="monitorEntries"
            :visible="active === 'monitor'"
            :session="futuresAccess ? session : null"
            :token="token"
            @manage="openEditor"
            @quote="openBinanceFutures"
          />
        </div>
        <PaperCopy v-if="active === 'paper-copy'" :key="scope" :entries="monitorEntries" :token="token"
          :focus="paperFocus" @manage="openEditor()" @clear-focus="paperFocus = undefined" @news="openNews" />
        <OpeningActivity v-if="active === 'openings'" :key="scope + ':' + revision" :entries="monitorEntries" :token="token"
          :initial-tab="initialView === 'openings' ? 'opening' : initialView === 'adjustments' ? 'adjustment' : undefined"
          @paper-copy="openPaperCopy" />
        <MarketConsultation v-if="active === 'consultation'" ref="consultation" :live="liveNews" :initial-symbol="newsSymbol" />
        <PriceMonitor v-if="active === 'prices'" />
        <AlphaPerpetuals v-if="active === 'alpha-perpetuals'" />
        <FundingArbitrage v-if="active === 'funding-arbitrage'" :key="scope" :live="liveFunding"
          :session="futuresAccess ? session : null" :token="futuresAccess ? token : ''" @positions="openBinanceFutures()" />
        <FundingMonitor v-if="active === 'funding'" v-model:view="fundingView" v-model:platform="fundingPlatform"
          :token="futuresAccess ? token : ''" :plan="liveFunding.continuous"
          :anomalies="fundingAnomalies" :anomalies-offline="anomaliesOffline" />
        <template v-if="active === 'futures'">
          <header class="page-heading futures-heading">
            <div>
              <h1>合约交易</h1>
              <p>{{ futuresPlatform === 'binance' ? 'USDT' : 'USDC' }} 本位永续合约</p>
            </div>
            <nav class="trade-tabs futures-platforms" aria-label="合约交易平台">
              <button type="button" :aria-pressed="futuresPlatform === 'binance'" @click="futuresPlatform = 'binance'">币安</button>
              <button type="button" :aria-pressed="futuresPlatform === 'hyperliquid'" @click="futuresPlatform = 'hyperliquid'">Hyperliquid</button>
            </nav>
            <nav class="trade-tabs futures-modes" aria-label="合约交易方式">
              <button type="button" :aria-pressed="futuresTabs[futuresPlatform] === 'copy'" @click="futuresTabs[futuresPlatform] = 'copy'">跟单交易</button>
              <button type="button" :aria-pressed="futuresTabs[futuresPlatform] === 'manual'" @click="futuresTabs[futuresPlatform] = 'manual'">手动交易</button>
            </nav>
          </header>
          <template v-if="futuresPlatform === 'binance'">
            <p v-if="accountNotice" class="notice warning" role="status">{{ accountNotice }}</p>
            <p v-if="session && !futuresAccess" class="notice warning" role="status">
              本地密钥已通过现货验证，合约访问待验证。
            </p>
            <TradingDesk
              :key="scope + ':' + (futuresAccess ? 'futures' : 'preview')"
              v-model:symbol="futuresSymbol"
              v-model:futures-tab="futuresTabs.binance"
              v-model:copy-draft="copyDraft"
              :entries="binanceEntries"
              :monitor-entries="monitorEntries"
              :environment="tradingEnvironment"
              :session="session"
              :token="token"
              @edit="openEditor(true)"
            />
          </template>
          <HyperliquidTrading
            v-else
            v-model:network="hyperliquidNetwork"
            v-model:wallet="hyperliquidWallet"
            v-model:account="hyperliquidAccount"
            v-model:coin="hyperliquidCoin"
            :trading-tab="futuresTabs.hyperliquid"
            :entries="monitorEntries"
          />
        </template>
        <CopyPnl v-if="active === 'pnl'" :key="scope" :session="session" :token="token" :entries="binanceEntries" />
      </main>
    </div>
    <LiveNewsAlert :live="liveNews" @all="showAllNews" />
    <WatchlistEditor
      v-if="editorOpen"
      :portfolios="monitorEntries"
      :adding="addingPortfolio"
      :persist="save"
      @close="editorOpen = false"
      @positions="viewMonitoredPortfolio"
    />
  </div>
</template>

<style scoped>
.funding-notification { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px; }
.funding-notification-actions { display: flex; align-items: center; gap: 7px; }
.mobile-account-status { display: none; }
@media (max-width: 820px) {
  .mobile-account-status { display: block; font-size: 12px; color: var(--muted); margin-bottom: 12px; }
}
</style>
