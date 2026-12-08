<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, useId, watch } from 'vue'
import { Close, Plus } from '@element-plus/icons-vue'
import { createTradePriceStream, type LatestTrade, type PriceStreamState } from '../price-stream'
import { fetchPriceMarkets, formatMarketPrice, formatTradeTime, isPriceSymbol, requestPriceWatchlist,
  TradeRequestError, type PriceMarket, type PriceWatchEntry, type PriceWatchlistChange } from '../trades'

const legacyStorageKey = 'bn-trade:price-watchlist:v1'
const filters = { all: '全部', crypto: '加密', stock: '美股' } as const
const suggestionsId = useId()
const stateLabels: Record<PriceStreamState, string> = {
  idle: '等待关注交易对', connecting: '连接行情中', live: 'WS 每秒更新', reconnecting: 'WS 重连中',
}

function readLegacySymbols() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(legacyStorageKey) ?? 'null')
    if (Array.isArray(saved)) return [...new Set(saved.filter(isPriceSymbol))]
  } catch {}
  return null
}

const watchlist = shallowRef<PriceWatchEntry[]>()
const categoryFilter = ref<keyof typeof filters>('all')
const catalog = shallowRef<Map<string, PriceMarket>>()
const prices = shallowRef(new Map<string, LatestTrade>())
const input = ref('')
const issue = ref('')
const catalogError = ref('')
const watchlistError = ref('')
const saving = ref(false)
const state = ref<PriceStreamState>('idle')
const symbols = computed(() => new Set(watchlist.value?.map(entry => entry.symbol)))
const activeSymbols = computed(() => [...symbols.value].filter(symbol => !catalog.value || catalog.value.has(symbol)))
const query = computed(() => {
  const value = input.value.trim().toUpperCase()
  return value === '英特尔' || value === '因特尔' ? 'INTC' : value
})
const suggestions = computed(() => {
  const search = query.value
  if (!search || !catalog.value) return []
  return [...catalog.value.values()].filter(market => market.symbol.includes(search) && !symbols.value.has(market.symbol))
    .sort((left, right) => Number(right.symbol.startsWith(search)) - Number(left.symbol.startsWith(search))
      || left.symbol.localeCompare(right.symbol)).slice(0, 12)
})
const rows = computed(() => (watchlist.value ?? []).map(({ symbol, category }) => {
  const market = catalog.value?.get(symbol)
  const latest = prices.value.get(symbol)
  const initial = market?.latest
  const quote = latest && latest.time >= (initial?.time ?? 0) ? latest : initial
  return { symbol, category: market?.category ?? category, quote, quoteAsset: market?.quoteAsset,
    tradedAt: quote ? formatTradeTime(quote.time) : '', unavailable: !!catalog.value && !market }
}).filter(row => categoryFilter.value === 'all' || row.category === categoryFilter.value))
const emptyMessage = computed(() => categoryFilter.value === 'all' ? '还没有关注的交易对'
  : `还没有关注的${filters[categoryFilter.value]}合约`)

let feed: ReturnType<typeof createTradePriceStream>
let catalogRequest: AbortController | undefined
let watchlistRequest: AbortController | undefined
let mounted = false

function receive(trades: LatestTrade[]) {
  const current = new Map(prices.value)
  for (const trade of trades) current.set(trade.symbol, trade)
  prices.value = current
}

async function loadCatalog() {
  if (!mounted || catalogRequest) return
  const current = new AbortController()
  catalogRequest = current
  catalogError.value = ''
  try {
    const markets = await fetchPriceMarkets(current.signal)
    if (!current.signal.aborted) catalog.value = new Map(markets.map(market => [market.symbol, market]))
  } catch {
    if (!current.signal.aborted) catalogError.value = '暂时无法读取交易对列表。'
  } finally { catalogRequest = undefined }
}

async function loadWatchlist() {
  if (!mounted || watchlistRequest) return
  const current = new AbortController()
  watchlistRequest = current
  watchlistError.value = ''
  const legacy = readLegacySymbols()
  try {
    const entries = await requestPriceWatchlist(legacy === null ? undefined : { action: 'import', symbols: legacy }, current.signal)
    if (current.signal.aborted) return
    watchlist.value = entries
    if (legacy !== null) {
      try { localStorage.removeItem(legacyStorageKey) } catch {}
    }
  } catch {
    if (!current.signal.aborted) watchlistError.value = '暂时无法读取关注列表。'
  } finally { watchlistRequest = undefined }
}

async function saveWatchlist(change: PriceWatchlistChange) {
  if (!watchlist.value || saving.value) return false
  saving.value = true
  issue.value = ''
  try {
    const entries = await requestPriceWatchlist(change)
    if (mounted) watchlist.value = entries
    return mounted
  } catch (error) {
    if (mounted) issue.value = error instanceof TradeRequestError ? error.message : '无法确认关注列表已保存，请重试。'
    return false
  } finally { saving.value = false }
}

async function addSymbol() {
  const market = catalog.value?.get(query.value) ?? catalog.value?.get(query.value + 'USDT')
  if (!market) { issue.value = '请输入正在交易的 U 本位永续交易对。'; return }
  if (symbols.value.has(market.symbol)) { issue.value = '已关注 ' + market.symbol; return }
  if (!await saveWatchlist({ action: 'add', symbol: market.symbol })) return
  input.value = ''
  if (categoryFilter.value !== market.category) categoryFilter.value = 'all'
}

