import { futuresBase } from '../worker/futures.js'
import { getTradingPerpetuals } from '../worker/futures-sizing.js'
import { ApiError, apiErrorResponse, jsonResponse } from '../worker/trading.js'
import { marketPriceCategory } from './market-prices.js'

export const marketWatchlistPath = '/api/monitor/market-watchlist'

const legacyDefaults = new Set(['BTCUSDT', 'ETHUSDT'])
const defaults = [
  ...['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'HYPEUSDT'].map(symbol => ({ symbol, category: 'crypto' })),
  ...['NVDAUSDT', 'ANTUSDT', 'SPCXUSDT', 'INTCUSDT', 'BNCUSDT', 'QQQUSDT', 'SPYUSDT']
    .map(symbol => ({ symbol, category: 'stock' })),
]

const validSymbol = symbol => typeof symbol === 'string' && /^[\p{L}\p{N}_.-]{1,64}$/u.test(symbol)

export function createMarketWatchlist(db) {
  const initialized = db.prepare('SELECT 1 FROM market_watchlist LIMIT 1')
  const list = db.prepare('SELECT symbol, category FROM market_watchlist WHERE followed = 1 ORDER BY id')
  const insert = db.prepare(`INSERT INTO market_watchlist (symbol, category, followed) VALUES (?, ?, ?)
    ON CONFLICT(symbol) DO NOTHING`)
  const add = db.prepare(`INSERT INTO market_watchlist (symbol, category, followed) VALUES (?, ?, 1)
    ON CONFLICT(symbol) DO UPDATE SET category = excluded.category, followed = 1`)
  const remove = db.prepare('UPDATE market_watchlist SET followed = 0 WHERE symbol = ?')

  function change({ action, symbol, category, symbols }) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!initialized.get()) {
        const previous = action === 'import' ? new Set(symbols) : null
        for (const entry of defaults) {
          const followed = !previous || !legacyDefaults.has(entry.symbol) || previous.has(entry.symbol)
          insert.run(entry.symbol, entry.category, Number(followed))
        }
      }
      if (action === 'add') add.run(symbol, category)
      if (action === 'remove') remove.run(symbol)
      // Keep removals so a stale browser list cannot undo them during import.
      if (action === 'import') for (const legacySymbol of symbols) insert.run(legacySymbol, null, 1)
      const entries = list.all()
      db.exec('COMMIT')
      return entries
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return { list: () => initialized.get() ? list.all() : defaults, change }
}

export async function marketWatchlist(request, env) {
  try {
    if (request.method === 'GET') return jsonResponse({ entries: env.orderStore.marketWatchlist.list() })
    if (request.method !== 'PATCH') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET, PATCH' })
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      throw new ApiError(415, 'INVALID_MARKET_WATCHLIST', '请使用 JSON 保存关注列表。')
    }
    const { action, symbol, symbols } = (await request.json().catch(() => null)) ?? {}
    if (action === 'import' && Array.isArray(symbols) && symbols.every(validSymbol)) {
      return jsonResponse({ entries: env.orderStore.marketWatchlist.change({ action, symbols }) })
    }
    if ((action !== 'add' && action !== 'remove') || !validSymbol(symbol)) {
      throw new ApiError(400, 'INVALID_MARKET_WATCHLIST', '关注交易对格式无效。')
    }
    let category
    if (action === 'add') {
      const contracts = await getTradingPerpetuals(env, futuresBase)
      const contract = contracts.find(item => item.symbol === symbol)
      if (!contract) throw new ApiError(400, 'MARKET_UNAVAILABLE', '该 U 本位永续合约当前不可交易。')
      category = marketPriceCategory(contract)
    }
    return jsonResponse({ entries: env.orderStore.marketWatchlist.change({ action, symbol, category }) })
  } catch (error) {
    return apiErrorResponse(error)
  }
}
