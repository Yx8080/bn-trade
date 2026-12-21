import { ApiError, apiErrorResponse, getTradingUser, jsonResponse } from '../worker/trading.js'

export const accountUpdatesPath = '/api/futures/account/stream'
const listenKeyUrl = 'https://fapi.binance.com/fapi/v1/listenKey'
const privateUrl = 'wss://fstream.binance.com/private/ws/'
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)
const encoder = new TextEncoder()
const heartbeat = encoder.encode(': heartbeat\n\n')

export function createAccountUpdates(env, wsApi) {
  const channels = new Map()
  const subscribers = new Set()
  let closed = false

  async function listenKey(apiKey, current) {
    let result
    try { result = await wsApi.request(current ? 'userDataStream.ping' : 'userDataStream.start', { apiKey }) }
    catch (error) {
      if (error?.status === 418 || error?.status === 429) throw error
      const response = await env.fetchBinance(new URL(listenKeyUrl), {
        method: current ? 'PUT' : 'POST', headers: { 'X-MBX-APIKEY': apiKey },
        signal: AbortSignal.timeout(6_000), redirect: 'error',
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new ApiError(response.status, 'ACCOUNT_STREAM_UNAVAILABLE', '币安账户推送暂不可用。')
      }
      result = await response.json()
    }
    const next = result?.listenKey ?? current
    if (!validKey(next)) throw new Error('Invalid user stream key')
    return next
  }

  function channelFor(user) {
    const key = user.id + '/' + user.apiKey
    const existing = channels.get(key)
    if (existing) return existing
    const listeners = new Set()
    let state = 'connecting'
    let socket
    let timer
    let renew
    let generation = 0
    let attempts = 0
    let stopped = false

    function publish(update, timing) {
      // Keep balances and position details out of both the observer and SSE.
      for (const listener of listeners) listener({ state, update }, timing)
    }

    function disconnect() {
      generation++
      clearTimeout(timer)
      clearInterval(renew)
      if (!socket) return
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
      if (socket.readyState < 2) socket.close()
      socket = undefined
    }

    function reconnect(error) {
      disconnect()
      if (stopped || closed) return
      if (state !== 'reconnecting') { state = 'reconnecting'; publish() }
      const restricted = error?.status === 418 || error?.status === 429
      const delay = restricted ? 60_000 : Math.min(60_000, 1_000 * 2 ** Math.min(attempts++, 6))
      timer = setTimeout(() => void connect(), delay)
      timer.unref()
    }

    async function connect() {
      const ticket = ++generation
      try {
        const streamKey = await listenKey(user.apiKey)
        if (ticket !== generation) return
        const candidate = await env.openMarkStream(privateUrl + streamKey)
        if (ticket !== generation) { candidate.close(); return }
        socket = candidate
        timer = setTimeout(reconnect, 10_000)
        timer.unref()
        const opened = () => {
          clearTimeout(timer)
          attempts = 0
          state = 'live'
          publish()
          renew = setInterval(async () => {
            try {
              if (await listenKey(user.apiKey, streamKey) !== streamKey && ticket === generation) reconnect()
            } catch (error) { if (ticket === generation) reconnect(error) }
          }, 25 * 60_000)
          renew.unref()
        }
        candidate.onopen = opened
        candidate.onclose = candidate.onerror = reconnect
        candidate.onmessage = event => {
          const receivedAt = Date.now()
          if (typeof event.data !== 'string' || event.data.length > 1_000_000) return
          let body
          try { body = JSON.parse(event.data) } catch { return }
          const data = body?.data ?? body
          if (data?.e === 'listenKeyExpired') { reconnect(); return }
          if (!Number.isSafeInteger(data?.E) || data.E <= 0) return
          if (data.e === 'ACCOUNT_UPDATE' && data.a?.m === 'FUNDING_FEE') {
            const positions = data.a.P
            const symbol = data.a.S || (Array.isArray(positions) && positions.length === 1 ? positions[0]?.s : null)
            publish('funding', { symbol, transactionAt: data.T, eventAt: data.E, receivedAt })
          } else if (data.e === 'ACCOUNT_UPDATE') publish('account')
          else if (data.e === 'ORDER_TRADE_UPDATE' || data.e === 'ACCOUNT_CONFIG_UPDATE') publish('account')
        }
        if (candidate.readyState === 1) opened()
        else if (candidate.readyState >= 2) reconnect()
      } catch (error) { if (ticket === generation) reconnect(error) }
    }

    const channel = {
      subscribe(listener) {
        listeners.add(listener)
        listener({ state })
        if (listeners.size === 1) void connect()
        return () => {
          listeners.delete(listener)
          if (!listeners.size) {
            stopped = true
            disconnect()
            channels.delete(key)
          }
        }
      },
    }
    channels.set(key, channel)
    return channel
  }

  async function handle(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    try {
      const user = await getTradingUser(request, env)
      if (!user.apiKey || (user.markets && !user.markets.includes('futures'))) {
        throw new ApiError(403, 'FUTURES_NOT_CONFIGURED', '当前币安密钥需要合约访问权限。')
      }
      if (closed) throw new ApiError(503, 'ACCOUNT_STREAM_CLOSED', '账户推送已关闭。')
      let cancel
      let queued
      const encode = data => encoder.encode('data: ' + JSON.stringify(data) + '\n\n')
      const body = new ReadableStream({
        start(controller) {
          const send = data => {
            if (controller.desiredSize > 0 && !queued) controller.enqueue(encode(data))
            else queued = queued?.update === 'funding' ? { ...data, update: 'funding' } : data
          }
          const unsubscribe = channelFor(user).subscribe(send)
          let ended = false
          let verifying = false
          const timer = setInterval(async () => {
            if (verifying) return
            verifying = true
            try {
              const active = await getTradingUser(request, env)
              if (active.id !== user.id || active.apiKey !== user.apiKey) throw new Error('Session changed')
              if (!ended && controller.desiredSize > 0) controller.enqueue(heartbeat)
            } catch { if (!ended) { controller.close(); cancel() } }
            finally { verifying = false }
          }, 15_000)
          timer.unref()
          cancel = () => { ended = true; clearInterval(timer); unsubscribe(); subscribers.delete(close) }
          const close = () => { if (!ended) { controller.close(); cancel() } }
          subscribers.add(close)
        },
        pull(controller) {
          if (!queued) return
          controller.enqueue(encode(queued))
          queued = undefined
        },
        cancel() { cancel?.() },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' } })
    } catch (error) { return apiErrorResponse(error) }
  }

  function subscribe(user, listener) {
    if (closed) throw new ApiError(503, 'ACCOUNT_STREAM_CLOSED', '账户推送已关闭。')
    const unsubscribe = channelFor(user).subscribe(listener)
    const stop = () => { if (subscribers.delete(stop)) unsubscribe() }
    subscribers.add(stop)
    return stop
  }

  return { handle, subscribe, close() { closed = true; for (const stop of subscribers) stop() } }
}
