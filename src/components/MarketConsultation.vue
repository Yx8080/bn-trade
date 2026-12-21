<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { ArrowRight, Bell, Lightning, Message, Refresh } from '@element-plus/icons-vue'
import { channelNames, channelStates, newsTime, type LiveNews } from '../live-news'
import { fetchMarketNews, filterMarketNews, formatTradeTime, requestPriceWatchlist,
  type MarketNews, type MarketNewsScope } from '../trades'

const props = defineProps<{ initialSymbol?: string; live: LiveNews }>()
const feed = props.live.feed
const news = shallowRef<MarketNews>()
const loading = ref(false)
const error = ref('')
const watchedSymbols = shallowRef<string[]>()
const watchlistError = ref(false)
const symbol = ref(props.initialSymbol ?? '')
const scope = ref<MarketNewsScope>('all')
const sourceLabels = { binance: '币安', okx: '欧易', fed: '美联储' }
const announcements = computed(() => filterMarketNews(news.value?.items ?? [], scope.value, symbol.value, watchedSymbols.value ?? []))
const flashes = computed(() => filterMarketNews(feed.items, scope.value, symbol.value, watchedSymbols.value ?? []))
const expanded = ref(false)
function resetFilters() {
  scope.value = 'all'
  symbol.value = ''
  expanded.value = false
}
defineExpose({ resetFilters })

const controller = new AbortController()
let timer: number
async function refreshWatchlist() {
  watchlistError.value = false
  try {
    const entries = await requestPriceWatchlist(undefined, controller.signal)
    watchedSymbols.value = entries.map(row => row.symbol)
  } catch {
    if (!controller.signal.aborted) watchlistError.value = true
  }
}

async function refresh() {
  if (loading.value || document.hidden) return
  loading.value = true
  if (watchlistError.value) void refreshWatchlist()
  try {
    news.value = await fetchMarketNews(controller.signal)
    error.value = ''
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取市场资讯。'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void refresh()
  void refreshWatchlist()
  timer = window.setInterval(refresh, 120_000)
  document.addEventListener('visibilitychange', refresh)
})
onUnmounted(() => {
  controller.abort()
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
})
</script>

<template>
  <header class="page-heading">
    <div>
      <h1 id="market-news">市场资讯</h1>
      <p>交易所实时推送 · 近 14 天公开公告 · 北京时间</p>
    </div>
    <div class="alert-settings">
      <button type="button" class="btn" :aria-pressed="feed.desktop" title="工作台切到后台时显示快讯" @click="live.toggleDesktop">
        <Bell aria-hidden="true" />桌面通知{{ feed.desktop ? '已开' : '已关' }}
      </button>
      <button type="button" class="btn" :disabled="feed.mail == null || feed.savingMail || feed.connection !== 'live'"
        :aria-pressed="!!feed.mail" title="所有新快讯将发送至工作台已配置的收件邮箱" @click="live.toggleMail">
        <Message aria-hidden="true" />快讯邮件{{ feed.mail == null ? '未配置' : feed.mail ? '已开' : '已关' }}
      </button>
    </div>
  </header>

  <section class="panel news-panel" aria-labelledby="market-news">
    <div class="news-filters">
      <label class="field">资讯范围
        <select v-model="scope">
          <option value="all">全部资讯</option>
          <option value="watchlist">关注列表</option>
          <option value="binance">币安</option>
          <option value="okx">欧易</option>
          <option value="fed">美联储公告</option>
        </select>
      </label>
      <label class="field">筛选币种或合约
        <input v-model.trim="symbol" type="search" list="news-symbols" placeholder="如 BTC">
      </label>
      <datalist id="news-symbols">
        <option v-for="ticker in watchedSymbols" :key="ticker" :value="ticker" />
      </datalist>
      <button v-if="symbol" type="button" class="text-button" @click="symbol = ''">清除币种</button>
    </div>
    <p v-if="feed.error" class="notice warning" role="status">{{ feed.error }}</p>
    <p v-if="feed.mailFailed" class="notice warning" role="status">最近一次快讯邮件发送失败，请检查邮件服务。</p>
    <p v-if="!feed.persistent" class="notice warning" role="status">快讯暂时无法写入本地记录。</p>
    <p v-if="scope === 'watchlist' && watchlistError" class="notice warning" role="status">暂时无法读取关注列表。</p>
    <p v-else-if="scope === 'watchlist' && !watchedSymbols" class="muted" role="status">正在读取关注列表…</p>
    <p v-else-if="scope === 'watchlist' && !watchedSymbols?.length" class="muted" role="status">关注列表为空，可在「市场行情」添加币种。</p>
    <section v-if="scope !== 'fed'" class="live-section" aria-labelledby="news-feed">
      <div class="feed-header">
        <h2 id="news-feed"><Lightning aria-hidden="true" />实时快讯</h2>
        <div class="feed-status" role="status">
          <span v-if="feed.connection !== 'live'">{{ feed.connection === 'connecting' ? '正在连接工作台' : '工作台连接中断，正在重连' }}</span>
          <template v-else>
            <span v-for="(name, key) in channelNames" :key="key" :class="{ online: feed.channels[key] === 'live' }">
              {{ name }} · {{ channelStates[feed.channels[key]] }}
            </span>
          </template>
        </div>
      </div>
      <ul v-if="flashes.length" class="flash-list">
        <li v-for="item in flashes.slice(0, expanded ? flashes.length : 5)" :key="item.id">
          <button type="button" class="flash" @click="live.show(item)">
            <time :title="'收到于 ' + newsTime(item.receivedAt)">{{ newsTime(item.receivedAt) }}</time>
            <span class="origin">{{ sourceLabels[item.source] }} · {{ item.category }}</span>
            <span class="flash-copy"><strong>{{ item.title }}</strong><span v-if="item.body">{{ item.body }}</span></span>
            <ArrowRight aria-hidden="true" />
          </button>
        </li>
      </ul>
      <p v-else class="waiting muted">{{ symbol || scope !== 'all' ? '暂无符合筛选条件的快讯。' : '新公告和交易规则变化将在这里显示。' }}</p>
      <button v-if="flashes.length > 5" type="button" class="text-button" @click="expanded = !expanded">
        {{ expanded ? '收起快讯' : '查看全部 ' + flashes.length + ' 条快讯' }}
      </button>
    </section>
    <div class="archive-heading">
      <h2>公开公告</h2>
      <span class="muted">每 2 分钟刷新</span>
      <button type="button" class="btn small" :disabled="loading" @click="refresh"><Refresh aria-hidden="true" />刷新公告</button>
    </div>
    <div v-if="news?.sources.length" class="news-sources muted" aria-label="资讯更新时间">
      <span v-for="item in news.sources" :key="item.source">
        {{ sourceLabels[item.source] }}
        {{ item.fetchedAt != null ? formatTradeTime(item.fetchedAt).slice(5) : '暂未同步' }}
        <template v-if="item.failed && item.fetchedAt != null"> · 同步失败，显示上次记录</template>
      </span>
    </div>
    <p v-if="error" class="notice warning" role="status">{{ error }}</p>
    <p v-else-if="!news && loading" class="muted" role="status">正在读取公开资讯…</p>
    <p v-else-if="news && !announcements.length" class="muted" role="status">当前范围暂无匹配的公告。</p>
    <ul v-if="announcements.length" class="news-list">
      <li v-for="item in announcements" :key="item.url">
        <time>{{ formatTradeTime(item.publishedAt).slice(5, 16) }}</time>
        <span>{{ sourceLabels[item.source] }}</span>
        <a :href="item.url" target="_blank" rel="noopener noreferrer">{{ item.title }}</a>
        <span class="category">{{ item.category }}</span>
      </li>
    </ul>
    <footer class="muted">
      币种按公告标题匹配 ·
      <a href="https://www.binance.com/zh-CN/support/announcement" target="_blank" rel="noopener noreferrer">币安公告中心</a> ·
      <a href="https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm" target="_blank" rel="noopener noreferrer">FOMC 日历</a> ·
      <a href="https://www.bls.gov/schedule/news_release/cpi.htm" target="_blank" rel="noopener noreferrer">CPI 日历</a>
    </footer>
  </section>
