import { paperIntervals } from './paper-futures-engine.js'

const server = 'wss://fstream.binance.com'
const positive = value => Number.isFinite(value) && value > 0
const fresh = (time, now) => Number.isSafeInteger(time) && now - 15_000 <= time && time <= now + 5000

function route(openSocket, path, receive) {
  let wanted = new Set()
  let subscribed = new Set()
  let socket
  let timer
  let generation = 0
  let connecting = false
  let attempts = 0
  let sequence = 0

  function disconnect() {
    generation++
    connecting = false
    clearTimeout(timer)
    timer = undefined
    subscribed.clear()
    if (!socket) return
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
    if (socket.readyState < 2) socket.close()
    socket = undefined
  }

  function retry() {
    disconnect()
    if (!wanted.size) return
    timer = setTimeout(() => { timer = undefined; void connect() }, Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6)))
    timer.unref()
  }

  function sync() {
    if (socket?.readyState !== 1) return
    function send(method, params) {
      if (params.length) socket.send(JSON.stringify({ method, params, id: ++sequence }))
    }
    try {
      send('UNSUBSCRIBE', [...subscribed].filter(stream => !wanted.has(stream)))
      send('SUBSCRIBE', [...wanted].filter(stream => !subscribed.has(stream)))
      subscribed = new Set(wanted)
    } catch { retry() }
  }

  async function connect() {
    if (!wanted.size || socket || timer || connecting) return
    const ticket = ++generation
    connecting = true
    try {
      const current = await openSocket(server + path + '/stream')
      if (ticket !== generation) { current.close(); return }
      connecting = false
      socket = current
      timer = setTimeout(retry, 10_000)
      timer.unref()
      const opened = () => { clearTimeout(timer); timer = undefined; sync() }
      current.onopen = opened
      current.onerror = current.onclose = retry
      current.onmessage = event => {
        if (typeof event.data !== 'string' || event.data.length > 32_000) return
        let body
        try { body = JSON.parse(event.data) } catch { return }
        if (body?.code != null) { retry(); return }
        if (wanted.has(body?.stream) && body.data) { attempts = 0; receive(body.data) }
      }
      if (current.readyState === 1) opened()
      else if (current.readyState >= 2) retry()
    } catch { if (ticket === generation) retry() }
  }

  return {
    update(streams) {
      wanted = new Set([...streams].slice(0, 1024))
      if (!wanted.size) disconnect()
      else if (socket) sync()
      else void connect()
    },
    close() { wanted.clear(); disconnect() },
  }
}

export function createPaperMarketStream(openSocket, now) {
  if (!openSocket) return
  const books = new Map()
  const marks = new Map()
  const bars = new Map()
  const barKey = ({symbol, interval}) => `${symbol}:${interval}`

  function receive(data) {
    if (data.st != null && Number(data.st) !== 1) return
    const symbol = data.s
    if (data.e === 'bookTicker') {
      const bid = Number(data.b), ask = Number(data.a), time = data.T ?? data.E
      if (positive(bid) && positive(ask) && ask >= bid && fresh(time, now()) && time >= (books.get(symbol)?.time ?? 0)) {
        books.set(symbol, { bid, ask, time })
      }
    } else if (data.e === 'markPriceUpdate') {
      const mark = Number(data.p), time = data.E
      if (positive(mark) && fresh(time, now()) && time >= (marks.get(symbol)?.time ?? 0)) marks.set(symbol, { mark, time })
    } else if (data.e === 'kline' && data.k?.x === true) {
      const { i: interval, t: openTime, T: closeTime, o, h, l, c, v } = data.k
      const step = paperIntervals[interval]
      const [open, high, low, close, volume] = [o, h, l, c, v].map(Number)
      if (!step || !Number.isSafeInteger(openTime) || openTime < 0 || openTime % step !== 0 || closeTime !== openTime + step - 1
        || closeTime > now() + 5000 || ![open, high, low, close].every(positive) || high < Math.max(open, close)
        || low > Math.min(open, close) || typeof v !== 'string' || !Number.isFinite(volume) || volume < 0) return
      const key = barKey({symbol, interval})
      const history = bars.get(key) ?? new Map()
      history.set(openTime, { openTime, closeTime, open, high, low, close, volume })
      if (history.size > 120) history.delete(Math.min(...history.keys()))
      bars.set(key, history)
    }
  }

  const publicFeed = route(openSocket, '/public', receive)
  const marketFeed = route(openSocket, '/market', receive)
  return {
    update(configs) {
      const symbols = new Set(configs.map(config => config.symbol))
      const pairs = new Set(configs.map(barKey))
      for (const symbol of books.keys()) if (!symbols.has(symbol)) books.delete(symbol)
      for (const symbol of marks.keys()) if (!symbols.has(symbol)) marks.delete(symbol)
      for (const pair of bars.keys()) if (!pairs.has(pair)) bars.delete(pair)
      publicFeed.update([...symbols].map(symbol => symbol.toLowerCase() + '@bookTicker'))
      marketFeed.update([...symbols].map(symbol => symbol.toLowerCase() + '@markPrice@1s')
        .concat([...pairs].map(pair => pair.toLowerCase().replace(':', '@kline_'))))
    },
    quote(symbol) {
      const book = books.get(symbol), mark = marks.get(symbol), observedAt = now()
      if (book && mark && fresh(book.time, observedAt) && fresh(mark.time, observedAt)) {
        return { observedAt, bookTime: book.time, markTime: mark.time, bid: book.bid, ask: book.ask, mark: mark.mark }
      }
    },
    candles(config, from, through) {
      const history = bars.get(barKey(config))
      if (!history) return
      const result = []
      for (let t = from; t <= through; t += paperIntervals[config.interval]) {
        const candle = history.get(t)
        if (!candle) return
        result.push(candle)
      }
      return result
    },
    close() { publicFeed.close(); marketFeed.close() },
  }
}
