import { futuresBase } from '../worker/futures.js'
import { getTradingPerpetuals } from '../worker/futures-sizing.js'
import { apiErrorResponse, binanceRequest, invalidData, jsonResponse } from '../worker/trading.js'

export const alphaPerpetualsPath = '/api/monitor/alpha-perpetuals'
const alphaBase = 'https://www.binance.com'
const coinBase = 'https://dapi.binance.com'
const tokenPath = '/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list'
const pairsPath = '/bapi/defi/v1/public/alpha-trade/get-exchange-info'

// These contracts have distinct futures tickers and no Alpha tag. Use the
// Binance token ID, since several unrelated tokens can share a display symbol.
const futuresAliases = new Map([
  ['ALPHA_100', 'BROCCOLIF3B'], // BSC 0x12b4356c65340fb02cdff01293f95febb1512f3b
  ['ALPHA_149', '1000000MOG'], // Ethereum 0xaaee1a9723aadb7afa2810263653a34ba2c21c7a
  ['ALPHA_557', 'SPORTFUN'], // Base 0x16ee7ecac70d1028e7712751e2ee6ba808a7dd92
])

function numeric(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function positive(value) {
  const number = numeric(value)
  return number > 0 ? number : null
}

function groupContracts(contracts) {
  const groups = new Map()
  for (const market of contracts) {
    if (market.contractType !== 'PERPETUAL' || (market.status ?? market.contractStatus) !== 'TRADING'
      || !market.baseAsset || !market.symbol || !market.quoteAsset || market.underlyingType === 'INDEX') continue
    const base = market.baseAsset
    if (!groups.has(base)) groups.set(base, { alpha: false, pairs: [] })
    const group = groups.get(base)
    if (market.underlyingSubType?.includes('Alpha')) group.alpha = true
    group.pairs.push({ symbol: market.symbol, quoteAsset: market.quoteAsset })
  }
  return groups
}

function matchTokens(tokens, tradingIds, groups) {
  const byBase = new Map()
  for (const token of tokens) {
    if (!tradingIds.has(token?.alphaId) || token.fullyDelisted || token.stockState
      || typeof token.symbol !== 'string' || !token.symbol.trim()) continue
    const mapped = futuresAliases.get(token.alphaId) || token.cexCoinName?.trim().toUpperCase()
    const symbol = token.symbol.trim().toUpperCase()
    const base = mapped || (token.denomination > 1 ? token.denomination + symbol : symbol)
    const group = groups.get(base)
    // A symbol alone is ambiguous, e.g. Robinhood MEME vs Memecoin (MEMEUSDT).
    if (!group || (!mapped && !group.alpha)) continue
    const previous = byBase.get(base)
    if (previous?.token.alphaId === token.alphaId || (previous?.mapped && !mapped)) continue
    if (previous && !!previous.mapped === !!mapped) {
      previous.ambiguous = true
      continue
    }
    byBase.set(base, { token, mapped, pairs: group.pairs })
  }
  const rows = []
  for (const [base, { token, pairs, ambiguous }] of byBase) {
    if (ambiguous) continue
    rows.push({
      alphaId: token.alphaId, symbol: token.symbol.trim(), name: token.name, chain: token.chainName,
      icon: token.iconUrl?.startsWith('https://bin.bnbstatic.com/') ? token.iconUrl : null,
      price: positive(token.price), marketCap: positive(token.marketCap),
      fdv: positive(token.fdv), volume24h: positive(token.volume24h),
      chainId: token.chainId, address: token.contractAddress, alphaPair: tradingIds.get(token.alphaId),
      multiplier: base === '1000000MOG' ? 1_000_000 : positive(token.denomination) ?? 1,
      change24h: numeric(token.percentChange24h), contracts: pairs,
    })
  }
  return rows
}

// The scanner and concurrent tabs share the same read.
function cached(load, ttl, now) {
  let pending, value, expires = 0
  return async () => {
    if (now() < expires) return value
    pending ??= load().then(result => {
      value = result
      expires = now() + ttl
      return result
    }).finally(() => { pending = undefined })
    return pending
  }
}

export function createAlphaPerpetuals(env, now = Date.now) {
  async function alpha(path) {
    const result = await binanceRequest(env, alphaBase, path)
    if (result.code !== '000000' || result.success === false) throw invalidData()
    return result.data
  }

  const tradingIds = cached(async () => {
    const data = await alpha(pairsPath)
    if (!Array.isArray(data?.symbols)) throw invalidData()
    const ids = new Map()
    // Prefer the USDT book. Some active projects are quoted only in USDC or U.
    for (const pair of data.symbols) {
      if (pair?.status !== 'TRADING' || !pair.baseAsset) continue
      if (!ids.has(pair.baseAsset) || pair.quoteAsset === 'USDT'
        || (pair.quoteAsset === 'USDC' && ids.get(pair.baseAsset)?.endsWith('USDT') !== true)) {
        ids.set(pair.baseAsset, pair.symbol)
      }
    }
    if (!ids.size) throw invalidData()
    return ids
  }, 60_000, now)

  const coinMarkets = cached(async () => {
    const data = await binanceRequest(env, coinBase, '/dapi/v1/exchangeInfo')
    if (!Array.isArray(data.symbols)) throw invalidData()
    return data.symbols
  }, 60_000, now)

  const snapshot = cached(async () => {
    const [tokens, ids, usd, coin, usdPrices] = await Promise.all([
      alpha(tokenPath), tradingIds(), getTradingPerpetuals(env, futuresBase), coinMarkets().catch(() => null),
      binanceRequest(env, futuresBase, '/fapi/v2/ticker/price').catch(() => null),
    ])
    if (!Array.isArray(tokens) || !tokens.length || !usd.length) throw invalidData()
    const rows = matchTokens(tokens, ids, groupContracts(usd.concat(coin ?? [])))
    const contracts = rows.flatMap(row => row.contracts)
    const coinSymbols = new Set(coin?.map(market => market.symbol))
    const coinPrices = contracts.some(pair => coinSymbols.has(pair.symbol))
      ? await binanceRequest(env, coinBase, '/dapi/v1/ticker/price').catch(() => null) : null
    const prices = new Map()
    for (const quotes of [usdPrices, coinPrices]) {
      if (!Array.isArray(quotes)) continue
      for (const quote of quotes) if (quote?.symbol) prices.set(quote.symbol, quote)
    }
    for (const pair of contracts) {
      const quote = prices.get(pair.symbol)
      pair.price = positive(quote?.price)
      if (pair.price && Number.isSafeInteger(quote.time) && quote.time > 0) pair.time = quote.time
    }
    return { rows, fetchedAt: now(), coinUnavailable: !coin }
  }, 5_000, now)

  async function handle(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    try {
      return jsonResponse(await snapshot())
    } catch (error) {
      return apiErrorResponse(error)
    }
  }
  return Object.assign(handle, { snapshot })
}
