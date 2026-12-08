const streamUrl = 'wss://fstream.binance.com/market/stream'
const displayInterval = 1_000

export type PriceStreamState = 'idle' | 'connecting' | 'live' | 'reconnecting'
export interface LatestTrade {
  symbol: string
  price: string
  time: number
}

export function createTradePriceStream(onTrades: (trades: LatestTrade[]) => void, onState: (state: PriceStreamState) => void) {
  let wanted = new Set<string>()
  let subscribed = new Set<string>()
  const latest = new Map<string, { time: number; id: number }>()
  const pending = new Map<string, LatestTrade>()
  let socket: WebSocket | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let state: PriceStreamState = 'idle'
  let attempts = 0
  let connectedAt = 0
  let messageId = 0
  let closed = false

  function report(next: PriceStreamState) {
    if (state === next) return
    state = next
    onState(next)
  }

  function disconnect() {
    clearTimeout(handshakeTimer)
    subscribed.clear()
    if (!socket) return
    const current = socket
    socket = undefined
    current.onopen = current.onmessage = current.onclose = current.onerror = null
    if (current.readyState < 2) current.close()
  }

  function reconnect() {
    if (connectedAt && Date.now() - connectedAt >= 10_000) attempts = 0
    disconnect()
    if (closed || !wanted.size || retryTimer !== undefined) return
    report('reconnecting')
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6))
    retryTimer = setTimeout(connect, delay)
  }

  function sync() {
    const current = socket
    if (current?.readyState !== 1) return
    const added = [...wanted].filter(symbol => !subscribed.has(symbol))
    const removed = [...subscribed].filter(symbol => !wanted.has(symbol))
    const send = (method: 'SUBSCRIBE' | 'UNSUBSCRIBE', symbols: string[]) => {
      if (!symbols.length) return
      current.send(JSON.stringify({ method, id: ++messageId, params: symbols.map(symbol => symbol.toLowerCase() + '@aggTrade') }))
    }
    try {
      send('UNSUBSCRIBE', removed)
      send('SUBSCRIBE', added)
      subscribed = new Set(wanted)
    } catch { reconnect() }
  }

  function receive(event: MessageEvent) {
    if (typeof event.data !== 'string' || event.data.length > 16_384) return
    let body
    try { body = JSON.parse(event.data) } catch { return }
    if (body?.code != null) { reconnect(); return }
    if (body?.result === null && typeof body.id === 'number') {
      clearTimeout(handshakeTimer)
      report('live')
      return
    }
    const trade = body?.data ?? body
    if (trade?.e !== 'aggTrade' || !wanted.has(trade.s) || (trade.st != null && Number(trade.st) !== 1)) return
    const { s: symbol, p: price, T: time, a: id } = trade
    if (typeof price !== 'string' || !/^\d+(?:\.\d+)?$/.test(price) || !Number.isFinite(Number(price)) || Number(price) <= 0
      || !Number.isSafeInteger(time) || time <= 0 || time > Date.now() + 10_000 || !Number.isSafeInteger(id) || id < 0) return
    const previous = latest.get(symbol)
    if (previous && (time < previous.time || (time === previous.time && id <= previous.id))) return
    latest.set(symbol, { time, id })
    pending.set(symbol, { symbol, price, time })
  }

  function connect() {
    retryTimer = undefined
    if (closed || !wanted.size || socket) return
    connectedAt = 0
    report(attempts ? 'reconnecting' : 'connecting')
    try {
      socket = new WebSocket(streamUrl)
      socket.onopen = () => { connectedAt = Date.now(); sync() }
      socket.onmessage = receive
      socket.onerror = socket.onclose = reconnect
      handshakeTimer = setTimeout(reconnect, 12_000)
    } catch { reconnect() }
  }

  const timer = setInterval(() => {
    if (!pending.size) return
    const trades = [...pending.values()]
    pending.clear()
    onTrades(trades)
  }, displayInterval)

  return {
    update(symbols: readonly string[]) {
      if (closed) return
      wanted = new Set(symbols)
      for (const symbol of latest.keys()) if (!wanted.has(symbol)) latest.delete(symbol)
      for (const symbol of pending.keys()) if (!wanted.has(symbol)) pending.delete(symbol)
      if (!wanted.size) {
        clearTimeout(retryTimer)
        retryTimer = undefined
        attempts = 0
        disconnect()
        report('idle')
      } else if (socket) sync()
      else if (retryTimer === undefined) connect()
    },
    close() {
      closed = true
      clearInterval(timer)
      clearTimeout(retryTimer)
      disconnect()
    },
  }
}