async function removeSymbol(symbol: string) {
  if (!await saveWatchlist({ action: 'remove', symbol })) return
  const current = new Map(prices.value)
  current.delete(symbol)
  prices.value = current
}

watch(activeSymbols, value => feed?.update(value))
onMounted(() => {
  mounted = true
  feed = createTradePriceStream(receive, next => {
    if (state.value === 'reconnecting' && next === 'live') void loadCatalog()
    state.value = next
  })
  feed.update(activeSymbols.value)
  void loadCatalog()
  void loadWatchlist()
})
onUnmounted(() => {
  mounted = false
  catalogRequest?.abort()
  watchlistRequest?.abort()
  feed?.close()
})
</script>

<template>
  <header class="page-heading">
    <div>
      <h1>市场行情</h1>
      <p>币安 U 本位永续合约</p>
    </div>
    <span class="status price-state" :class="{ active: state === 'live' }" role="status">
      <i aria-hidden="true"></i>{{ stateLabels[state] }}
    </span>
  </header>
  <section class="panel ledger-card" aria-label="关注的交易对">
    <div class="price-toolbar">
      <form class="price-search" @submit.prevent="addSymbol">
        <label class="field">
          <span>交易对</span>
          <input v-model="input" :list="suggestionsId" type="search" required autocomplete="off" spellcheck="false"
            :readonly="saving" :placeholder="categoryFilter === 'stock' ? '例如 NVDA 或英特尔' : '例如 SOL 或 SOLUSDT'"
            @input="issue = ''" />
        </label>
        <datalist :id="suggestionsId">
          <option v-for="market in suggestions" :key="market.symbol" :value="market.symbol" />
        </datalist>
        <button class="btn primary" type="submit" :disabled="!input.trim() || !catalog || !watchlist || saving">
          <Plus aria-hidden="true" /> {{ saving ? '保存中…' : '添加关注' }}
        </button>
      </form>
      <nav class="trade-tabs price-filters" aria-label="行情分类">
        <button v-for="(label, key) in filters" :key="key" type="button" :aria-pressed="categoryFilter === key"
          @click="categoryFilter = key">{{ label }}</button>
      </nav>
    </div>
    <p v-if="issue" class="notice error" role="alert">{{ issue }}</p>
    <p v-if="watchlistError" class="notice warning" role="status">
      {{ watchlistError }} <button class="text-button" type="button" @click="loadWatchlist">重试关注列表</button>
    </p>
    <p v-if="catalogError" class="notice warning" role="status">
      {{ catalogError }} <button class="text-button" type="button" @click="loadCatalog">重试行情</button>
    </p>
    <div v-if="rows.length" class="table-scroll" tabindex="0" role="region" aria-label="最新成交价格表">
      <table>
        <thead>
          <tr>
            <th scope="col">交易对</th>
            <th scope="col" class="numeric">最新成交价</th>
            <th scope="col">最近成交（UTC+8）</th>
            <th scope="col" class="numeric">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.symbol">
            <td>
              <strong>{{ row.symbol }}</strong>
              <small v-if="categoryFilter === 'all' && row.category" class="price-category">
                {{ row.category === 'other' ? '其他' : filters[row.category] }}
              </small>
            </td>
            <td class="numeric price-cell">
              <template v-if="row.quote">
                {{ formatMarketPrice(row.quote.price) }} <small v-if="row.quoteAsset">{{ row.quoteAsset }}</small>
              </template>
              <span v-else class="muted">{{ row.unavailable ? '当前不可交易' : '等待成交' }}</span>
            </td>
            <td class="time-cell">
              <template v-if="row.tradedAt">
                <span class="trade-date">{{ row.tradedAt.slice(0, 10) }}</span> {{ row.tradedAt.slice(11) }}
              </template>
              <template v-else>—</template>
            </td>
            <td class="numeric">
              <button class="icon-button" type="button" :aria-label="'取消关注 ' + row.symbol" :disabled="saving"
                :title="'取消关注 ' + row.symbol" @click="removeSymbol(row.symbol)"><Close aria-hidden="true" /></button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="watchlist" class="empty-state">
      <strong>{{ emptyMessage }}</strong>
      <p>添加交易对后即可查看最新成交价。</p>
    </div>
    <div v-else-if="!watchlistError" class="empty-state" role="status">正在读取关注列表…</div>
  </section>
</template>

<style scoped>
.price-state { flex: 0 0 auto; white-space: nowrap; }
.price-state i { width: 6px; height: 6px; border-radius: 50%; }
.price-toolbar { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 14px; padding: 16px 22px; }
.price-search { display: flex; align-items: flex-end; flex: 0 1 375px; gap: 10px; min-width: 0; }
.price-search .field { flex: 1 1 260px; min-width: 0; }
.price-search .btn { flex: 0 0 auto; white-space: nowrap; }
.price-filters { flex: 0 0 auto; margin: 0; }
.price-category { display: block; margin-top: 2px; color: var(--muted); font-size: 11px; }
.price-cell { font-weight: 650; }
.price-cell small { margin-left: 4px; font-weight: 500; }
.table-scroll:focus-visible { outline: 2px solid #71af9a; outline-offset: -2px; }
@media (max-width: 570px) {
  .price-toolbar { padding-inline: 13px; }
  .price-search .btn { padding-inline: 10px; }
  th, td { padding-inline: 9px; }
  .trade-date { display: block; font-size: 11px; }
}
</style>
