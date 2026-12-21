import assert from 'node:assert/strict'
import test from 'node:test'
import { createMarketCandles, marketCandlesPath } from './market-candles.js'

test('public candle sources omit unfinished and malformed candles, sort by start and reuse the same contract request', async t => {
  const hour = 3_600_000
  const start = Date.UTC(2026, 11, 10)
  const now = start + 2 * hour + 60_000
  const binanceRow = time => [time, '100', '110', '90', '105', '5', time + hour - 1]
  const fetchBinance = t.mock.fn(async (url, init) => {
    assert.equal(url.searchParams.get('symbol'), 'BTCUSDT')
    assert.equal(init.headers.has('X-MBX-APIKEY'), false)
    return Response.json([binanceRow(start + hour), binanceRow(start), binanceRow(start + 2 * hour), binanceRow(start - 5)])
  })
  const okxRow = (time, confirmed) => [String(time), '100', '110', '90', '105', '5', '5', '525', confirmed]
  const fetchOkx = async () => Response.json({ code: '0', data: [okxRow(start + hour, '0'), okxRow(start, '1')] })
  const fetchHyperliquid = async (_url, init) => {
    assert.equal(JSON.parse(init.body).req.coin, 'xyz:GOLD')
    const row = { s: 'xyz:GOLD', i: '1h', t: start, T: start + hour - 1, o: '100', h: '110', l: '90', c: '105' }
    return Response.json([row, { ...row, h: '80' }, { ...row, s: 'GOLD' }])
  }
  const market = createMarketCandles({ fetchBinance, fetchOkx, fetchHyperliquid }, () => now)
  const both = await Promise.all([market.read('binance', 'BTCUSDT'), market.read('binance', 'BTCUSDT')])
  assert.equal(fetchBinance.mock.callCount(), 1)
  assert.deepEqual(both[0], both[1])
  assert.deepEqual(both[0].candles.map(row => row.start), [start, start + hour])
  assert.equal((await market.read('okx', 'BTC-USDT-SWAP')).candles.length, 1)
  assert.equal((await market.read('hyperliquid', 'xyz:GOLD')).candles.length, 1)
  assert.equal((await market.handle(new Request('http://localhost' + marketCandlesPath + '?source=binance&symbol=BTC'))).status, 400)
})
