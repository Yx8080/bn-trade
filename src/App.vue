<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import {
  ArrowRight,
  Calendar,
  Close,
  Coin,
  DataAnalysis,
  DataLine,
  Document,
  Histogram,
  Stopwatch,
  TrendCharts,
  User,
} from '@element-plus/icons-vue'
import { getLocalSession, setUnauthorizedHandler, tradingEnvironment, type BoundSession, type CopyConfig } from './futures'
import { defaultLeadPortfolios, isBinancePortfolioId, okxLeadCode } from '../shared/lead-portfolios.js'
import { loadWatchlist, saveWatchlist, type LeadExchange, type LeadPortfolio } from './portfolios'
import { fetchMonitoredPortfolios, fundingAnomalyChange, fundingAnomalyLabel, saveMonitoredPortfolios, shanghaiDate,
  subscribeFundingAnomalies, type FundingAnomaly, type FundingAnomalyFeed } from './trades'
import { restorePreviousPending } from './components/pendingOrder'
import PortfolioMonitor from './components/PortfolioMonitor.vue'
import OkxLeadMonitor from './components/OkxLeadMonitor.vue'
import FundingMonitor from './components/FundingMonitor.vue'
import PriceMonitor from './components/PriceMonitor.vue'
import PaperFutures from './components/PaperFutures.vue'
import CopyPnl from './components/CopyPnl.vue'
import TradingDesk from './components/TradingDesk.vue'
import WatchlistEditor from './components/WatchlistEditor.vue'

const UserGuide = defineAsyncComponent(() => import('./components/UserGuide.vue'))
const nav = [
  { id: 'monitor', name: '带单监控', icon: DataAnalysis },
  { id: 'prices', name: '市场行情', icon: DataLine },
  { id: 'funding', name: '资金费率监控', icon: Coin },
  { id: 'futures', name: '合约交易', icon: TrendCharts },
  { id: 'paper', name: '合约模拟盘', icon: Stopwatch },
  { id: 'pnl', name: '盈亏情况', icon: Histogram },
  { id: 'guide', name: '操作文档', icon: Document },
] as const
type Section = (typeof nav)[number]['id']
const active = ref<Section>('monitor')
const monitorExchange = ref<LeadExchange>('binance')
const fundingView = ref<'rates' | 'anomalies'>('rates')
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
  fundingView.value = 'anomalies'
  active.value = 'funding'
  fundingNotification.value = undefined
}

