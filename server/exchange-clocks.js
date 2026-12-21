const freshness = 120_000
const validTime = t => Number.isSafeInteger(t) && t > 0
const mono = () => performance.now()

// A sample locates exchange epoch time on the monotonic timeline. The wall
// clock only supplies the diagnostic offset and detects jumps. Keep the last
// anchor for exits even when the sample is too old to authorize a new entry.
export function createFundingClock(read, monotonic = mono) {
  let samples = []
  let anchor

  function select(wall, tick) {
    samples = samples.filter(s => tick >= s.tick && tick - s.tick <= freshness
      && Math.abs(wall - s.at - (tick - s.tick)) <= 20)
    const best = samples.reduce((a, b) => !a || b.rttMs <= a.rttMs ? b : a, null)
    if (best) anchor = best
    return best
  }

  function now() {
    return anchor ? Math.round(anchor.origin + monotonic()) : Date.now()
  }

  async function sync() {
    const start = Date.now(), sent = monotonic()
    const { serverTime } = await read()
    const at = Date.now(), tick = monotonic()
    const rttMs = Math.ceil(tick - sent)
    if (!validTime(serverTime) || rttMs < 0 || rttMs > 200 || Math.abs(at - start - rttMs) > 20) return false
    const origin = serverTime - (sent + tick) / 2
    samples.push({ at, tick, origin, rttMs })
    select(at, tick)
    return true
  }

  function status(wall = Date.now(), tick = monotonic()) {
    const fresh = select(wall, tick)
    return { state: fresh ? 'synced' : anchor ? 'holdover' : 'local',
      at: anchor?.at ?? null, rttMs: anchor?.rttMs ?? null, offsetMs: anchor ? Math.round(anchor.origin + tick) - wall : 0 }
  }
  function current() {
    const { state, ...sample } = status()
    return state === 'synced' ? sample : null
  }

  return { sync, now, current, status }
}

// Hyperliquid book.time dates the snapshot, not the HTTP response. Its HTTPS
// Date header has second precision. Intersect the possible UTC intervals over
// several round trips, and only use Binance's precise UTC if it fits the range.
function createHyperliquidClock(read, binance) {
  let samples = []
  let anchor
  function range(tick) {
    samples = samples.filter(s => tick - s.tick <= freshness)
    if (!samples.length) return null
    return { lower: Math.max(...samples.map(s => s.lower)), upper: Math.min(...samples.map(s => s.upper)) }
  }
  async function sync() {
    const sent = mono()
    const { second, bookTime } = await read()
    const tick = mono(), rttMs = Math.ceil(tick - sent)
    if (!validTime(second) || !validTime(bookTime) || bookTime < second - 5000 || bookTime >= second + 1000
      || rttMs < 0 || rttMs > 500) return false
    const lower = Math.max(second, bookTime) - tick
    const upper = second + 1000 - sent
    const bounds = range(tick)
    if (bounds && (upper < bounds.lower || lower > bounds.upper)) return false
    samples.push({ lower, upper, tick, rttMs, at: Date.now() })
    now()
    return true
  }
  function status(wall = Date.now(), tick = mono(), base = binance.status(wall, tick)) {
    const bounds = range(tick)
    const common = base.state !== 'local'
    const reference = wall + base.offsetMs - tick
    let state
    if (bounds) {
      const { lower, upper } = bounds
      if (common && reference >= lower && reference <= upper) {
        anchor = reference
        state = base.state === 'synced' ? 'verified' : 'holdover'
      } else {
        if (anchor == null || anchor < lower || anchor > upper) anchor = (lower + upper) / 2
        state = 'coarse'
      }
    } else if (common) {
      anchor = reference
      state = base.state === 'synced' ? 'shared' : 'holdover'
    } else state = anchor == null ? 'local' : 'holdover'
    const last = samples.at(-1)
    return { state, at: last?.at ?? null, rttMs: last?.rttMs ?? null,
      offsetMs: anchor == null ? 0 : Math.round(anchor + tick) - wall }
  }
  function now() {
    const wall = Date.now()
    return wall + status(wall).offsetMs
  }
  return { sync, now, status }
}

// One pair per local API process. Never issue a time request in the order path.
export function createExchangeClocks({ fetchBinance, fetchHyperliquid }) {
  const lifetime = new AbortController()
  async function request(send, url, body) {
    const response = await send(new URL(url), {
      method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error',
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(4000)]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw response
    }
    return response
  }
  const binance = createFundingClock(async () =>
    (await request(fetchBinance, 'https://fapi.binance.com/fapi/v1/time')).json())
  const hyperliquid = createHyperliquidClock(async () => {
    const response = await request(fetchHyperliquid, 'https://api.hyperliquid.xyz/info', { type: 'l2Book', coin: 'BTC' })
    return { second: Date.parse(response.headers.get('date')), bookTime: (await response.json()).time }
  }, binance)

  function maintain(clock) {
    let next = 0, pending = false
    return () => {
      if (pending || lifetime.signal.aborted || mono() < next) return
      pending = true
      clock.sync().then(ok => {
        next = mono() + (ok ? 30_000 : 3000)
      }).catch(error => {
        const retry = Number(error?.headers?.get?.('retry-after')) * 1000
        const restricted = [403, 418, 429, 451].includes(error?.status)
        next = mono() + Math.max(restricted ? 60_000 : 5000, retry || 0)
      }).finally(() => { pending = false })
    }
  }
  const syncBinance = maintain(binance), syncHyperliquid = maintain(hyperliquid)
  const timer = setInterval(() => {
    syncBinance()
    if (fetchHyperliquid) syncHyperliquid()
  }, 1000)
  timer.unref()
  function status(wall = Date.now()) {
    const tick = mono()
    const base = binance.status(wall, tick)
    return { binance: base, hyperliquid: hyperliquid.status(wall, tick, base) }
  }
  return { binance, hyperliquid, status,
    close() { clearInterval(timer); lifetime.abort() } }
}
