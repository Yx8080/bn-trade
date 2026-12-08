import { ApiError, binanceSignature } from '../worker/trading.js'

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

export function createBinanceWsApi(openSocket, market) {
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

  function disconnect(current, failed = true) {
    if (connection !== current) return
    connection = undefined
    if (failed) retryAt = Math.max(retryAt, Date.now() + 5_000)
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
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.status === 200 && Object.hasOwn(message, 'result')) { request.resolve(message.result); return }
    const error = new ApiError(Number.isInteger(message.status) ? message.status : 502,
      String(message.error?.code ?? 'BINANCE_WS_REJECTED'), '币安 WebSocket 请求未获确认。')
    if (message.status === 418 || message.status === 429) {
      const retry = Number(message.error?.data?.retryAfter)
      limitedUntil = Math.max(Date.now() + 60_000, Number.isFinite(retry) ? retry : 0)
      error.headers = { 'Retry-After': String(Math.ceil((limitedUntil - Date.now()) / 1000)) }
      rateError = error
    }
    request.reject(error)
  }

  async function connect() {
    if (Date.now() < limitedUntil) throw rateError
    if (closed || Date.now() < retryAt) throw unavailable()
    if (connection?.socket.readyState === 1) return connection.socket
    if (!opening) {
      opening = (async () => {
        const socket = await openSocket(address)
        if (closed) { socket.close(); throw unavailable() }
        return new Promise((resolve, reject) => {
          const current = { socket, reject, timer: undefined }
          connection = current
          const opened = () => { clearTimeout(current.timer); resolve(socket) }
          socket.onopen = opened
          socket.onmessage = receive
          socket.onclose = socket.onerror = () => disconnect(current)
          current.timer = setTimeout(() => disconnect(current), 6_000)
          current.timer.unref()
          if (socket.readyState === 1) opened()
          else if (socket.readyState >= 2) disconnect(current)
        })
      })().catch(error => { retryAt = Math.max(retryAt, Date.now() + 5_000); throw error })
        .finally(() => { opening = undefined })
    }
    return opening
  }

  function send(socket, method, params) {
    const current = connection
    if (!current || current.socket !== socket || socket.readyState !== 1) throw unavailable()
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => disconnect(current), 5_000)
      timer.unref()
      pending.set(id, { resolve, reject, timer })
      try { socket.send(JSON.stringify({ id, method, params })) }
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
      if (credentials) {
        Object.assign(input, { apiKey: credentials.apiKey, timestamp: Date.now(), recvWindow: 5_000 })
        const payload = Object.keys(input).sort().map(key => `${key}=${input[key]}`).join('&')
        input.signature = await binanceSignature(payload, credentials.apiSecret)
      }
      return await send(socket, method, input)
    } catch (error) {
      if (error?.status === 418 || error?.status === 429) throw error
    }
  }

  return { request, read, close() { closed = true; if (connection) disconnect(connection, false) } }
}
