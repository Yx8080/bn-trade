import { futuresBase } from '../worker/futures.js'
import { binanceRequest } from '../worker/trading.js'
import { monitorUnderlying } from '../shared/lead-portfolios.js'
import { fetchHyperliquidInfo } from './hyperliquid-source.js'

const positive = value => {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(number) && number > 0 ? number : null
}

function cached(load, refreshAfter, maxAge = 3 * refreshAfter) {
  let data
  let updatedAt = 0
  let nextAt = 0
  let pending
  return async () => {
    const now = Date.now()
    if (!pending && now >= nextAt) {
      pending = load().then(value => {
        data = value
        updatedAt = Date.now()
        nextAt = updatedAt + refreshAfter
      }, () => { nextAt = Date.now() + 5_000 }).finally(() => { pending = undefined })
    }
    if (!data || now - updatedAt > maxAge) await pending
    return Date.now() - updatedAt <= maxAge ? data : undefined
  }
}

function hyperliquidCurrencies(metadata) {
  if (!Array.isArray(metadata)) throw Error('Invalid Hyperliquid perpetuals metadata')
  return new Map(metadata.flatMap(market => Number.isSafeInteger(market?.collateralToken) && Array.isArray(market.universe)
    ? market.universe.flatMap(asset => typeof asset?.name === 'string' ? [[asset.name, market.collateralToken]] : []) : []))
}

function hyperliquidSpotData(snapshot) {
  if (!Array.isArray(snapshot) || !Array.isArray(snapshot[0]?.universe) || !Array.isArray(snapshot[1])) {
    throw Error('Invalid Hyperliquid spot quotes')
  }
  const [meta, quotes] = snapshot
  const prices = new Map(quotes.map(row => [row.coin, positive(row.midPx)]))
  const rates = new Map([[0, 1]])
  const tokens = new Map((Array.isArray(meta.tokens) ? meta.tokens : []).filter(token => Number.isSafeInteger(token?.index)
    && typeof token.name === 'string' && token.name).map(token => [token.index, token.name]))
  for (const market of meta.universe) {
    const [base, quote] = market.tokens ?? []
    const price = prices.get(market.name)
    if (!price) continue
    if (quote === 0) rates.set(base, price)
    else if (base === 0) rates.set(quote, 1 / price)
  }
  return { rates, tokens }
}

function okxContract(row) {
  const multiplier = positive(row.ctVal)
  if (!multiplier) return
  const [base, quote] = (row.uly || row.instId).split('-')
  if (row.ctType === 'inverse' && row.ctValCcy) return { multiplier, asset: row.ctValCcy, inverse: true }
  if (row.ctType === 'linear' && row.ctValCcy === base && quote) return { multiplier, asset: row.quoteCcy || quote, inverse: false }
}

const emptySummary = () => ({ long: 0, short: 0, unknown: 0, valued: 0, missing: 0 })

