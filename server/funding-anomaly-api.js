import { ApiError, apiErrorResponse, jsonResponse } from '../worker/trading.js'
import { createFundingAnomalyDetector, defaultFundingRules, fundingRules } from './funding-anomalies.js'

const heartbeatMs = 15_000

export function createFundingAnomalyApi(getStore) {
  const subscribers = new Set()
  const encoder = new TextEncoder()
  let rules = defaultFundingRules
  let heartbeat
  let queued = false
  let lastWarning = 0
  let closed = false
  function record(event) {
    if (getStore().record(event) && subscribers.size && !queued) {
      queued = true
      queueMicrotask(() => { queued = false; broadcast() })
    }
  }
  const detectors = new Map(['binance', 'okx', 'hyperliquid'].map(platform => [
    platform, createFundingAnomalyDetector(event => record({ ...event, platform }), platform),
  ]))
  const detector = detectors.get('binance')

  function updateRules(store) {
    const next = fundingRules(store.rules()) ?? defaultFundingRules
    if (Object.keys(next).every(key => next[key] === rules[key])) return
    rules = next
    for (const monitor of detectors.values()) monitor.configure(rules)
  }

  function snapshot(store = getStore()) {
    updateRules(store)
    return { rules, events: store.recent() }
  }

  function warn(error) {
    if (Date.now() - lastWarning < 30_000) return
    lastWarning = Date.now()
    console.warn('资金费率异动数据暂不可用', error?.code ?? error?.name)
  }

  function broadcast() {
    if (!subscribers.size) return
    try {
      const chunk = encoder.encode('data: ' + JSON.stringify(snapshot()) + '\n\n')
      for (const subscriber of subscribers) if (subscriber.desiredSize > 0) subscriber.enqueue(chunk)
    } catch (error) { warn(error) }
  }

  async function handle(request) {
    try {
      if (request.method === 'GET') return jsonResponse(snapshot())
      if (request.method !== 'PUT') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET, PUT' })
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        throw new ApiError(415, 'INVALID_FUNDING_RULES', '请使用 JSON 保存异动规则。')
      }
      const next = fundingRules(await request.json().catch(() => null))
      if (!next) throw new ApiError(400, 'INVALID_FUNDING_RULES', '资金费率异动规则无效。')
      const store = getStore()
      store.saveRules(next)
      const data = snapshot(store)
      broadcast()
      return jsonResponse(data)
    } catch (error) { return apiErrorResponse(error) }
  }

  function stream(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    if (closed) return jsonResponse({ message: '资金费率监控已关闭。' }, 503)
    let initial
    try { initial = encoder.encode('retry: 1500\ndata: ' + JSON.stringify(snapshot()) + '\n\n') }
    catch (error) { return apiErrorResponse(error) }
    let subscriber
    const body = new ReadableStream({
      start(controller) {
        subscriber = controller
        subscribers.add(subscriber)
        subscriber.enqueue(initial)
        if (!heartbeat) {
          heartbeat = setInterval(broadcast, heartbeatMs)
          heartbeat.unref()
        }
      },
      cancel() {
        subscribers.delete(subscriber)
        if (!subscribers.size) { clearInterval(heartbeat); heartbeat = undefined }
      },
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' } })
  }

  return {
    handle, stream,
    observeMarkets(platform, quotes, now) {
      try {
        updateRules(getStore())
        const monitor = detectors.get(platform)
        const intervals = new Map()
        for (const [symbol, row] of quotes) intervals.set(symbol, row.intervalHours)
        monitor.observeIntervals(intervals, new Set(quotes.keys()), quotes, now)
        for (const quote of quotes.values()) monitor.observeQuote(quote, quote.intervalHours, now)
      } catch (error) { warn(error) }
    },
    resetHistory(platform) { detectors.get(platform).resetHistory() },
    observeIntervals(intervals, markets, quotes, now) {
      try {
        updateRules(getStore())
        detector.observeIntervals(intervals, markets, quotes, now)
      } catch (error) { warn(error) }
    },
    observeQuote(quote, interval, now) {
      try { detector.observeQuote(quote, interval, now) }
      catch (error) { warn(error) }
    },
    close() {
      closed = true
      clearInterval(heartbeat)
      for (const subscriber of subscribers) subscriber.close()
      subscribers.clear()
    },
  }
}
