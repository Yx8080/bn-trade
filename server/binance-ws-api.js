import { ApiError, binanceSignature, unknownOrder } from '../worker/trading.js'

const futuresReads = new Map([
  ['/fapi/v2/account', 'account.status'],
  ['/fapi/v3/account', 'v2/account.status'],
  ['/fapi/v3/positionRisk', 'v2/account.position'],
  ['/fapi/v2/ticker/price', 'ticker.price'],
  ['/fapi/v1/ticker/bookTicker', 'ticker.book'],
  ['/fapi/v1/order', 'order.status'],
])
const spotReads = new Map([
  ['/api/v3/account', 'account.status'],
  ['/api/v3/ticker/price', 'ticker.price'],
  ['/api/v3/order', 'order.status'],
  ['/api/v3/allOrders', 'allOrders'],
  ['/api/v3/myTrades', 'myTrades'],
])
const numericParams = ['orderId', 'fromId', 'limit', 'startTime', 'endTime']
const unavailable = () => new ApiError(502, 'BINANCE_WS_UNAVAILABLE', '币安 WebSocket 暂不可用。')

async function sign(input, credentials, timestamp) {
  Object.assign(input, { apiKey: credentials.apiKey, timestamp, recvWindow: 5_000 })
  const payload = Object.keys(input).sort().map(key => `${key}=${input[key]}`).join('&')
  input.signature = await binanceSignature(payload, credentials.apiSecret)
}

