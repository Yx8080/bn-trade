// Public market streams only. The server owns these connections so the signal
// scanner keeps the same prices even when every browser tab has been closed.
const alphaUrl = 'wss://nbstream.binance.com/w3w/wsa/stream/stream'
const futuresUrl = 'wss://fstream.binance.com/market/stream'
const tickerStream = 'came@allTokens@ticker24'

function numeric(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}
function addressKey(value) {
  if (typeof value !== 'string') return
  // EVM checksums may differ. Do not fold case on base58 addresses.
  return value.startsWith('0x') ? value.toLowerCase() : value
}
const recent = (time, at) => Number.isSafeInteger(time) && time <= at + 5000 && at - time < 15_000

function channel(openSocket, url, receive, now) {
  let socket, opening, params = [], failures = 0, next = 0, connectedAt = 0, receivedAt = 0
  let closed = false

  function disconnect() {
    receivedAt = 0
    if (!socket) return
    const old = socket
    socket = undefined
    old.onopen = old.onmessage = old.onerror = old.onclose = null
    if (old.readyState < 2) old.close()
  }
  function retry() {
    disconnect()
    next = now() + Math.min(60_000, 1000 * 2 ** Math.min(failures++, 6))
  }
  function subscribe() {
    try { socket.send(JSON.stringify({ method: 'SUBSCRIBE', params, id: 1 })) }
    catch { retry() }
  }
  async function connect() {
    const ws = await openSocket(url)
    if (closed || !params.length) { ws.close(); return }
    socket = ws
    connectedAt = now()
    ws.onopen = subscribe
    ws.onclose = ws.onerror = retry
    ws.onmessage = event => {
      if (socket !== ws || typeof event.data !== 'string' || event.data.length > 2_000_000) return
      let message
      try { message = JSON.parse(event.data) } catch { return }
      if (message?.code != null && message.code !== 0) { retry(); return }
      const at = now()
      if (receive(message?.data ?? message, at)) {
        receivedAt = at
        if (at - connectedAt >= 10_000) failures = 0
      }
    }
    if (ws.readyState === 1) subscribe()
    else if (ws.readyState >= 2) retry()
  }
  return {
    watch(names) {
      if (names.length === params.length && names.every((name, i) => name === params[i])) return
      params = names
      disconnect()
      next = 0
    },
    tick(at) {
      if (!openSocket || closed || !params.length) return false
      if (socket && at - (receivedAt || connectedAt) > 15_000) retry()
      if (!socket && !opening && at >= next) {
        opening = connect().catch(retry).finally(() => { opening = undefined })
      }
      return !!receivedAt && at - receivedAt < 10_000
    },
    close() {
      closed = true
      disconnect()
      return opening
    },
  }
}

export function createAlphaLive(openSocket, now = Date.now) {
  const tokens = new Map(), trades = new Map()
  const ticks = new Map()
  const addresses = new Map(), symbols = new Map()
  let lastSnapshotAt = 0

  const alpha = channel(openSocket, alphaUrl, (message, at) => {
    if (message?.e !== 'tickerList' || !Array.isArray(message.d)) return false
    let fresh = false
    for (const item of message.d) {
      if (!recent(item?.t, at) || !(numeric(item.p) > 0)) continue
      fresh = true
      const id = addresses.get(addressKey(item.ca))
      if (!id || (item.aid && item.aid !== id) || tokens.get(id)?.liveAt >= item.t) continue
      const quote = { price: Number(item.p), liveAt: item.t }
      for (const [key, field] of [['mc', 'marketCap'], ['fdv', 'fdv'], ['pc24', 'change24h'], ['vol24', 'volume24h']]) {
        const value = numeric(item[key])
        if (value != null && (key === 'pc24' || value > 0 || (key === 'vol24' && value === 0))) quote[field] = value
      }
      tokens.set(id, quote)
    }
    return fresh
  }, now)

  const futures = channel(openSocket, futuresUrl, (trade, at) => {
    if (trade?.e !== 'aggTrade' || !symbols.has(trade.s) || (trade.st != null && Number(trade.st) !== 1)
      || !recent(trade.T, at) || !Number.isSafeInteger(trade.a) || !(numeric(trade.p) > 0)) return false
    const last = trades.get(trade.s)
    if (last && (trade.T < last.time || (trade.T === last.time && trade.a <= last.id))) return false
    const tick = { time: trade.T, id: trade.a, price: Number(trade.p) }
    trades.set(trade.s, tick)
    if (!ticks.has(trade.s)) ticks.set(trade.s, [])
    ticks.get(trade.s).push(tick)
    return true
  }, now)

  function watch(rows) {
    const previous = new Map(addresses), oldSymbols = new Map(symbols)
    addresses.clear()
    symbols.clear()
    for (const row of rows) {
      const key = addressKey(row.address + '@' + row.chainId)
      if (previous.get(key) !== row.alphaId) tokens.delete(row.alphaId)
      if (row.address && row.chainId) addresses.set(key, row.alphaId)
      for (const pair of row.contracts) {
        if (!['USDT', 'USDC'].includes(pair.quoteAsset)) continue
        if (oldSymbols.get(pair.symbol) !== row.alphaId) {
          trades.delete(pair.symbol)
          ticks.delete(pair.symbol)
        }
        symbols.set(pair.symbol, row.alphaId)
      }
    }
    const ids = new Set(addresses.values())
    for (const id of tokens.keys()) if (!ids.has(id)) tokens.delete(id)
    for (const symbol of trades.keys()) if (!symbols.has(symbol)) trades.delete(symbol)
    alpha.watch(addresses.size ? [tickerStream] : [])
    futures.watch([...symbols.keys()].sort().map(symbol => symbol.toLowerCase() + '@aggTrade'))
  }

  function merge(data, at) {
    const sources = { alpha: alpha.tick(at), futures: futures.tick(at) }
    const reconcile = data.fetchedAt > lastSnapshotAt
    lastSnapshotAt = data.fetchedAt
    const rows = data.rows.map(row => {
      const token = tokens.get(row.alphaId)
      // The list has no per-token timestamp. Only a newly fetched list can
      // replace a quote. A gap or reconnect alone must never rewind prices.
      if (reconcile && token && row.price && data.fetchedAt - token.liveAt >= (sources.alpha ? 60_000 : 10_000)) {
        tokens.delete(row.alphaId)
      }
      const contracts = row.contracts.map(pair => {
        const trade = trades.get(pair.symbol)
        if (!trade) return pair
        if (pair.time ? trade.time < pair.time : data.fetchedAt - trade.time > 5000 && pair.price != null) {
          trades.delete(pair.symbol)
          return pair
        }
        return { ...pair, price: trade.price, time: trade.time, liveAt: trade.time }
      })
      return { ...row, ...tokens.get(row.alphaId), contracts }
    })
    return { ...data, rows, sources }
  }

  function takeTicks() {
    const frame = new Map(ticks)
    ticks.clear()
    return frame
  }
  return { watch, merge, takeTicks, close: () => Promise.allSettled([alpha.close(), futures.close()]) }
}
