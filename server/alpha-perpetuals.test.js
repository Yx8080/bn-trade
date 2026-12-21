import assert from 'node:assert/strict'
import test from 'node:test'
import { alphaPerpetualsPath, createAlphaPerpetuals } from './alpha-perpetuals.js'

const token = (id, symbol, fields) => ({
  alphaId: 'ALPHA_' + id, symbol, name: symbol, chainName: 'BSC', price: '0.12345',
  marketCap: '12500000.12', fdv: '999999999', percentChange24h: '-2.56', ...fields,
})
const perpetual = (baseAsset, quoteAsset = 'USDT', fields) => ({
  symbol: baseAsset + quoteAsset, baseAsset, quoteAsset, contractType: 'PERPETUAL',
  status: 'TRADING', underlyingSubType: ['Crypto', 'Alpha'], ...fields,
})

function fixture(tokens, usd, coin = []) {
  const responses = {
    '/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list': { code: '000000', data: tokens },
    '/bapi/defi/v1/public/alpha-trade/get-exchange-info': { code: '000000', data: {
      symbols: tokens.map(t => ({ baseAsset: t.alphaId, status: t.status ?? 'TRADING' })),
    } },
    '/fapi/v1/exchangeInfo': { symbols: usd },
    '/dapi/v1/exchangeInfo': { symbols: coin },
    '/fapi/v2/ticker/price': usd.map(m => ({ symbol: m.symbol, price: '0.125' })),
    '/dapi/v1/ticker/price': coin.map(m => ({ symbol: m.symbol, price: '0.118' })),
  }
  let at = 1_800_000_000_000
  const paths = []
  const handle = createAlphaPerpetuals({
    async fetchBinance(url, init) {
      assert.equal(init.method, 'GET')
      assert.equal(init.headers.has('X-MBX-APIKEY'), false)
      paths.push(url.pathname)
      const data = responses[url.pathname]
      return Response.json(data, { status: data ? 200 : 503 })
    },
  }, () => at)
  const read = (method = 'GET') => handle(new Request('http://localhost' + alphaPerpetualsPath, { method }))
  return { read, responses, paths, advance(ms) { at += ms } }
}

test('只合并交易中的 Alpha 币种与永续合约，市值和单币价格独立于各合约报价', async () => {
  const { read } = fixture([
    token(1, 'Test', { offline: true }), token(2, 'OLD', { status: 'DELISTED' }),
    token(3, 'STOCK'), token(4, 'HALT'), token(5, 'EXP'), token(6, 'NOFUTURES'),
  ], [
    perpetual('TEST'), perpetual('TEST', 'USDC'), perpetual('OLD'),
    perpetual('STOCK', 'USDT', { contractType: 'TRADIFI_PERPETUAL' }),
    perpetual('HALT', 'USDT', { status: 'SETTLING' }),
    perpetual('EXP', 'USDT', { contractType: 'NEXT_QUARTER' }),
  ], [
    { baseAsset: 'TEST', symbol: 'TESTUSD_PERP', quoteAsset: 'USD', contractType: 'PERPETUAL', contractStatus: 'TRADING' },
  ])
  const { rows } = await (await read()).json()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].symbol, 'Test')
  assert.equal(rows[0].marketCap, 12500000.12)
  assert.equal(rows[0].price, 0.12345)
  assert.equal(rows[0].change24h, -2.56)
  assert.deepEqual(rows[0].contracts, [
    { symbol: 'TESTUSDT', quoteAsset: 'USDT', price: 0.125 },
    { symbol: 'TESTUSDC', quoteAsset: 'USDC', price: 0.125 },
    { symbol: 'TESTUSD_PERP', quoteAsset: 'USD', price: 0.118 },
  ])
})

test('识别特殊合约代码、倍率和中文币名，不将同名项目或冲突记录混入行情', async () => {
  const untagged = base => perpetual(base, 'USDT', { underlyingSubType: ['Meme'] })
  const { read } = fixture([
    token(100, 'Broccoli'), token(98, 'BROCCOLI'), token(149, 'Mog', { price: '0.00000005418769' }),
    token(557, 'FUN'), token(1134, 'MEME'), token(272, 'PePe'), token(4, '我踏马来了'),
    token(5, 'A', { cexCoinName: 'A2' }), token(6, 'DUP'), token(7, 'DUP'),
    token(8, 'MICRO', { denomination: 1000 }),
  ], [
    ...['BROCCOLIF3B', '1000000MOG', 'SPORTFUN', 'MEME', '1000PEPE', 'A2'].map(untagged),
    perpetual('我踏马来了'), perpetual('DUP'), perpetual('1000MICRO'),
  ])
  const { rows } = await (await read()).json()
  assert.deepEqual(rows.map(row => [row.alphaId, row.contracts[0].symbol]), [
    ['ALPHA_100', 'BROCCOLIF3BUSDT'], ['ALPHA_149', '1000000MOGUSDT'], ['ALPHA_557', 'SPORTFUNUSDT'],
    ['ALPHA_4', '我踏马来了USDT'], ['ALPHA_5', 'A2USDT'], ['ALPHA_8', '1000MICROUSDT'],
  ])
  assert.equal(rows[1].price, 0.00000005418769)
})

test('缺失市值时不以 FDV 代替，合约报价和币本位接口失败时仍可查看 Alpha 行情', async () => {
  const { read, responses } = fixture([token(1, 'TEST', { marketCap: '', percentChange24h: '0' })], [perpetual('TEST')])
  responses['/fapi/v2/ticker/price'] = null
  responses['/dapi/v1/exchangeInfo'] = null
  const { rows, coinUnavailable } = await (await read()).json()
  assert.equal(coinUnavailable, true)
  assert.equal(rows[0].price, 0.12345)
  assert.equal(rows[0].marketCap, null)
  assert.equal(rows[0].change24h, 0)
  assert.equal(rows[0].contracts[0].price, null)
})

test('只接受 GET，合并并发请求，行情过期或源数据失败后可重新读取', async () => {
  const tokens = [token(1, 'TEST')]
  const { read, paths, advance, responses } = fixture(tokens, [perpetual('TEST')])
  assert.equal((await read('POST')).status, 405)
  assert.deepEqual(paths, [])
  const [left, right] = await Promise.all([read(), read()])
  assert.deepEqual(await left.json(), await right.json())
  await read()
  assert.equal(paths.length, 5)
  advance(15_000)
  const list = responses[paths.find(path => path.endsWith('/token/list'))]
  list.code = '123456'
  assert.equal((await read()).status, 502)
  list.code = '000000'
  tokens[0].marketCap = '6500000'
  assert.equal((await (await read()).json()).rows[0].marketCap, 6500000)
  assert.equal(paths.filter(path => path.endsWith('/get-exchange-info')).length, 1)
})
