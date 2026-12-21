import { createHmac, randomBytes } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { ping } from 'undici'
import { announcementTopic, createInstrumentTracker, instrumentTypes, parseAnnouncement, parseContract } from './news-events.js'

const pongs = channel('undici:websocket:pong')
const contractsUrl = 'wss://fstream.binance.com/market/stream'
const okxUrl = 'wss://ws.okx.com/ws/v5/public'

function signedUrl(secret, now) {
  const query = new URLSearchParams({ random: randomBytes(16).toString('hex'), recvWindow: '30000',
    timestamp: String(now), topic: announcementTopic }).toString()
  const signature = createHmac('sha256', secret).update(query).digest('hex')
  return 'wss://api.binance.com/sapi/wss?' + query + '&signature=' + signature
}

// Quiet announcement streams can go hours without an event. Check the transport
// using WS control frames (Binance) or the text ping/pong protocol (OKX).
function connectFeed({ name, connect, subscribe, receive, status, sendPing }) {
  let stopped = false, attempts = 0
  let socket, retry, deadline, heartbeat
  let lastReply = 0
  const onPong = ({ websocket }) => {
    if (websocket === socket) { lastReply = Date.now(); attempts = 0 }
  }
  if (name !== 'instruments') pongs.subscribe(onPong)

  function disconnect() {
    clearTimeout(deadline)
    clearInterval(heartbeat)
    const old = socket
    socket = undefined
    if (!old) return
    old.onopen = old.onmessage = old.onerror = old.onclose = null
    if (old.readyState < 2) old.close()
  }
  function retryLater(state = 'reconnecting') {
    if (stopped || retry) return
    disconnect()
    status(name, state)
    const delay = state === 'rejected' ? 60_000 : Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6))
    retry = setTimeout(open, delay)
    retry.unref()
  }
  async function open() {
    retry = undefined
    if (stopped) return
    try {
      const ws = await connect()
      if (stopped) { ws.close(); return }
      socket = ws
      const subscribed = new Set()
      let ready = false
      const connected = () => {
        if (ready || socket !== ws) return
        ready = true
        clearTimeout(deadline)
        lastReply = Date.now()
        status(name, 'live')
        heartbeat = setInterval(() => {
          if (Date.now() - lastReply >= 38_000) { retryLater(); return }
          try {
            if (name === 'instruments') ws.send('ping')
            else sendPing(ws)
          } catch { retryLater() }
        }, 20_000)
        heartbeat.unref()
      }
      deadline = setTimeout(retryLater, 12_000)
      deadline.unref()
      ws.onerror = ws.onclose = () => { if (socket === ws) retryLater() }
      ws.onopen = () => {
        if (socket !== ws || !subscribe) return
        try { ws.send(JSON.stringify(subscribe)) } catch { retryLater() }
      }
      ws.onmessage = event => {
        if (socket !== ws || typeof event.data !== 'string' || event.data.length > 5_000_000) return
        lastReply = Date.now()
        if (ready) attempts = 0
        if (event.data === 'pong') return
        let frame
        try { frame = JSON.parse(event.data) } catch { return }
        if (!frame || typeof frame !== 'object') return
        if (frame.event === 'error' || frame.type === 'ERROR' ||
          (frame.code != null && ![0, '0', '00000000'].includes(frame.code))) {
          retryLater(frame.event === 'notice' ? 'reconnecting' : 'rejected')
          return
        }
        if (name === 'announcements' && frame.type === 'COMMAND') {
          if (frame.data !== 'SUCCESS' || frame.code !== '00000000') { retryLater('rejected'); return }
          if (frame.subType === 'REGISTER') {
            try { ws.send(JSON.stringify({ command: 'SUBSCRIBE', value: announcementTopic })) } catch { retryLater() }
          } else if (frame.subType === 'SUBSCRIBE') connected()
          return
        }
        if (name === 'contracts' && frame.id === 1 && frame.result === null) { connected(); return }
        if (name === 'instruments' && frame.event === 'subscribe' && frame.arg?.channel === 'instruments') {
          subscribed.add(frame.arg.instType)
          if (instrumentTypes.every(type => subscribed.has(type))) connected()
          return
        }
        receive(frame)
      }
      if (ws.readyState === 1) ws.onopen()
      else if (ws.readyState >= 2) retryLater()
    } catch { retryLater() }
  }
  void open()
  return () => {
    stopped = true
    clearTimeout(retry)
    disconnect()
    if (name !== 'instruments') pongs.unsubscribe(onPong)
  }
}

export function subscribeNews({ env, openSocket, fetchPublic, now = Date.now, status, publish, sendPing = ping }) {
  const apiKey = env.BINANCE_API_KEY?.trim()
  const secret = env.BINANCE_API_SECRET?.trim()
  const tracker = createInstrumentTracker()
  const lifetime = new AbortController()
  const stops = []
  const listen = feed => stops.push(connectFeed({ ...feed, status, sendPing }))
  const emit = event => { if (event) publish([event]) }

  if (apiKey && secret) {
    listen({ name: 'announcements', connect: () => openSocket(signedUrl(secret, now()), apiKey),
      receive: frame => emit(parseAnnouncement(frame, now())) })
  } else status('announcements', 'missing')
  listen({ name: 'contracts', connect: () => openSocket(contractsUrl),
    subscribe: { method: 'SUBSCRIBE', params: ['!contractInfo'], id: 1 },
    receive: frame => emit(parseContract(frame, now())) })
  listen({ name: 'instruments', connect: () => openSocket(okxUrl),
    subscribe: { op: 'subscribe', args: instrumentTypes.map(instType => ({ channel: 'instruments', instType })) },
    receive(frame) {
      if (frame.arg?.channel !== 'instruments' || !Array.isArray(frame.data)) return
      const items = tracker.update(frame.arg.instType, frame.data, now())
      if (items.length) publish(items)
    } })

  // One reference per market to identify what changed, never on the delivery path.
  async function seed(type) {
    try {
      const url = new URL('https://www.okx.com/api/v5/public/instruments?instType=' + type)
      const response = await fetchPublic(url, { redirect: 'error',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]) })
      if (!response.ok) { await response.body?.cancel(); return }
      const data = await response.json()
      if (!lifetime.signal.aborted && data?.code === '0' && Array.isArray(data.data)) tracker.seed(type, data.data)
    } catch { /* The channel can still report changes without a baseline. */ }
  }
  if (fetchPublic) for (const type of instrumentTypes) void seed(type)
  return () => {
    lifetime.abort()
    for (const stop of stops) stop()
  }
}
