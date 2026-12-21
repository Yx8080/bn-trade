import { leadSource } from '../shared/lead-portfolios.js'
import { ApiError, apiErrorResponse, getTradingUser, jsonResponse } from '../worker/trading.js'
import { fetchHyperliquidInfo } from './hyperliquid-source.js'
import { paperCopySignalFreshness } from './paper-copy-store.js'

export const paperCopyPath = '/api/monitor/paper-copy'
const maxBookAge = 60_000
const coverageInterval = 30_000

async function publicJson(fetchPublic, address, params, signal) {
  const url = new URL(address)
  url.search = new URLSearchParams(params)
  const response = await fetchPublic(url, { signal, redirect: 'error' })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  return response.json()
}

export async function paperCopyBook(env, source, symbol, signal, now = Date.now) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(4500)])
  let prices
  if (source === 'binance') {
    const row = await publicJson(env.fetchBinance, 'https://fapi.binance.com/fapi/v1/ticker/bookTicker', { symbol }, timeout)
    if (row?.symbol === symbol) prices = { bid: row.bidPrice, ask: row.askPrice, time: row.time }
  } else if (source === 'okx') {
    const result = await publicJson(env.fetchOkx, 'https://www.okx.com/api/v5/market/ticker', { instId: symbol }, timeout)
    const row = result?.code === '0' && result.data?.[0]
    if (row?.instId === symbol) prices = { bid: row.bidPx, ask: row.askPx, time: row.ts }
  } else if (source === 'hyperliquid') {
    const book = await fetchHyperliquidInfo(env.fetchHyperliquid, { type: 'l2Book', coin: symbol }, timeout)
    if (book?.coin === symbol) prices = { bid: book.levels?.[0]?.[0]?.px, ask: book.levels?.[1]?.[0]?.px, time: book.time }
  }
  const at = now()
  const bid = Number(prices?.bid)
  const ask = Number(prices?.ask)
  if (bid > 0 && bid <= ask && Number.isFinite(ask) && Math.abs(at - Number(prices?.time)) <= maxBookAge) {
    return { bid, ask, at }
  }
  return null
}

export function createPaperCopyService(env, { now = Date.now, interval = 750, readBook = paperCopyBook } = {}) {
  const controller = new AbortController()
  let running
  let nextCoverageAt = 0
  const { signal } = controller

  async function sample() {
    const store = env.orderStore.paperCopy
    const at = now()
    if (at >= nextCoverageAt) {
      nextCoverageAt = at + coverageInterval
      try {
        store.checkCoverage(at)
      } catch (error) {
        console.warn('策略验证暂时无法核对监控覆盖', error?.code ?? error?.name)
      }
    }
    const events = store.pending()
    if (!events.length) return
    const quotes = new Map()
    const key = row => JSON.stringify([leadSource(row.portfolioId), row.symbol])
    const markets = [...new Set(events.filter(row => !paperCopySignalFreshness(row, at)).map(key))]
    for (let i = 0; i < markets.length && !signal.aborted; i += 8) {
      await Promise.all(markets.slice(i, i + 8).map(async market => {
        const [source, symbol] = JSON.parse(market)
        for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
          const quote = await readBook(env, source, symbol, signal, now).catch(() => null)
          if (quote) { quotes.set(market, quote); break }
        }
      }))
    }
    if (!signal.aborted) store.settle(events.map(row => ({ id: row.id, quote: quotes.get(key(row)) })))
  }

  function poll() {
    if (!signal.aborted) {
      running ??= sample().catch(error => {
        console.warn('模拟跟单暂时无法处理信号', error?.code ?? error?.name)
      }).finally(() => { running = undefined })
    }
    return running
  }

  const timer = setInterval(poll, interval)
  timer.unref()
  return {
    poll,
    async close() {
      clearInterval(timer)
      controller.abort()
      await running
    },
    async handle(request) {
      try {
        if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
        const owner = request.headers.has('authorization') ? (await getTradingUser(request, env)).id : undefined
        const { searchParams } = new URL(request.url)
        const days = searchParams.get('days') ?? '1'
        const portfolioId = searchParams.get('portfolioId') ?? ''
        const eventId = searchParams.get('eventId')
        const positionId = searchParams.get('positionId')
        if (!['1', '7', '30'].includes(days) || (portfolioId && !leadSource(portfolioId)) ||
          (positionId !== null && (!portfolioId || eventId !== null || !/^[1-9]\d*$/.test(positionId) || !Number.isSafeInteger(Number(positionId)))) ||
          (eventId !== null && (!portfolioId || !eventId.trim() || eventId.length > 512 || /[\u0000-\u001f]/.test(eventId)))) {
          throw new ApiError(400, 'INVALID_PAPER_COPY_QUERY', '策略验证查询参数无效。')
        }
        if (positionId !== null) {
          const detail = env.orderStore.paperCopy.positionDetail(owner, portfolioId, Number(positionId))
          if (!detail) throw new ApiError(404, 'PAPER_POSITION_NOT_FOUND', '未找到这笔模拟仓位。')
          return jsonResponse(detail)
        }
        return jsonResponse(env.orderStore.paperCopy.dashboard(owner, { days: Number(days), portfolioId, eventId }))
      } catch (error) { return apiErrorResponse(error) }
    },
  }
}
