import { binancePerpetual } from '../shared/lead-portfolios.js'
import { futuresBase } from '../worker/futures.js'
import { ApiError, apiErrorResponse, binanceRequest, jsonResponse } from '../worker/trading.js'
import { fetchHyperliquidInfo } from './hyperliquid-source.js'

export const marketCandlesPath = '/api/monitor/market-candles'
const hour = 3_600_000
const limit = 240
const cacheAge = 60_000

const validSymbol = {
  binance: binancePerpetual,
  okx: symbol => /^[\p{L}\p{N}]+-(?:USDT|USDC|USD)-SWAP$/u.test(symbol),
  hyperliquid: symbol => /^(?:[\p{L}\p{N}._-]+:)?[\p{L}\p{N}._-]+$/u.test(symbol),
}

export function consultationContract(source, symbol) {
  if (typeof source !== 'string' || !Object.hasOwn(validSymbol, source) || typeof symbol !== 'string' ||
      !symbol.length || symbol.length > 64 || !validSymbol[source](symbol)) {
    throw new ApiError(400, 'INVALID_MARKET_CONTRACT', '请选择交易所与有效的永续合约。')
  }
  return { source, symbol }
}

function candle(openAt, open, high, low, close, now) {
  const start = Number(openAt)
  const end = start + hour
  const [o, h, l, c] = [open, high, low, close].map(Number)
  if (!Number.isSafeInteger(start) || start <= 0 || start % hour || end > now ||
      ![o, h, l, c].every(value => Number.isFinite(value) && value > 0) || l > Math.min(o, c) || h < Math.max(o, c)) return
  return { start, end, open: o, high: h, low: l, close: c }
}

export function createMarketCandles(env, now = Date.now) {
  const cache = new Map()

  async function load({ source, symbol }, at) {
    if (source === 'binance') {
      const rows = await binanceRequest(env, futuresBase, '/fapi/v1/klines', { params: { symbol, interval: '1h', limit: limit + 1 } })
      if (Array.isArray(rows)) return rows.map(row => {
        if (Array.isArray(row) && Number(row[6]) === Number(row[0]) + hour - 1) return candle(...row.slice(0, 5), at)
      })
    } else if (source === 'okx') {
      const url = new URL('https://www.okx.com/api/v5/market/candles')
      url.search = new URLSearchParams({ instId: symbol, bar: '1H', limit: String(limit + 1) })
      const response = await (env.fetchOkx ?? fetch)(url, { redirect: 'error', signal: AbortSignal.timeout(8_000) })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error('OKX market data unavailable')
      }
      const data = await response.json()
      if (data?.code === '0' && Array.isArray(data.data)) return data.data.map(row => {
        if (Array.isArray(row) && row[8] === '1') return candle(...row.slice(0, 5), at)
      })
    } else {
      const rows = await fetchHyperliquidInfo(env.fetchHyperliquid ?? fetch, { type: 'candleSnapshot',
        req: { coin: symbol, interval: '1h', startTime: at - (limit + 1) * hour, endTime: at } })
      if (Array.isArray(rows)) return rows.map(row => {
        if (row?.s === symbol && row.i === '1h' && Number(row.T) === Number(row.t) + hour - 1) {
          return candle(row.t, row.o, row.h, row.l, row.c, at)
        }
      })
    }
    throw new Error('Invalid candle response')
  }

  function read(source, symbol) {
    const contract = consultationContract(source, symbol)
    const at = now()
    const key = source + ':' + symbol
    const current = cache.get(key)
    if (current && (current.pending || current.expiresAt > at)) return current.result
    const entry = { pending: true, expiresAt: at + cacheAge }
    cache.delete(key)
    cache.set(key, entry)
    if (cache.size > 100) cache.delete(cache.keys().next().value)
    entry.result = load(contract, at).then(rows => {
      const unique = new Map(rows.filter(Boolean).map(row => [row.start, row]))
      const candles = [...unique.values()].sort((a, b) => a.start - b.start).slice(-limit)
      return { ...contract, candles, checkedAt: at }
    }).catch(() => {
      if (cache.get(key) === entry) cache.delete(key)
      throw new ApiError(502, 'MARKET_CANDLES_UNAVAILABLE', '暂时无法读取该合约的公开 K 线。')
    }).finally(() => { entry.pending = false })
    return entry.result
  }

  async function handle(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    const query = new URL(request.url).searchParams
    try { return jsonResponse(await read(query.get('source'), query.get('symbol'))) }
    catch (error) { return apiErrorResponse(error) }
  }

  return { handle, read }
}