export function createMonitorNotional(env) {
  const lifetime = new AbortController()
  const signal = lifetime.signal
  const hyperliquid = type => fetchHyperliquidInfo(env.fetchHyperliquid, { type }, signal)

  async function okx(path, params) {
    const url = new URL(path, 'https://www.okx.com')
    url.search = new URLSearchParams(params)
    const reply = await env.fetchOkx(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5500)]) })
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => {})
      throw Error('OKX market data unavailable')
    }
    const result = await reply.json()
    if (result?.code !== '0' || !Array.isArray(result.data)) throw Error('Invalid OKX market data')
    return result.data
  }

  const ratesToUsdt = cached(async () => {
    try {
      const timeout = AbortSignal.timeout(5_000)
      const data = await binanceRequest({ fetchBinance: (url, init) => env.fetchBinance(url, {
        ...init, signal: AbortSignal.any([signal, timeout, init.signal]),
      }) }, futuresBase, '/fapi/v1/assetIndex')
      if (!Array.isArray(data)) throw Error('Invalid Binance asset index')
      const at = Date.now()
      const rates = new Map(data.flatMap(row => {
        const index = positive(row?.index)
        return index && typeof row.symbol === 'string' && row.symbol.endsWith('USD')
          && Number.isSafeInteger(row.time) && Math.abs(at - row.time) <= 120_000
          ? [[row.symbol.slice(0, -3), index]] : []
      }))
      const usdt = rates.get('USDT')
      if (!usdt || !rates.has('USDC')) throw Error('Stablecoin index unavailable')
      rates.set('USD', 1)
      return new Map([...rates].map(([asset, value]) => [asset, value / usdt]))
    } catch {
      if (signal.aborted) throw signal.reason
      const [ticker] = await okx('/api/v5/market/ticker', { instId: 'USDC-USDT' })
      const rate = positive(ticker?.last)
      const publishedAt = Number(ticker?.ts)
      if (!rate || !Number.isSafeInteger(publishedAt) || Math.abs(Date.now() - publishedAt) > 120_000) {
        throw Error('USDC/USDT quote unavailable')
      }
      return new Map([['USDT', 1], ['USDC', rate]])
    }
  }, 20_000, 120_000)

  const hyperliquidAssets = cached(async () => hyperliquidCurrencies(await hyperliquid('allPerpMetas')), 1_800_000, 86_400_000)
  const hyperliquidSpot = cached(async () => hyperliquidSpotData(await hyperliquid('spotMetaAndAssetCtxs')), 20_000, 120_000)
  const okxContracts = cached(async () => new Map((await okx('/api/v5/public/instruments', { instType: 'SWAP' }))
    .filter(row => typeof row?.instId === 'string').flatMap(row => {
      const contract = okxContract(row)
      return contract ? [[row.instId, contract]] : []
    })), 900_000, 86_400_000)
  const okxMarks = cached(async () => {
    const now = Date.now()
    return new Map((await okx('/api/v5/public/mark-price', { instType: 'SWAP' }))
      .filter(row => typeof row?.instId === 'string' && Math.abs(now - Number(row.ts)) <= 60_000)
      .map(row => [row.instId, positive(row.markPx)]))
  }, 8_000, 45_000)

  const toUsdt = (rates, asset) => asset === 'USDT' ? 1 : rates?.get(asset)
  const binanceAsset = row => row.symbol.match(/(USDT|USDC)(?:_\d+)?$/)?.[1] ?? row.asset

  async function hyperliquidQuoteData(symbols) {
    const assets = symbols.some(symbol => symbol.includes(':')) ? await hyperliquidAssets() : undefined
    const ids = symbols.map(symbol => symbol.includes(':') ? assets?.get(symbol) : 0)
    const spot = ids.some(id => id > 0) ? await hyperliquidSpot() : undefined
    return { ids, spot }
  }

  async function hyperliquidUsdcRates(symbols) {
    const { ids, spot } = await hyperliquidQuoteData(symbols)
    return new Map(symbols.flatMap((symbol, index) => {
      const id = ids[index]
      const rate = id === 0 ? 1 : spot?.rates.get(id)
      return rate ? [[symbol, rate]] : []
    }))
  }

  const estimates = {
    async binance(rows) {
      const [marks, rates] = await Promise.all([
        env.readBinanceMarkPrices?.(rows.map(row => row.symbol)),
        rows.some(row => binanceAsset(row) !== 'USDT') ? ratesToUsdt() : undefined,
      ])
      return row => row.remaining * marks?.get(row.symbol) * toUsdt(rates, binanceAsset(row))
    },
    async okx(rows) {
      const [contracts, rates, marks] = await Promise.all([
        okxContracts(), rows.some(row => row.symbol.split('-')[1] !== 'USDT') ? ratesToUsdt() : undefined,
        rows.some(row => !positive(row.markPrice)) ? okxMarks() : undefined,
      ])
      return row => {
        const contract = contracts?.get(row.symbol)
        if (!contract || !positive(row.remaining)) return null
        const mark = contract.inverse ? 1 : positive(row.markPrice) ?? marks?.get(row.symbol)
        if (!mark) return null
        return row.remaining * contract.multiplier * mark * toUsdt(rates, contract.asset)
      }
    },
    async hyperliquid(rows) {
      const [rates, toUsdc] = await Promise.all([
        ratesToUsdt(), hyperliquidUsdcRates([...new Set(rows.map(row => row.symbol))]),
      ])
      return row => row.positionNotional * toUsdc.get(row.symbol) * toUsdt(rates, 'USDC')
    },
  }

  return {
    hyperliquidUsdcRates,
    async hyperliquidSettlementAssets(symbols) {
      const { ids, spot } = await hyperliquidQuoteData(symbols)
      return new Map(symbols.flatMap((symbol, index) => {
        const id = ids[index]
        const asset = id === 0 ? 'USDC' : spot?.tokens.get(id)
        return asset ? [[symbol, asset]] : []
      }))
    },
    async summarize(source, page, positions) {
      const notional = emptySummary()
      if (!positions.length) return { ...page, notional, assets: [] }
      const estimate = await estimates[source](positions)
      const amounts = new Map()
      const assets = new Map()
      for (const row of positions) {
        const amount = positive(estimate(row))
        const underlying = monitorUnderlying(source, row)
        const asset = assets.get(underlying) ?? { underlying, ...emptySummary() }
        assets.set(underlying, asset)
        if (amount === null) { notional.missing++; asset.missing++; continue }
        const side = row.positionSide === 'LONG' ? 'long' : row.positionSide === 'SHORT' ? 'short' : 'unknown'
        amounts.set(row.groupId, amount)
        notional.valued++
        notional[side] += amount
        asset.valued++
        asset[side] += amount
      }
      return { ...page, notional, assets: [...assets.values()],
        list: page.list.map(row => ({ ...row, notionalUsdt: amounts.get(row.groupId) ?? null })) }
    },
    close() { lifetime.abort() },
  }
}
