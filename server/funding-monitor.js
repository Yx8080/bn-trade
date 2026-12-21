import { futuresBase } from '../worker/futures.js'
import { getTradingPerpetuals } from '../worker/futures-sizing.js'
import { binanceRequest, invalidData, isDecimal, isPositiveDecimal, jsonResponse } from '../worker/trading.js'
import { createFundingVenues } from './funding-venues.js'

const streamUrl = 'wss://fstream.binance.com/market/ws/!markPrice@arr@1s'
const refreshMs = 5_000
const staleMs = 15_000

function fundingIntervals(data) {
  if (!Array.isArray(data)) throw invalidData()
  return new Map(data.filter(row => typeof row?.symbol === 'string'
    && Number.isSafeInteger(row.fundingIntervalHours) && row.fundingIntervalHours > 0)
    .map(row => [row.symbol, row.fundingIntervalHours]))
}

function fundingQuote(symbol, rawRate, markPrice, nextFundingTime, time) {
  if (typeof symbol !== 'string' || !symbol || !isDecimal(rawRate) || !isPositiveDecimal(markPrice)
    || !Number.isSafeInteger(time) || time <= 0
    || !Number.isSafeInteger(nextFundingTime) || nextFundingTime <= time) return
  const rate = Number(rawRate)
  if (Number.isFinite(rate)) return { symbol, rate, markPrice, nextFundingTime, time }
}

function retryDelay(errors, failures, now) {
  const usual = Math.min(60_000, refreshMs * 2 ** Math.min(4, failures - 1))
  return Math.max(usual, ...errors.map(error => {
    const header = error?.headers?.['Retry-After']
    const requested = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
    const restricted = [403, 418, 429, 451].includes(error?.status) ? 60_000 : 0
    return Math.max(restricted, Number.isFinite(requested) ? requested : 0)
  }))
}

