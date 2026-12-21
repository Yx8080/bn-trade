import assert from 'node:assert/strict'
import test from 'node:test'
import { createMarketNews, marketNewsPath } from './market-news.js'

test('official news keeps publication time, validates links, and displays the last result if one source fails', async () => {
  let at = Date.UTC(2026, 11, 10)
  let okxOffline = false
  let requests = 0
  const publishedAt = at - 2_000
  const title = 'OKX adjusts BTC-USDT contract specifications'
  const article = { title, pTime: String(publishedAt), businessPTime: String(publishedAt - 5_000),
    url: 'https://www.okx.com/en/help/btc-contract-specifications', annType: 'announcements-trading-updates' }
  const binanceArticle = { title: '币安将下架 BTCUSDT 永续合约', releaseDate: publishedAt - 1_000, code: 'a'.repeat(32) }
  const fed = `<rss><channel><item><title>Federal Reserve &amp; FOMC</title>
    <link>https://www.federalreserve.gov/newsevents/pressreleases/monetary.htm</link>
    <pubDate>${new Date(publishedAt - 5_000).toUTCString()}</pubDate></item></channel></rss>`
  const handle = createMarketNews(async (url, init) => {
    requests++
    assert.equal(init.headers['Accept-Language'], 'zh-CN')
    assert.equal(init.headers['OK-ACCESS-KEY'], undefined)
    assert.equal(init.headers['X-MBX-APIKEY'], undefined)
    if (url.hostname === 'www.federalreserve.gov') return new Response(fed)
    if (url.hostname === 'www.binance.com') {
      assert.equal(init.headers.lang, 'zh-CN')
      return Response.json({ code: '000000', data: { catalogs: [
        { catalogId: 161, articles: [binanceArticle, { ...binanceArticle, code: '../promotion' }] },
        { catalogId: 93, articles: [{ ...binanceArticle, code: 'b'.repeat(32), title: '推广活动' }] },
      ] } })
    }
    if (okxOffline) return new Response(null, { status: 503 })
    return Response.json({ code: '0', data: [{ details: [article, article, { ...article, url: 'https://other.invalid' }] }] })
  }, () => at)
  const request = () => new Request('http://localhost' + marketNewsPath)
  const [first, concurrent] = await Promise.all([handle(request()), handle(request())])
  const data = await first.json()
  assert.deepEqual(await concurrent.json(), data)
  assert.equal(requests, 3)
  assert.deepEqual(data.items.map(item => [item.source, item.title, item.publishedAt]), [
    ['okx', title, publishedAt], ['binance', binanceArticle.title, binanceArticle.releaseDate],
    ['fed', 'Federal Reserve & FOMC', publishedAt - 5_000],
  ])
  assert.equal(data.items[1].category, '下架与合约调整')
  assert.equal(data.items[1].url, 'https://www.binance.com/zh-CN/support/announcement/detail/' + binanceArticle.code)

  at += 120_000
  okxOffline = true
  const recovered = await (await handle(request())).json()
  assert.equal(requests, 6)
  assert.deepEqual(recovered.items, data.items)
  assert.deepEqual(recovered.sources, [
    { source: 'binance', fetchedAt: at, failed: false }, { ...data.sources[1], failed: true },
    { source: 'fed', fetchedAt: at, failed: false },
  ])
  await handle(request())
  assert.equal(requests, 6)
})
