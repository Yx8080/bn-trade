import assert from 'node:assert/strict'
import test from 'node:test'
import { DAY_MS, filterMarketNews } from '../src/trades.ts'

const now = Date.UTC(2026, 11, 16)
const items = [
  ['binance', '币安调整 BTCUSDT 永续合约'],
  ['okx', 'OKX updates BTC-USDT-SWAP'],
  ['binance', '币安调整 BTCDOMUSDT 永续合约'],
  ['fed', 'FOMC statement'],
  ['okx', '新增 NVDA/USDT 交易对'],
].map(([source, title], index) => ({ source, title, publishedAt: now - index * DAY_MS }))

test('全部公告按原顺序展示近 14 天的各来源资讯，不依赖关注列表', () => {
  const recent = Array.from({ length: 18 }, (_, i) => ({ ...items[0], publishedAt: now - i }))
  const expired = { ...items[0], publishedAt: now - 14 * DAY_MS - 1 }
  assert.deepEqual(filterMarketNews([...recent, ...items, expired], 'all', '', [], now), [...recent, ...items])
  assert.deepEqual(filterMarketNews(items, 'fed', '', [], now), [items[3]])
})

test('按币种或合约筛选标题，区分相近币种，并可叠加来源筛选', () => {
  for (const symbol of ['btc', 'BTCUSDT', 'BTC-USDT-SWAP']) {
    assert.deepEqual(filterMarketNews(items, 'all', symbol, [], now), items.slice(0, 2))
  }
  assert.deepEqual(filterMarketNews(items, 'okx', 'BTC', [], now), [items[1]])
  assert.deepEqual(filterMarketNews(items, 'all', 'xyz:NVDA', [], now), [items[4]])
})

test('关注列表仅匹配关注币种，清空列表不展示无关公告', () => {
  assert.deepEqual(filterMarketNews(items, 'watchlist', '', ['BTCUSDT', 'NVDA'], now), [items[0], items[1], items[4]])
  assert.deepEqual(filterMarketNews(items, 'watchlist', 'BTC', ['NVDA'], now), [])
  assert.deepEqual(filterMarketNews(items, 'watchlist', '', [], now), [])
})

test('实时推送可按合约、币种和来源过滤，欧易无需虚构发布时间', () => {
  const events = [
    { source: 'okx', title: 'ABC-USDT-SWAP 永续 · 上线时间', publishedAt: null, receivedAt: now },
    { source: 'binance', title: 'Binance Will Delist ABC', publishedAt: now - 200, receivedAt: now },
    { source: 'binance', title: 'ABCDUSDT · 合约状态更新', publishedAt: now - 500, receivedAt: now },
  ]
  assert.deepEqual(filterMarketNews(events, 'watchlist', '', ['ABCUSDT'], now), events.slice(0, 2))
  assert.deepEqual(filterMarketNews(events, 'okx', 'abc', [], now), [events[0]])
  assert.deepEqual(filterMarketNews(events, 'binance', 'ABC-USDT-SWAP', [], now), [events[1]])
})