</template>

<style scoped>
.news-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 18px 22px; font-size: 13px; }
.alert-settings, .feed-header, .feed-status, .archive-heading, h2 { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.alert-settings button[aria-pressed="true"] { border-color: #8fbbaa; background: #e9f7ef; color: var(--green); }
.feed-header { justify-content: space-between; gap: 10px 20px; }
.live-section { border-block: 1px solid var(--line); padding: 16px 0; }
.live-section h2 svg { color: var(--green); }
.feed-status { font-size: 12px; gap: 8px 18px; color: #97531c; }
.feed-status span { display: inline-flex; align-items: center; gap: 6px; }
.feed-status span::before { content: ''; background: #c5812f; border-radius: 50%; width: 7px; height: 7px; }
.feed-status .online { color: var(--green); }
.feed-status .online::before { background: #199468; }
.waiting { margin-top: 12px; }
.flash-list { list-style: none; padding: 0; margin: 10px 0 0; }
.flash-list li + li { border-top: 1px solid var(--line); }
.flash { display: grid; grid-template-columns: 133px 136px minmax(0, 1fr) auto; gap: 7px 14px; align-items: baseline;
  width: 100%; padding: 12px 4px; text-align: left; border: none; background: none; line-height: 1.5; }
.flash:hover { background: #f4faf7; }
.flash time, .flash svg, .flash-copy > span { color: var(--muted); font-size: 12px; }
.flash time { font-variant-numeric: tabular-nums; }
.origin { color: var(--green); font-weight: 600; }
.flash-copy { display: grid; gap: 4px; overflow-wrap: anywhere; font-size: 14px; }
.flash-copy > span { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.flash svg { align-self: center; width: 15px; }
.archive-heading { gap: 10px; font-size: 12px; }
.archive-heading button { margin-left: auto; }
@media (max-width: 1060px) {
  .page-heading { align-items: flex-start; flex-direction: column; }
  .flash { grid-template-columns: auto minmax(0, 1fr) auto; }
  .flash-copy { grid-column: 1 / -1; grid-row: 2; }
}
.news-filters, .news-sources { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: flex-end; }
.news-filters select { min-width: 124px; }
.news-filters button { min-height: 39px; }
.news-sources, footer { font-size: 12px; line-height: 1.6; }
.news-list { list-style: none; padding: 0; margin: 0; border-top: 1px solid var(--line); }
.news-list li {
  display: grid; grid-template-columns: 96px 48px minmax(0, 1fr) auto; gap: 5px 16px; align-items: baseline;
  border-bottom: 1px solid var(--line); padding: 14px 0; line-height: 1.55;
}
.news-list time, .category { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
a { color: var(--green); text-underline-offset: 3px; }
.news-list a { font-size: 14px; font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
.news-list a:hover { text-decoration: underline; }
@media (max-width: 720px) {
  .news-panel { padding: 14px; }
  .news-list li { grid-template-columns: auto auto 1fr; column-gap: 10px; }
  .news-list a { grid-column: 1 / -1; grid-row: 2; }
  .category { text-align: right; }
  .news-filters .field { flex: 1 1 120px; }
}
</style>