export function createBinanceWsApi(openSocket, market, now = Date.now) {
  const readMethods = market === 'spot' ? spotReads : futuresReads
  const address = market === 'spot' ? 'wss://ws-api.binance.com/ws-api/v3' : 'wss://ws-fapi.binance.com/ws-fapi/v1'
  const pending = new Map()
  let opening
  let connection
  let sequence = 0
  let retryAt = 0
  let limitedUntil = 0
  let rateError
  let closed = false
  let warming
  let nextWarm = 0
  let lastProbe

  function disconnect(current, failed = true) {
    if (connection !== current) return
    connection = undefined
    if (failed) retryAt = Math.max(retryAt, Date.now() + (current.preheating ? 1500 : 5000))
    current.socket.onopen = current.socket.onmessage = current.socket.onclose = current.socket.onerror = null
    clearTimeout(current.timer)
    current.reject(unavailable())
    if (current.socket.readyState < 2) current.socket.close()
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(unavailable()) }
    pending.clear()
  }

  function receive(event) {
    if (typeof event.data !== 'string' || event.data.length > 2_000_000) return
    let message
    try {
      message = JSON.parse(event.data, (key, value, context) =>
        (key === 'orderId' || key === 'uid' || key === 'id') && typeof value === 'number' ? context.source : value)
    } catch { return }
    const request = pending.get(message?.id)
    if (!request) return
    if (request.trace) request.trace.responseAt = now()
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.status === 200 && Object.hasOwn(message, 'result')) {
      request.resolve(message.result)
      return
    }
    if (request.order && (message.status === 408 || message.status >= 500
      || [-1000, -1001, -1006, -1007, -4111, -4116].includes(Number(message.error?.code))
      || /duplicat/i.test(message.error?.msg ?? ''))) {
      request.reject(unknownOrder())
      return
    }
    const code = String(message.error?.code ?? 'BINANCE_WS_REJECTED')
    const error = new ApiError(Number.isInteger(message.status) ? message.status : 502, code,
      request.order && /^-\d+$/.test(code) ? '币安 WS 拒单，错误码 ' + code + '。' : '币安 WebSocket 请求未获确认。')
    if (message.status === 418 || message.status === 429) {
      const retry = Number(message.error?.data?.retryAfter)
      limitedUntil = Math.max(Date.now() + 60_000, Number.isFinite(retry) ? retry : 0)
      error.headers = { 'Retry-After': String(Math.ceil((limitedUntil - Date.now()) / 1000)) }
      rateError = error
    }
    request.reject(error)
  }

  async function connect(preheating = false) {
    if (Date.now() < limitedUntil) throw rateError
    if (closed || Date.now() < retryAt) throw unavailable()
    if (connection?.socket.readyState === 1) return connection.socket
    if (!opening) {
      opening = (async () => {
        const startedAt = now()
        const socket = await openSocket(address)
        if (closed) { socket.close(); throw unavailable() }
        return new Promise((resolve, reject) => {
          const current = { socket, reject, timer: undefined, preheating, startedAt }
          connection = current
          const opened = () => { clearTimeout(current.timer); current.openedAt = now(); resolve(socket) }
          socket.onopen = opened
          socket.onmessage = receive
          socket.onclose = socket.onerror = () => disconnect(current)
          current.timer = setTimeout(() => disconnect(current), preheating ? 3000 : 6000)
          current.timer.unref()
          if (socket.readyState === 1) opened()
          else if (socket.readyState >= 2) disconnect(current)
        })
      })().catch(error => { retryAt = Math.max(retryAt, Date.now() + (preheating ? 1500 : 5000)); throw error })
        .finally(() => { opening = undefined })
    }
    return opening
  }

  function send(socket, method, params, trace, probe = false) {
    const current = connection
    if (!current || current.socket !== socket || socket.readyState !== 1) throw unavailable()
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      const order = method === 'order.place'
      const timer = setTimeout(() => disconnect(current), order ? 1500 : probe ? 2000 : 5000)
      timer.unref()
      pending.set(id, { resolve, reject, timer, order, trace })
      try {
        socket.send(JSON.stringify({ id, method, params }))
        // 仅表示本地 WS 接受了消息，交易所创建订单的时间另行核对。
        if (trace) trace.dispatchedAt = now()
      }
      catch { disconnect(current) }
    })
  }

  async function request(method, params) {
    return send(await connect(), method, params)
  }

  async function read(path, params, credentials) {
    const method = readMethods.get(path)
    if (!method) return
    if (Date.now() < limitedUntil) throw rateError
    const input = { ...params }
    for (const key of numericParams) {
      if (!Object.hasOwn(input, key)) continue
      const value = Number(input[key])
      if (!/^\d+$/.test(String(input[key])) || !Number.isSafeInteger(value)) return
      input[key] = value
    }
    if (typeof input.omitZeroBalances === 'string') input.omitZeroBalances = input.omitZeroBalances === 'true'
    try {
      const socket = await connect()
      if (credentials) await sign(input, credentials, now())
      return await send(socket, method, input)
    } catch (error) {
      if (error?.status === 418 || error?.status === 429) throw error
    }
  }

  function unavailableReason(current, maxAge = 15000) {
    if (!current || current !== connection || current.socket.readyState !== 1) return warming ? 'connecting' : 'disconnected'
    if (current.socket.bufferedAmount) return 'buffered'
    if (!current.verifiedAt) return warming ? 'checking' : 'unverified'
    const age = Date.now() - current.verifiedAt
    if (age < 0 || age >= maxAge) return 'expired'
  }

  function warm(symbol) {
    if (market !== 'futures' || closed || warming || pending.size || Date.now() < Math.max(nextWarm, retryAt, limitedUntil)
      || !unavailableReason(connection, 5000)) return warming
    // 预热只用公开盘口验证双向通信。探测期间不沿用上一次的成功状态。
    nextWarm = Date.now() + 1500
    const probe = lastProbe = { startedAt: now() }
    if (connection) connection.verifiedAt = undefined
    warming = connect(true).then(async socket => {
      if (connection?.socket !== socket) throw unavailable()
      probe.connectAt = connection.startedAt
      probe.openedAt = connection.openedAt
      probe.sentAt = now()
      const book = await send(socket, 'ticker.book', { symbol }, undefined, true)
      if (connection?.socket !== socket || book?.symbol !== symbol) throw unavailable()
      connection.verifiedAt = Date.now()
      probe.readyAt = now()
    }).catch(() => { probe.failedAt = now() }).finally(() => { warming = undefined })
    return warming
  }

  function orderStatus() {
    if (Date.now() < limitedUntil) return { state: 'limited' }
    if (warming) return { state: 'warming' }
    if (!lastProbe) return { state: 'idle' }
    const reason = unavailableReason(connection)
    if (reason) return { state: reason === 'expired' ? 'idle' : 'unavailable' }
    return { state: 'ready', checkedAt: lastProbe.readyAt, rttMs: lastProbe.readyAt - lastProbe.sentAt }
  }

  // Only an explicit pre-send miss permits REST. Once the journal callback
  // runs, a lost or malformed response must be reconciled by client order ID.
  async function placeIfReady(params, credentials, beforeSend, trace) {
    if (market !== 'futures' || closed) throw unavailable()
    if (Date.now() < limitedUntil) throw rateError
    const current = connection
    function unavailableForOrder() {
      const reason = unavailableReason(current)
      if (trace) {
        if (lastProbe) trace.warm = { ...lastProbe }
        if (reason) trace.fallback = reason
      }
      return reason
    }
    if (unavailableForOrder()) return
    const input = { ...params }
    if (trace) trace.signAt = now()
    await sign(input, credentials, now())
    if (trace) trace.signedAt = now()
    if (Date.now() < limitedUntil) throw rateError
    if (unavailableForOrder()) return
    beforeSend()
    try {
      const data = await send(current.socket, 'order.place', input, trace)
      if (data?.symbol !== input.symbol || data?.clientOrderId !== input.newClientOrderId || !/^\d+$/.test(data?.orderId)) {
        throw unknownOrder()
      }
      current.verifiedAt = Date.now()
      return data
    } catch (error) {
      current.verifiedAt = undefined
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && /^-\d+$/.test(error.code)) throw error
      throw unknownOrder()
    }
  }

  return { request, read, warm, orderStatus, placeIfReady, close() { closed = true; if (connection) disconnect(connection, false) } }
}
