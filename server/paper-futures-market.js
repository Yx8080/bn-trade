import { ApiError } from '../worker/trading.js'
import { paperIntervals } from './paper-futures-engine.js'

const base = 'https://fapi.binance.com'
const positive = number => Number.isFinite(number) && number > 0

function marketError() {
  return new ApiError(502, 'PAPER_MARKET_UNAVAILABLE', '暂时无法读取币安公开行情，请稍后重试。')
}

export function createPaperFuturesMarket(fetchBinance, lifecycle, now) {
  async function get(path, params = {}) {
    const url = new URL('/fapi/v1/' + path, base)
    url.search = new URLSearchParams(params).toString()
    try {
      const response = await fetchBinance(url, {
        method: 'GET', redirect: 'error',
        signal: AbortSignal.any([lifecycle, AbortSignal.timeout(8000)]),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw marketError()
      }
      return await response.json()
    } catch {
      throw marketError()
    }
  }

  async function contract(symbol) {
    const data = await get('exchangeInfo')
    if (!Array.isArray(data?.symbols)) throw marketError()
    const market = data.symbols.find(row => row.symbol === symbol)
    if (market?.status !== 'TRADING' || market.contractType !== 'PERPETUAL'
      || market.quoteAsset !== 'USDT' || market.marginAsset !== 'USDT') {
      throw new ApiError(400, 'INVALID_PAPER_SYMBOL', '请输入正在交易的 USDT 本位永续合约，例如 BTCUSDT。')
    }
  }

  async function candles({ symbol, interval }, limit, window = {}) {
    const data = await get('klines', { symbol, interval, limit, ...window })
    if (!Array.isArray(data)) throw marketError()
    const step = paperIntervals[interval]
    return data.map(row => {
      if (!Array.isArray(row)) throw marketError()
      const [openTime, openText, highText, lowText, closeText, volumeText, closeTime] = row
      const [open, high, low, close, volume] = [openText, highText, lowText, closeText, volumeText].map(Number)
      if (!Number.isSafeInteger(openTime) || openTime < 0 || openTime % step !== 0 || closeTime !== openTime + step - 1
        || ![open, high, low, close].every(positive) || high < Math.max(open, close) || low > Math.min(open, close)
        || typeof volumeText !== 'string' || !Number.isFinite(volume) || volume < 0) throw marketError()
      return { openTime, closeTime, open, high, low, close, volume }
    })
  }

  async function quote(symbol) {
    const [book, premium] = await Promise.all([
      get('ticker/bookTicker', { symbol }),
      get('premiumIndex', { symbol }),
    ])
    const bid = Number(book?.bidPrice)
    const ask = Number(book?.askPrice)
    const mark = Number(premium?.markPrice)
    const observedAt = now()
    if (book?.symbol !== symbol || premium?.symbol !== symbol || ![bid, ask, mark].every(positive) || ask < bid
      || ![book.time, premium.time].every(time => Number.isSafeInteger(time) && time <= observedAt + 5000 && time >= observedAt - 15_000)) {
      throw marketError()
    }
    return { observedAt, bookTime: book.time, markTime: premium.time, bid, ask, mark }
  }

  return { contract, candles, quote }
}
