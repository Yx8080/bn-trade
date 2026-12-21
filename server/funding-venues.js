import { inflateRawSync } from 'node:zlib'
import { isDecimal, isPositiveDecimal } from '../worker/trading.js'
import { fetchHyperliquidInfo } from './hyperliquid-source.js'
import { hyperliquidWsUrl } from './hyperliquid-stream.js'

const hour = 3_600_000
const okxMaxAge = 110_000
const hlMaxAge = 15_000
const refreshMarkets = 300_000

function backoff(failures) {
  return Math.min(60_000, 1000 * 2 ** Math.min(6, failures))
}

// One connection per venue, shared by the dashboard and the background detector.
function marketStream(open, address, maxSilence, subscribe, receive, reset) {
  let socket, connecting
  let stopped = false
  let opened = 0, received = 0, retryAt = 0, failures = 0, pingAt = 0

  function disconnect() {
    const current = socket
    socket = undefined
    received = 0
    if (!current) return
    current.onclose = current.onerror = current.onopen = current.onmessage = null
    if (current.readyState < 2) current.close()
    reset()
  }

  function retry() {
    disconnect()
    retryAt = Date.now() + backoff(failures++)
  }

  async function connect() {
    try {
      const current = await open(address)
      if (stopped) { current.close(); return }
      socket = current
      opened = Date.now()
      pingAt = opened + 20_000
      current.onerror = current.onclose = retry
      current.onopen = () => {
        try { subscribe(current) } catch { retry() }
      }
      current.onmessage = event => {
        if (event.data === 'pong') return
        try {
          if (typeof event.data !== 'string' || event.data.length > 2_000_000) return retry()
          const message = JSON.parse(event.data)
          if (message.event === 'error' || message.channel === 'error') return retry()
          if (receive(message, Date.now())) {
            received = Date.now()
            if (received - opened > 10_000) failures = 0
          }
        } catch { retry() }
      }
      if (current.readyState === 1) current.onopen()
      else if (current.readyState >= 2) retry()
    } catch { if (!stopped) retry() }
  }

  return {
    live: () => !!received,
    restart: disconnect,
    tick(now) {
      if (socket && now - (received || opened) >= (received ? maxSilence : 15_000)) retry()
      if (socket?.readyState === 1 && now >= pingAt) {
        pingAt = now + 20_000
        try { socket.send(address === hyperliquidWsUrl ? '{"method":"ping"}' : 'ping') } catch { retry() }
      }
      if (!stopped && !socket && !connecting && now >= retryAt) {
        connecting = connect().finally(() => { connecting = undefined })
      }
    },
    close() { stopped = true; disconnect(); return connecting },
  }
}

function poll(read, apply) {
  let lastSuccess = 0, retryAt = 0, failures = 0, pending
  return {
    tick(now, interval, signal) {
      if (pending || now < retryAt || (lastSuccess && now - lastSuccess < interval)) return
      pending = read(signal).then(data => {
        if (signal.aborted) return
        apply(data, Date.now())
        failures = 0
        lastSuccess = Date.now()
      }).catch(error => {
        retryAt = Date.now() + (error?.status === 429 ? 60_000 : Math.max(5000, backoff(failures++)))
      }).finally(() => { pending = undefined })
    },
    pending: () => pending,
  }
}

function okxFeed({ fetchOkx, openMarkStream }, anomalies, notify) {
  let markets = new Set()
  let marks = new Map()
  const quotes = new Map()
  let dirty = false
  async function read(path, signal) {
    const url = new URL('/api/v5/public/' + path + '?instType=SWAP', 'https://www.okx.com')
    const response = await fetchOkx(url, { method: 'GET', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) })
    if (!response.ok) throw response
    const result = await response.json()
    if (result.code !== '0' || !Array.isArray(result.data) || !result.data.length) throw Error('OKX funding metadata')
    return result.data
  }
  const instruments = poll(signal => read('instruments', signal), rows => {
    const next = new Set(rows.filter(r => r?.state === 'live' && r.instCategory === '1'
      && r.ruleType === 'normal' && r.settleCcy === 'USDT' && r.instId?.endsWith('-USDT-SWAP')).map(r => r.instId))
    if (!next.size) throw Error('OKX funding instruments')
    if (next.size === markets.size && [...next].every(s => markets.has(s))) return
    markets = next
    for (const symbol of quotes.keys()) if (!markets.has(symbol)) quotes.delete(symbol)
    stream.restart()
  })
  // One batch for all mark prices. A mark update must never count as a funding tick.
  const prices = poll(signal => read('mark-price', signal), rows => {
    marks = new Map(rows.filter(r => isPositiveDecimal(r?.markPx)).map(r => [r.instId, r]))
    notify()
  })
  const stream = marketStream(openMarkStream, 'wss://ws.okx.com/ws/v5/public', okxMaxAge, socket => {
    const args = [...markets].map(instId => ({ channel: 'funding-rate', instId }))
    for (let i = 0; i < args.length; i += 100) {
      socket.send(JSON.stringify({ op: 'subscribe', args: args.slice(i, i + 100) }))
    }
  }, (message, now) => {
    if (message.arg?.channel !== 'funding-rate' || !Array.isArray(message.data)) return
    let accepted = false
    for (const r of message.data) {
      const symbol = r?.instId
      if (!markets.has(symbol) || r.settState === 'processing' || !isDecimal(r.fundingRate)) continue
      const time = Number(r.ts), nextFundingTime = Number(r.fundingTime)
      const intervalHours = (Number(r.nextFundingTime) - nextFundingTime) / hour
      const rate = Number(r.fundingRate)
      if (!Number.isFinite(rate) || !Number.isSafeInteger(time) || time > now + 10_000 || now - time >= okxMaxAge
        || !Number.isSafeInteger(nextFundingTime) || nextFundingTime <= Math.max(time, now)
        || !Number.isSafeInteger(intervalHours) || intervalHours < 1 || intervalHours > 24
        || time <= (quotes.get(symbol)?.time ?? 0)) continue
      quotes.set(symbol, { symbol, rate, nextFundingTime, intervalHours, time })
      dirty = accepted = true
    }
    return accepted
  }, () => {
    dirty = false
    quotes.clear()
    anomalies?.resetHistory('okx')
    notify()
  })

  return {
    tick(now, signal) {
      instruments.tick(now, refreshMarkets, signal)
      prices.tick(now, 5_000, signal)
      if (markets.size) stream.tick(now)
      if (dirty) {
        dirty = false
        anomalies?.observeMarkets('okx', quotes, now)
        notify()
      }
    },
    snapshot(now) {
      const rows = []
      let updatedAt = 0
      for (const q of quotes.values()) {
        if (now - q.time >= okxMaxAge || q.nextFundingTime <= now) continue
        const mark = marks.get(q.symbol)
        const markPrice = mark && now - mark.ts < 15_000 && mark.ts <= now + 10_000 ? mark.markPx : null
        rows.push({ ...q, platform: 'okx', markPrice })
        updatedAt = Math.max(updatedAt, q.time)
      }
      return { rows, updatedAt, source: 'websocket', stale: !stream.live() || rows.length < markets.size }
    },
    close: () => Promise.all([stream.close(), instruments.pending(), prices.pending()]),
  }
}

