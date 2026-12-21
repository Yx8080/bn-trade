import { hyperliquidFills, hyperliquidPositions, parseHyperliquidPayload } from './hyperliquid-source.js'

export const hyperliquidWsUrl = 'wss://api.hyperliquid.xyz/ws'
const positionChannel = 'allDexsClearinghouseState'
const fillChannel = 'userFills'
const channels = [positionChannel, fillChannel]
const connectTimeout = 10_000
const heartbeatInterval = 20_000
const idleTimeout = 45_000
const snapshotGrace = 6_000
const historyLookback = 24 * 60 * 60 * 1000

export function createHyperliquidStream({ openSocket, receive, disconnected, now }) {
  const wanted = new Map()
  let current
  let attempts = 0
  let retryAt = 0

  function closeSocket(socket) {
    if (!socket) return
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
    if (socket.readyState < 2) socket.close()
  }

  function disconnect(retry = false) {
    const previous = current
    current = undefined
    closeSocket(previous?.socket)
    if (retry) retryAt = now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6))
    if (previous?.wallets.size) disconnected([...previous.wallets.keys()])
  }

  function subscriptions(connection) {
    const { wallets, socket } = connection
    function send(method, user) {
      for (const type of channels) {
        socket.send(JSON.stringify({ method, subscription: { type, user, ...(type === fillChannel && { aggregateByTime: false }) } }))
      }
    }
    for (const user of wallets.keys()) {
      if (wanted.has(user)) continue
      send('unsubscribe', user)
      wallets.delete(user)
    }
    for (const user of wanted.keys()) {
      if (wallets.has(user)) continue
      send('subscribe', user)
      wallets.set(user, { positionsReady: false, fillsSince: null, bridged: false })
    }
  }

  function message(connection, raw) {
    if (current !== connection || typeof raw !== 'string') return
    const at = now()
    const { channel, data } = parseHyperliquidPayload(raw) ?? {}
    connection.lastMessage = at
    if (!channels.includes(channel) || typeof data?.user !== 'string') return
    const address = data.user.toLowerCase()
    const wallet = connection.wallets.get(address)
    if (!wallet || !wanted.has(address)) return
    if (channel === positionChannel) {
      const markets = data.clearinghouseStates
      if (!Array.isArray(markets) || markets.some(market => !Array.isArray(market) || typeof market[0] !== 'string') ||
        !markets.some(([dex]) => dex === '') || new Set(markets.map(([dex]) => dex)).size !== markets.length) {
        throw new Error('Hyperliquid returned an incomplete position snapshot')
      }
      const positions = markets.flatMap(([dex, state]) => hyperliquidPositions(state, dex))
      wallet.positionsReady = true
      receive(address, { positions, positionsAt: at })
    } else {
      const fills = hyperliquidFills(data.fills, at - historyLookback, at + 30_000)
      const live = wallet.bridged && wallet.fillsSince !== null && data.isSnapshot !== true
      wallet.fillsSince ??= at
      receive(address, { fills, fillsAt: at, live })
    }
    attempts = 0
  }

  async function connect(at) {
    const connection = { startedAt: at, lastMessage: at, lastPing: at, wallets: new Map(), socket: undefined }
    current = connection
    try {
      const socket = await openSocket(hyperliquidWsUrl)
      if (current !== connection) { closeSocket(socket); return }
      connection.socket = socket
      const lost = () => { if (current === connection) disconnect(true) }
      socket.onerror = socket.onclose = lost
      socket.onopen = () => {
        if (current !== connection) return
        connection.lastMessage = connection.lastPing = now()
        try { subscriptions(connection) } catch { lost() }
      }
      socket.onmessage = ({ data }) => {
        try { message(connection, data) } catch { lost() }
      }
      if (socket.readyState === 1) socket.onopen()
      else if (socket.readyState >= 2) lost()
    } catch {
      if (current === connection) disconnect(true)
    }
  }

  return {
    sync(addresses, at) {
      const next = new Set(addresses)
      for (const address of wanted.keys()) if (!next.has(address)) wanted.delete(address)
      for (const address of next) if (!wanted.has(address)) wanted.set(address, at)
      if (!wanted.size) { disconnect(); return }
      if (!current) {
        if (at >= retryAt) void connect(at)
        return
      }
      const { socket, lastMessage, lastPing, startedAt } = current
      if (socket?.readyState !== 1) {
        if (at - startedAt >= connectTimeout) disconnect(true)
        return
      }
      if (at - lastMessage >= idleTimeout) { disconnect(true); return }
      try {
        subscriptions(current)
        if (at - lastPing >= heartbeatInterval) {
          socket.send(JSON.stringify({ method: 'ping' }))
          current.lastPing = at
        }
      } catch { disconnect(true) }
    },
    wallet: address => current?.wallets.get(address),
    waiting: (address, at) => wanted.has(address) && at - wanted.get(address) < snapshotGrace,
    close() {
      wanted.clear()
      disconnect()
      retryAt = 0
      attempts = 0
    },
  }
}