watch(active, () => {
  document.documentElement.scrollTop = 0
})
const futuresSymbol = ref('BTCUSDT')
const futuresTab = ref<'copy' | 'manual'>('copy')
const copyDraft = ref<CopyConfig | null>(null)
watch(active, section => {
  if (section !== 'futures') futuresTab.value = 'copy'
})
function openQuote(symbol: string) {
  futuresSymbol.value = symbol
  futuresTab.value = 'manual'
  active.value = 'futures'
}
const activeName = computed(() => nav.find((item) => item.id === active.value)?.name)
const binding = shallowRef<{ session: BoundSession; token: string }>()
const session = computed(() => binding.value?.session ?? null)
const token = computed(() => binding.value?.token ?? '')
const accountNotice = ref('正在验证本地币安账户…')
const marketLabel = computed(() => session.value?.markets.map(market => market === 'futures' ? '合约' : '现货').join('、'))
const futuresAccess = computed(() => session.value?.markets.includes('futures'))
const scope = computed(() => session.value ? 'live:owner:' + session.value.id : 'guest')
watch(scope, (_, previous) => {
  if (previous !== 'guest') copyDraft.value = null
})
const entries = ref<LeadPortfolio[]>([])
const binanceEntries = computed(() => entries.value.filter(entry => isBinancePortfolioId(entry.id)))
const okxEntries = computed(() => entries.value.filter(entry => okxLeadCode(entry.id)))
const revision = ref(0)
const editorOpen = ref(false)
const editorExchange = ref<LeadExchange>('binance')
const editorEntries = computed(() => editorExchange.value === 'okx' ? okxEntries.value : binanceEntries.value)
const addingPortfolio = ref(false)
const savingPortfolios = ref(false)
const watchlistError = ref('')
function openEditor(add = false, exchange: LeadExchange = 'binance') {
  addingPortfolio.value = add
  editorExchange.value = exchange
  watchlistError.value = ''
  editorOpen.value = true
}
const storageNotice = ref('')
watch(
  [scope, () => session.value?.previousWorkspaceId],
  async (_, __, onCleanup) => {
    const local = loadWatchlist(scope.value, session.value?.previousWorkspaceId)
    entries.value = local
    editorOpen.value = false
    storageNotice.value = ''
    const current = new AbortController()
    const previousRevision = revision.value
    onCleanup(() => current.abort())
    try {
      const ids = await fetchMonitoredPortfolios(token.value, current.signal)
      if (!ids || current.signal.aborted || revision.value !== previousRevision) return
      if (ids.length === local.length && ids.every((id, index) => id === local[index].id)) return
      const names = new Map([...defaultLeadPortfolios, ...local].map(({ id, name }) => [id, name]))
      entries.value = ids.map(id => ({ id, name: names.get(id) ?? '' }))
      revision.value++
    } catch {
      // The browser's list remains available when the service cannot be reached.
    }
  },
  { immediate: true },
)
async function save(entriesToSave: LeadPortfolio[]) {
  if (savingPortfolios.value) return
  const owner = scope.value
  const exchange = editorExchange.value
  const names = new Map([...defaultLeadPortfolios, ...entries.value, ...entriesToSave].map(({ id, name }) => [id, name]))
  savingPortfolios.value = true
  watchlistError.value = ''
  try {
    const ids = await saveMonitoredPortfolios(entriesToSave.map(entry => entry.id), token.value || undefined, exchange)
    const combined = ids.map(id => ({ id, name: names.get(id) ?? '' }))
    const saved = saveWatchlist(owner, combined)
    if (scope.value !== owner) return
    entries.value = combined
    storageNotice.value = saved ? '' : '后台监控已更新，浏览器无法保存组合列表。'
    revision.value++
    editorOpen.value = false
  } catch (cause) {
    if (scope.value === owner) watchlistError.value = cause instanceof Error ? cause.message : '保存后台监控组合失败。'
  } finally {
    savingPortfolios.value = false
  }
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
const today = shanghaiDate(Date.now())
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
          <strong>{{ session ? 'UID ' + session.uid : '本地工作台' }}</strong>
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
          <span class="today">
            <Calendar />
            {{ today.replaceAll('-', '.') }}
          </span>
        </div>
      </header>
      <main class="main-content">
        <aside v-if="fundingNotification" class="notice warning funding-notification">
          <div role="status">
            <strong>{{ fundingNotification.event.symbol }} · {{ fundingAnomalyLabel(fundingNotification.event) }}</strong>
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
        <p v-if="storageNotice" class="notice warning" role="status">{{ storageNotice }}</p>
        <p v-if="accountNotice && (active === 'futures' || active === 'pnl')" class="notice warning" role="status">{{ accountNotice }}</p>
        <p v-if="session" class="mobile-account-status" role="status">UID {{ session.uid }} · 实盘 · 已验证{{ marketLabel }}访问</p>
        <p v-if="session && active === 'futures' && !futuresAccess" class="notice warning" role="status">
          本地密钥已通过现货验证，合约访问待验证。
        </p>
        <div v-show="active === 'monitor'">
          <div class="monitor-exchange" role="group" aria-label="带单交易所">
            <button type="button" :aria-pressed="monitorExchange === 'binance'" @click="monitorExchange = 'binance'">币安</button>
            <button type="button" :aria-pressed="monitorExchange === 'okx'" @click="monitorExchange = 'okx'">欧易 OKX</button>
          </div>
          <div v-show="monitorExchange === 'binance'">
            <PortfolioMonitor
              :key="scope + ':' + revision"
              :entries="binanceEntries"
              :visible="active === 'monitor' && monitorExchange === 'binance'"
              @edit="openEditor()"
              @quote="openQuote"
            />
          </div>
          <OkxLeadMonitor v-if="active === 'monitor' && monitorExchange === 'okx'" :key="scope + ':' + revision"
            :entries="okxEntries" @edit="openEditor(false, 'okx')" />
        </div>
        <PriceMonitor v-if="active === 'prices'" />
        <FundingMonitor v-if="active === 'funding'" v-model:view="fundingView"
          :anomalies="fundingAnomalies" :anomalies-offline="anomaliesOffline" />
        <TradingDesk
          v-if="active === 'futures'"
          :key="scope + ':' + (futuresAccess ? 'futures' : 'preview')"
          v-model:symbol="futuresSymbol"
          v-model:futures-tab="futuresTab"
          v-model:copy-draft="copyDraft"
          :entries="binanceEntries"
          :environment="tradingEnvironment"
          :session="session"
          :token="token"
          @edit="openEditor(true)"
        />
        <PaperFutures v-if="active === 'paper'" />
        <CopyPnl v-if="active === 'pnl'" :key="scope" :session="session" :token="token" :entries="binanceEntries" />
        <UserGuide v-if="active === 'guide'" />
      </main>
    </div>
    <WatchlistEditor
      v-if="editorOpen"
      :portfolios="editorEntries"
      :exchange="editorExchange"
      :adding="addingPortfolio"
      :saving="savingPortfolios"
      :save-error="watchlistError"
      @close="editorOpen = false"
      @save="save"
    />
  </div>
</template>

<style scoped>
.monitor-exchange { display: inline-flex; gap: 3px; padding: 3px; margin-bottom: 17px; border: 1px solid var(--line); border-radius: 8px; background: #eef2ee; }
.monitor-exchange button { border: 1px solid transparent; border-radius: 5px; padding: 6px 15px; background: none; color: var(--muted); font: inherit; font-size: 13px; font-weight: 620; }
.monitor-exchange button[aria-pressed='true'] { border-color: var(--line); background: white; color: var(--green); }
.funding-notification { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px; }
.funding-notification-actions { display: flex; align-items: center; gap: 7px; }
.mobile-account-status { display: none; }
@media (max-width: 820px) {
  .mobile-account-status { display: block; font-size: 12px; color: var(--muted); margin-bottom: 12px; }
}
</style>
