import { futuresBase } from '../worker/futures.js'
import { getTradingPerpetuals } from '../worker/futures-sizing.js'
import { apiErrorResponse, binanceRequest, isPositiveDecimal, jsonResponse } from '../worker/trading.js'

export function marketPriceCategory(contract) {
  if (contract.underlyingType === 'EQUITY') return 'stock'
  if (contract.contractType === 'PERPETUAL') return 'crypto'
  return 'other'
}

export async function marketPrices(request, env) {
  if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
  try {
    const [contracts, tickers] = await Promise.all([
      getTradingPerpetuals(env, futuresBase),
      binanceRequest(env, futuresBase, '/fapi/v2/ticker/price').catch(() => null),
    ])
    const prices = new Map()
    if (Array.isArray(tickers)) {
      for (const row of tickers) {
        if (typeof row?.symbol === 'string' && isPositiveDecimal(row.price)
          && Number.isSafeInteger(row.time) && row.time > 0) {
          prices.set(row.symbol, { price: row.price, time: row.time })
        }
      }
    }
    return jsonResponse({ markets: contracts.map(contract => ({
      symbol: contract.symbol, quoteAsset: contract.quoteAsset, category: marketPriceCategory(contract),
      latest: prices.get(contract.symbol) ?? null,
    })) })
  } catch (error) {
    return apiErrorResponse(error)
  }
}
