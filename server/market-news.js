import { jsonResponse } from '../worker/trading.js'

export const marketNewsPath = '/api/monitor/market-news'
const cacheAge = 2 * 60_000
const retryDelay = 30_000
const binanceCategories = {
  48: '上架与交易对',
  49: '币安动态',
  51: 'API 更新',
  157: '维护更新',
  161: '下架与合约调整',
}
const okxCategories = {
  'announcements-new-listings': '上架',
  'announcements-delistings': '下架与合约调整',
  'announcements-trading-updates': '交易更新',
  'announcements-system-maintenance': '系统维护',
}

function newsItem(title, link, publishedAt, category, host) {
  if (typeof title !== 'string' || typeof link !== 'string' || !Number.isSafeInteger(publishedAt) || publishedAt <= 0) return
  const normalized = title.trim()
  if (!normalized) return
  try {
    const url = new URL(link)
    if (url.protocol !== 'https:' || ![host, 'www.' + host].includes(url.hostname) || url.username || url.password || url.port) return
    return { title: normalized.slice(0, 360), url: url.href, publishedAt, category }
  } catch { return }
}

function readBinance(text) {
  const data = JSON.parse(text)
  const catalogs = data?.data?.catalogs
  if (data?.code !== '000000' || !Array.isArray(catalogs)) throw new Error('Invalid Binance announcement page')
  const sections = catalogs.filter(catalog => Object.hasOwn(binanceCategories, catalog?.catalogId) && Array.isArray(catalog.articles))
  if (!sections.length) throw new Error('Missing Binance announcement categories')
  return sections.flatMap(({ catalogId, articles }) => articles.flatMap(article => {
    if (typeof article?.code !== 'string' || !/^[a-f0-9]{32}$/i.test(article.code)) return []
    const link = 'https://www.binance.com/zh-CN/support/announcement/detail/' + article.code
    const item = newsItem(article.title, link, Number(article.releaseDate), binanceCategories[catalogId], 'binance.com')
    return item ? [item] : []
  }))
}

function readOkx(text) {
  const data = JSON.parse(text)
  const rows = data?.data?.[0]?.details
  if (data?.code !== '0' || !Array.isArray(rows)) throw new Error('Invalid OKX announcement page')
  return rows.map(row => newsItem(row?.title, row?.url, Number(row?.pTime),
    Object.hasOwn(okxCategories, row?.annType) ? okxCategories[row.annType] : '交易所公告', 'okx.com')).filter(Boolean)
}

const xmlEntities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" }
function rssText(item, field) {
  return item.match(new RegExp(`<${field}(?:\\s[^>]*)?>(.*?)</${field}>`, 's'))?.[1]?.trim()
    .replace(/^<!\[CDATA\[(.*?)\]\]>$/s, '$1').replace(/&(amp|lt|gt|quot|apos|#39);/g, entity => xmlEntities[entity])
}

function readFed(text) {
  if (!/<rss\b/i.test(text)) throw new Error('Invalid Federal Reserve feed')
  return [...text.matchAll(/<item\b[^>]*>(.*?)<\/item>/gs)].flatMap(([, item]) => {
    const record = newsItem(rssText(item, 'title'), rssText(item, 'link'),
      Date.parse(rssText(item, 'pubDate')), '货币政策', 'federalreserve.gov')
    return record ? [record] : []
  })
}

export function createMarketNews(fetchPublic, now = Date.now) {
  const feeds = [
    {
      source: 'binance',
      url: new URL('https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=10'),
      parse: readBinance, accept: 'application/json', headers: { lang: 'zh-CN' }, limit: 40,
    },
    { source: 'okx', url: new URL('https://www.okx.com/api/v5/support/announcements'), parse: readOkx, accept: 'application/json' },
    { source: 'fed', url: new URL('https://www.federalreserve.gov/feeds/press_monetary.xml'), parse: readFed, accept: 'application/rss+xml, application/xml' },
  ].map(feed => ({ ...feed, retryAt: 0, fetchedAt: null, items: [], failed: false, pending: undefined }))

  function refresh(feed) {
    if (feed.pending || now() < feed.retryAt) return feed.pending
    feed.pending = (async () => {
      try {
        const response = await fetchPublic(feed.url, { redirect: 'error', signal: AbortSignal.timeout(8_000),
          headers: { Accept: feed.accept, 'Accept-Language': 'zh-CN', ...feed.headers } })
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          throw new Error('News source unavailable')
        }
        const text = await response.text()
        if (text.length > 500_000) throw new Error('News response too large')
        const at = now()
        const unique = new Map(feed.parse(text).filter(item => item.publishedAt <= at)
          .map(item => [item.url, { ...item, source: feed.source }]))
        feed.items = [...unique.values()].sort((a, b) => b.publishedAt - a.publishedAt).slice(0, feed.limit ?? 20)
        feed.fetchedAt = at
        feed.failed = false
        feed.retryAt = at + cacheAge
      } catch {
        feed.failed = true
        feed.retryAt = now() + retryDelay
      }
    })().finally(() => { feed.pending = undefined })
    return feed.pending
  }

  async function read() {
    await Promise.all(feeds.map(refresh))
    return {
      items: feeds.flatMap(feed => feed.items).sort((a, b) => b.publishedAt - a.publishedAt),
      sources: feeds.map(({ source, fetchedAt, failed }) => ({ source, fetchedAt, failed })),
    }
  }

  async function handle(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    return jsonResponse(await read())
  }

  return Object.assign(handle, { read })
}