export function createFundingMonitor(context, anomalies) {
  const { fetchBinance, openMarkStream } = context
  const exchangeNow = context.clocks?.binance.now ?? Date.now
  const venues = createFundingVenues(context, anomalies, queuePublish)
  const lifetime = new AbortController()
  const env = { fetchBinance: (url, init) => fetchBinance(url, { ...init,
    signal: AbortSignal.any([lifetime.signal, init.signal]) }) }
  const quotes = new Map()
  const dueTimes = new Map()
  const subscribers = new Map()
  const encoder = new TextEncoder()
  const read = path => binanceRequest(env, futuresBase, path)
  let markets
  let intervals
  let metadataFailed = false
  let timer
  let publishTimer
  let lastPayload = ''
  let lastPublishedAt = 0
  let restWork
  let restFailures = 0
  let nextRestAt = 0
  let lastFallbackAt = 0
  let socket
  let connecting
  let connectedAt = 0
  let lastStreamAt = 0
  let nextConnectAt = 0
  let connectionFailures = 0

  function streamFresh(now) {
    return !!socket && lastStreamAt > 0 && now - lastStreamAt < refreshMs
  }

  function binanceSnapshot(now, symbols) {
    if (!markets) return
    const rows = []
    let updatedAt = 0
    const at = exchangeNow()
    let oldest = at
    for (const symbol of markets) {
      if (symbols && !symbols.has(symbol)) continue
      const quote = quotes.get(symbol)
      if (!quote) continue
      const { rate, markPrice, nextFundingTime, time } = quote
      rows.push({ symbol, rate, markPrice, intervalHours: intervals.get(symbol) ?? null, nextFundingTime,
        ...(symbols && { time }) })
      updatedAt = Math.max(updatedAt, time)
      oldest = Math.min(oldest, time)
    }
    if (!rows.length) return
    const live = streamFresh(now)
    return { rows, updatedAt, source: live ? 'websocket' : 'rest',
      stale: metadataFailed || at - oldest >= staleMs || (!live && now - lastFallbackAt >= staleMs) }
  }

  function snapshot(now = Date.now(), symbols) {
    const binance = binanceSnapshot(now, symbols)
    // Symbol-scoped subscriptions power Binance position valuation.
    if (symbols || !Object.keys(venues).length) return binance
    const rows = (binance?.rows ?? []).map(row => ({ ...row, platform: 'binance' }))
    const feeds = { binance: { updatedAt: binance?.updatedAt ?? 0, source: binance?.source ?? null,
      stale: binance?.stale ?? true, count: rows.length } }
    for (const [platform, venue] of Object.entries(venues)) {
      const { rows: extra, ...status } = venue.snapshot(now)
      feeds[platform] = { ...status, count: extra.length }
      rows.push(...extra)
    }
    if (!rows.length) return
    const available = Object.values(feeds).filter(feed => feed.count)
    return { rows, feeds, clocks: context.clocks?.status(), updatedAt: Math.max(...available.map(feed => feed.updatedAt)),
      source: available.some(feed => feed.source === 'websocket') ? 'websocket' : 'rest',
      stale: available.every(feed => feed.stale) }
  }

  function payload(symbols) {
    return JSON.stringify(snapshot(Date.now(), symbols) ?? { updatedAt: null, source: null, stale: restFailures > 0, rows: [] })
  }

  function publish() {
    if (!subscribers.size) return
    const now = Date.now()
    const data = payload()
    if (data === lastPayload && now - lastPublishedAt < staleMs) return
    const changed = data !== lastPayload
    const chunk = encoder.encode(changed ? 'data: ' + data + '\n\n' : ': heartbeat\n\n')
    for (const [subscriber, symbols] of subscribers) {
      if (subscriber.desiredSize > 0) subscriber.enqueue(changed && symbols
        ? encoder.encode('data: ' + payload(symbols) + '\n\n') : chunk)
    }
    lastPayload = data
    lastPublishedAt = now
  }

  function queuePublish() {
    if (publishTimer || !subscribers.size) return
    // Binance sends the regular and TradFi batches separately.
    publishTimer = setTimeout(() => { publishTimer = undefined; publish() }, 200)
    publishTimer.unref()
  }

  function merge(quote) {
    if (!quote || (markets && !markets.has(quote.symbol)) || (quotes.get(quote.symbol)?.time ?? 0) > quote.time) return
    quotes.set(quote.symbol, quote)
    // Keep the announced deadline after the public stream rolls to its next cycle.
    if (quote.nextFundingTime - quote.time <= 120_000) dueTimes.set(quote.symbol, quote.nextFundingTime)
    else if (dueTimes.get(quote.symbol) > quote.time) dueTimes.delete(quote.symbol)
    return true
  }

  function settlementTime(symbol, transactionAt) {
    const due = dueTimes.get(symbol)
    return due && transactionAt >= due - 1_000 && transactionAt < due + 60_000 ? due : null
  }

  function receive(event) {
    const now = Date.now()
    const at = exchangeNow()
    if (typeof event.data !== 'string' || event.data.length > 2_000_000) return
    let batch
    try { batch = JSON.parse(event.data) } catch { return }
    if (!Array.isArray(batch)) return
    let received = false
    for (const mark of batch) {
      if (mark?.e !== 'markPriceUpdate' || (mark.st != null && Number(mark.st) !== 1)
        || mark.E > at + 10_000 || at - mark.E >= staleMs) continue
      const quote = fundingQuote(mark.s, mark.r, mark.p, mark.T, mark.E)
      if (merge(quote)) {
        received = true
        if (!metadataFailed && intervals) anomalies?.observeQuote(quote, intervals.get(quote.symbol), at)
      }
    }
    if (received) {
      lastStreamAt = now
      if (now - connectedAt >= 10_000) connectionFailures = 0
      queuePublish()
    }
  }

  function disconnect() {
    if (!socket) return
    const current = socket
    socket = undefined
    lastStreamAt = 0
    current.onmessage = current.onerror = current.onclose = null
    if (current.readyState < 2) current.close()
  }

  function reconnect() {
    disconnect()
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(connectionFailures++, 6))
    nextConnectAt = Date.now() + delay
    queuePublish()
  }

  async function connect() {
    try {
      const current = await openMarkStream(streamUrl)
      if (lifetime.signal.aborted) { current.close(); return }
      socket = current
      connectedAt = Date.now()
      current.onmessage = receive
      current.onerror = current.onclose = reconnect
      if (current.readyState >= 2) reconnect()
    } catch {
      if (!lifetime.signal.aborted) reconnect()
    }
  }

  async function fallback() {
    const marks = await read('/fapi/v1/premiumIndex')
    if (!Array.isArray(marks)) throw invalidData()
    const rows = marks.map(mark => fundingQuote(mark?.symbol, mark?.lastFundingRate, mark?.markPrice,
      mark?.nextFundingTime, mark?.time)).filter(Boolean)
    if (!rows.length) throw invalidData()
    return rows
  }

  async function refresh(useFallback) {
    const requests = [read('/fapi/v1/fundingInfo').then(fundingIntervals), getTradingPerpetuals(env, futuresBase)]
    if (useFallback) requests.push(fallback())
    const results = await Promise.allSettled(requests)
    if (lifetime.signal.aborted) return
    const [settings, contracts, marks] = results
    metadataFailed = settings.status !== 'fulfilled' || contracts.status !== 'fulfilled'
    if (!metadataFailed) {
      intervals = settings.value
      markets = new Set(contracts.value.map(contract => contract.symbol))
      for (const symbol of quotes.keys()) if (!markets.has(symbol)) quotes.delete(symbol)
    }
    if (marks?.status === 'fulfilled') {
      // The socket may have supplied a newer tick while the fallback was in flight.
      const now = Date.now()
      const at = exchangeNow()
      for (const quote of marks.value) if (at - quote.time < staleMs) merge(quote)
      if (marks.value.some(quote => markets?.has(quote.symbol) && at - quote.time < staleMs)) lastFallbackAt = now
    }
    if (!metadataFailed) anomalies?.observeIntervals(intervals, markets, quotes, exchangeNow())
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) {
      const now = Date.now()
      nextRestAt = Math.max(nextRestAt, now + retryDelay(errors, ++restFailures, now))
    } else restFailures = 0
    queuePublish()
  }

  function tick() {
    const now = Date.now()
    for (const venue of Object.values(venues)) venue.tick(now, lifetime.signal)
    if (socket && now - Math.max(connectedAt, lastStreamAt) >= 10_000) reconnect()
    if (!socket && !connecting && now >= nextConnectAt) {
      connecting = connect().finally(() => { connecting = undefined })
    }
    const live = streamFresh(now)
    if (!restWork && now >= nextRestAt) {
      nextRestAt = now + refreshMs
      const at = exchangeNow()
      const missingUpdates = [...quotes.values()].some(quote => at - quote.time >= refreshMs * 2)
      restWork = refresh(!live || missingUpdates).finally(() => { restWork = undefined })
    }
    if (!live || now - lastPublishedAt >= staleMs) queuePublish()
  }

  function start() {
    if (timer || lifetime.signal.aborted) return
    timer = setInterval(tick, 1_000)
    timer.unref()
    tick()
  }

  function methodError() {
    return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
  }

  async function handle(request) {
    if (request.method !== 'GET') return methodError()
    start()
    if ((!markets || !quotes.size) && !snapshot()) await restWork
    const data = snapshot()
    return data ? jsonResponse(data) : jsonResponse({ message: '资金费率暂时无法更新，将自动重试。' }, 503)
  }

  function stream(request) {
    if (request.method !== 'GET') return methodError()
    if (lifetime.signal.aborted) return jsonResponse({ message: '资金费率监控已关闭。' }, 503)
    const requested = new URL(request.url).searchParams.get('symbols')
    const symbols = requested ? new Set(requested.split(',')) : undefined
    start()
    let subscriber
    const body = new ReadableStream({
      start(controller) {
        subscriber = controller
        subscribers.set(controller, symbols)
        controller.enqueue(encoder.encode('retry: 1000\ndata: ' + payload(symbols) + '\n\n'))
      },
      cancel() { subscribers.delete(subscriber) },
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' } })
  }

  async function close() {
    lifetime.abort()
    clearInterval(timer)
    clearTimeout(publishTimer)
    disconnect()
    for (const subscriber of subscribers.keys()) subscriber.close()
    subscribers.clear()
    await Promise.all([restWork, connecting, ...Object.values(venues).map(venue => venue.close())])
  }

  async function markPrices(symbols) {
    start()
    if (!quotes.size) await restWork
    const at = exchangeNow()
    return new Map([...new Set(symbols)].flatMap(symbol => {
      const quote = quotes.get(symbol)
      return quote && at - quote.time < staleMs ? [[symbol, Number(quote.markPrice)]] : []
    }))
  }

  function binanceQuote(symbol) {
    if (!metadataFailed && markets?.has(symbol)) return quotes.get(symbol)
  }

  function binanceCandidates(scheduledAt, at) {
    if (metadataFailed || !markets || !streamFresh(Date.now())) return []
    return [...quotes.values()].filter(q => markets.has(q.symbol) && q.symbol.endsWith('USDT')
      && q.nextFundingTime === scheduledAt && q.rate && at >= q.time && at - q.time <= 4000)
      .sort((a, b) => Math.abs(b.rate) - Math.abs(a.rate) || a.symbol.localeCompare(b.symbol))
  }

  return { handle, stream, start, close, markPrices, binanceQuote, binanceCandidates, settlementTime,
    binanceStreaming: () => !metadataFailed && streamFresh(Date.now()),
    binanceInterval: symbol => intervals?.get(symbol), running: () => !!timer && !lifetime.signal.aborted }
}