function hyperliquidFeed({ fetchHyperliquid, openHyperliquidSocket, clocks }, anomalies, notify) {
  let universe = []
  let contexts = []
  let quotes = new Map()
  let updatedAt = 0
  let source = 'rest'
  function update(data, receivedAt, feed) {
    const now = clocks?.hyperliquid.now() ?? receivedAt
    const next = new Map()
    const nextFundingTime = (Math.floor(now / hour) + 1) * hour
    for (const [index, name] of universe.entries()) {
      if (!name) continue
      const ctx = data[index]
      if (!isDecimal(ctx?.funding) || !Number.isFinite(Number(ctx.funding)) || !isPositiveDecimal(ctx.markPx)) continue
      next.set(name, { platform: 'hyperliquid', symbol: name, rate: Number(ctx.funding),
        markPrice: ctx.markPx, nextFundingTime, intervalHours: 1, time: now })
    }
    if (!next.size) throw Error('Hyperliquid funding quotes')
    quotes = next
    updatedAt = now
    source = feed
    if (feed === 'websocket') anomalies?.observeMarkets('hyperliquid', quotes, now)
    notify()
  }
  // pac is positional, including delisted slots. Never apply deltas to REST
  // data or to the snapshot of a previous connection.
  const stream = marketStream(openHyperliquidSocket, hyperliquidWsUrl, hlMaxAge, socket => {
    socket.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'pac' } }))
  }, (message, now) => {
    if (message.channel !== 'pac') return
    const payload = JSON.parse(inflateRawSync(Buffer.from(message.data, 'base64'), { maxOutputLength: 4_000_000 }))
    const batch = payload.find(([dex]) => dex === '')?.[1]
    if (!Array.isArray(batch) || batch.length !== universe.length) throw Error('Hyperliquid universe changed')
    contexts = batch.map((delta, i) => ({ ...contexts[i], ...delta }))
    update(contexts, now, 'websocket')
    return true
  }, () => {
    contexts = []
    anomalies?.resetHistory('hyperliquid')
    notify()
  })
  const metadata = poll(signal => fetchHyperliquidInfo(fetchHyperliquid, { type: 'metaAndAssetCtxs' }, signal),
    ([meta, data], now) => {
      if (!Array.isArray(meta?.universe) || !Array.isArray(data) || meta.universe.length !== data.length) {
        throw Error('Hyperliquid funding metadata')
      }
      const names = meta.universe.map(r => !r?.isDelisted && typeof r?.name === 'string' ? r.name : null)
      if (!names.some(Boolean)) throw Error('Hyperliquid instruments')
      if (universe.length !== names.length || names.some((name, i) => universe[i] !== name)) {
        stream.restart()
        universe = names
      }
      if (!stream.live()) update(data, now, 'rest')
    })
  return {
    tick(now, signal) {
      if (universe.length) stream.tick(now)
      metadata.tick(now, stream.live() ? refreshMarkets : 10_000, signal)
    },
    snapshot(localTime) {
      const now = clocks?.hyperliquid.now() ?? localTime
      const fresh = now - updatedAt < hlMaxAge
      const rows = fresh ? [...quotes.values()].filter(q => q.nextFundingTime > now) : []
      return { rows, updatedAt, source, stale: !rows.length || (source === 'websocket' && !stream.live()) }
    },
    close: () => Promise.all([stream.close(), metadata.pending()]),
  }
}

export function createFundingVenues(context, anomalies, notify) {
  const feeds = {}
  if (context.fetchOkx && context.openMarkStream) feeds.okx = okxFeed(context, anomalies, notify)
  if (context.fetchHyperliquid && context.openHyperliquidSocket) {
    feeds.hyperliquid = hyperliquidFeed(context, anomalies, notify)
  }
  return feeds
}
