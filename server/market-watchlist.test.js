import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApiMiddleware } from './api.js'

async function withWorkbench(databaseFile, verify) {
  const api = createApiMiddleware({ env: { NO_PROXY: '*' }, databaseFile })
  const server = createServer((request, response) => api(request, response, () => response.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    await verify('http://127.0.0.1:' + server.address().port + '/api/monitor')
  } finally {
    await new Promise(resolve => server.close(resolve))
    await api.close()
  }
}

test('market filters, legacy imports, and watchlist edits survive a workbench restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-market-watchlist-'))
  const databaseFile = join(directory, 'orders.sqlite')
  t.after(async () => {
    await rm(databaseFile, { force: true })
    await rmdir(directory)
  })

  const localFetch = globalThis.fetch.bind(globalThis)
  const markets = [
    { symbol: 'BTCUSDT', contractType: 'PERPETUAL', underlyingType: 'COIN' },
    { symbol: 'AAPLUSDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' },
    { symbol: 'XAUUSDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'COMMODITY' },
    { symbol: 'SKHYNIXUSDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'KR_EQUITY' },
    { symbol: 'BTCUSDT_270326', contractType: 'NEXT_QUARTER', underlyingType: 'COIN' },
  ]
  const time = 1_800_000_000_000
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url.origin, 'https://fapi.binance.com')
    assert.equal(init.method, 'GET')
    if (url.pathname === '/fapi/v1/exchangeInfo') {
      return Response.json({ symbols: markets.map(row => ({ ...row, status: 'TRADING', quoteAsset: 'USDT' })) })
    }
    assert.equal(url.pathname, '/fapi/v2/ticker/price')
    return Response.json([{ symbol: 'AAPLUSDT', price: '265.50', time }])
  })

  async function watchlist(base, change, expected = 200) {
    const response = await localFetch(base + '/market-watchlist', change && {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
    })
    assert.equal(response.status, expected)
    return (await response.json()).entries
  }

  let beforeRestart
  await withWorkbench(databaseFile, async base => {
    const defaults = await watchlist(base)
    assert.deepEqual(defaults.filter(row => row.category === 'crypto').map(row => row.symbol),
      ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'HYPEUSDT'])
    assert.deepEqual(defaults.filter(row => row.category === 'stock').map(row => row.symbol),
      ['NVDAUSDT', 'ANTUSDT', 'SPCXUSDT', 'INTCUSDT', 'BNCUSDT', 'QQQUSDT', 'SPYUSDT'])
    const catalog = await (await localFetch(base + '/market-prices')).json()
    assert.deepEqual(catalog.markets.map(({ symbol, category }) => [symbol, category]),
      [['BTCUSDT', 'crypto'], ['AAPLUSDT', 'stock'], ['XAUUSDT', 'other'], ['SKHYNIXUSDT', 'other']])
    assert.deepEqual(catalog.markets[1].latest, { price: '265.50', time })

    const legacy = { action: 'import', symbols: ['BTCUSDT', 'LINKUSDT', 'LINKUSDT'] }
    const imported = await watchlist(base, legacy)
    assert.equal(imported.some(row => row.symbol === 'ETHUSDT'), false)
    assert.equal(imported.filter(row => row.symbol === 'LINKUSDT').length, 1)
    await watchlist(base, { action: 'add', symbol: 'BTCUSDT_270326' }, 400)
    await Promise.all([
      watchlist(base, { action: 'add', symbol: 'AAPLUSDT' }),
      watchlist(base, { action: 'add', symbol: 'XAUUSDT' }),
    ])
    await watchlist(base, { action: 'remove', symbol: 'LINKUSDT' })
    beforeRestart = await watchlist(base, legacy)
    assert.equal(beforeRestart.some(row => row.symbol === 'LINKUSDT'), false)
    assert.equal(beforeRestart.find(row => row.symbol === 'AAPLUSDT')?.category, 'stock')
    assert.equal(beforeRestart.find(row => row.symbol === 'XAUUSDT')?.category, 'other')
  })

  await withWorkbench(databaseFile, async base => {
    assert.deepEqual(await watchlist(base), beforeRestart)
    for (const { symbol } of beforeRestart) await watchlist(base, { action: 'remove', symbol })
  })
  await withWorkbench(databaseFile, async base => assert.deepEqual(await watchlist(base), []))
})
