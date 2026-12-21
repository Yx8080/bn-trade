import { hyperliquidAddress } from '../shared/lead-portfolios.js'
import { ApiError, apiErrorResponse, jsonResponse } from '../worker/trading.js'
import { maxHyperliquidWallets } from './monitor-watchlists.js'

export const hyperliquidStreamPath = '/api/monitor/hyperliquid/stream'
const heartbeatMs = 15_000

export function createHyperliquidUpdates(getStore) {
  const subscribers = new Set()
  const encoder = new TextEncoder()
  let timer
  let closed = false

  function publish() {
    const at = Date.now()
    try {
      // Reading committed revisions also serves tabs connected to a second local server.
      const addresses = [...new Set([...subscribers].flatMap(subscriber => subscriber.addresses))]
      const versions = new Map(getStore().versions(addresses).map(row => [row.address, row.revision]))
      for (const subscriber of subscribers) {
        if (!(subscriber.controller.desiredSize > 0)) continue
        const changed = subscriber.addresses.filter(address => subscriber.versions.get(address) !== versions.get(address))
        if (changed.length) {
          subscriber.controller.enqueue(encoder.encode('data: ' + JSON.stringify(changed.map(address => 'hyperliquid:' + address)) + '\n\n'))
          for (const address of changed) subscriber.versions.set(address, versions.get(address))
          subscriber.sentAt = at
        } else if (at - subscriber.sentAt >= heartbeatMs) {
          subscriber.controller.enqueue(encoder.encode(': heartbeat\n\n'))
          subscriber.sentAt = at
        }
      }
    } catch (error) {
      stop(error)
    }
  }

  function stop(error) {
    clearInterval(timer)
    timer = undefined
    for (const { controller } of subscribers) {
      if (error) controller.error(error)
      else controller.close()
    }
    subscribers.clear()
  }

  return {
    stream(request) {
      if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
      if (closed) return jsonResponse({ message: 'Hyperliquid 实时更新已关闭。' }, 503)
      const ids = new URL(request.url).searchParams.getAll('portfolioId')
      const addresses = [...new Set(ids.map(hyperliquidAddress))]
      if (!ids.length || ids.length > maxHyperliquidWallets || addresses.includes(undefined)) {
        return apiErrorResponse(new ApiError(400, 'INVALID_MONITOR_QUERY', '监控钱包地址无效。'))
      }
      let subscriber
      const body = new ReadableStream({
        start(controller) {
          subscriber = { addresses, versions: new Map(), sentAt: Date.now(), controller }
          subscribers.add(subscriber)
          controller.enqueue(encoder.encode('retry: 1500\n\n'))
          if (!timer) {
            timer = setInterval(publish, 400)
            timer.unref()
          }
        },
        cancel() {
          subscribers.delete(subscriber)
          if (!subscribers.size) stop()
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' } })
    },
    close() {
      closed = true
      stop()
    },
  }
}
