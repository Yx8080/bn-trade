import { futuresBase } from '../worker/futures.js'
import { apiErrorResponse, binanceRequest, invalidData, isDecimal, jsonResponse } from '../worker/trading.js'

const hour = 3_600_000
const symbolPattern = /^[\p{L}\p{N}_]{1,48}$/u
// One all-market request per checkpoint at most. The 1000-row endpoint has
// a separate 100 requests / 5 min / IP limit. Never queue missed checkpoints.
const checkpoints = [
  ...Array.from({ length: 21 }, (_, i) => i * 50),
  ...Array.from({ length: 10 }, (_, i) => 1100 + i * 100),
  ...Array.from({ length: 12 }, (_, i) => 2250 + i * 250),
  ...Array.from({ length: 10 }, (_, i) => 5500 + i * 500),
  12_000, 15_000, 20_000, 30_000, 45_000, 65_000, 90_000, 120_000, 180_000,
]
const backfillChecks = [0, 2000, 15_000, 65_000, 180_000]

export function createFundingSettlements(env, funding, currentClock) {
  const exchangeNow = env.clocks?.binance.now ?? (() => Date.now() + (currentClock()?.offsetMs ?? 0))
  const store = () => env.orderStore.fundingLatency
  const lifetime = new AbortController()
  // Use only public HTTP even when the trading transport supports WS reads.
  const rest = { fetchBinance: (url, init) => env.fetchBinance(url, { ...init,
    signal: AbortSignal.any([lifetime.signal, init.signal]) }) }
  let timer
  let pending = false
  let round
  let retryAt = 0
  let checkedPeriod = null
  let historyError = false
  let storageError = false

  async function checkHistory(period) {
    const sentAt = exchangeNow()
    const rows = await binanceRequest(rest, futuresBase, '/fapi/v1/fundingRate', {
      params: { startTime: period, endTime: period + 59_999, limit: 1000 },
    })
    const receivedAt = exchangeNow()
    if (lifetime.signal.aborted) return
    if (!Array.isArray(rows)) throw invalidData()
    if (!currentClock() || receivedAt < sentAt || sentAt < period || sentAt < round.previousAt) round.timed = false
    const rates = rows.filter(row => typeof row?.symbol === 'string' && symbolPattern.test(row.symbol)
      && (row.rateType == null || row.rateType === 'Regular') && isDecimal(row.fundingRate)
      && Number.isSafeInteger(row.fundingTime) && row.fundingTime >= period && row.fundingTime < period + 60_000
      && !round.complete.has(row.symbol))
    checkedPeriod = period
    historyError = rows.length >= 1000
    // A complete response without this symbol is a useful comparison. It
    // does not establish the instant the exchange published or paid it.
    const poll = round.timed ? { sentAt, receivedAt, previousMissAt: round.previousAt } : null
    round.previousAt = historyError ? null : receivedAt
    if (!rates.length) return
    try {
      store().rates(period, rates, poll)
      for (const row of rates) {
        if (Number(row.markPrice) > 0 && Number.isFinite(Number(row.markPrice))) round.complete.add(row.symbol)
      }
    } catch {
      storageError = true
      round.timed = false
    }
  }

  function wakeIn(ms) {
    timer = setTimeout(tick, Math.max(1, Math.min(3000, ms)))
    timer.unref()
  }

  function tick() {
    if (lifetime.signal.aborted || pending) return
    clearTimeout(timer)
    const now = exchangeNow()
    const period = Math.floor(now / hour) * hour
    const elapsed = now - period
    const untilNext = hour - elapsed
    if (!funding.running()) return wakeIn(untilNext)
    // Correcting the clock backwards must not restart an already sampled hour.
    if (round?.period > period) return wakeIn(untilNext)
    if (round?.period !== period) {
      // Late startup can recover the rate, never a first observation.
      const timed = (round?.period === period - hour || elapsed === 0) && elapsed < 100 && !!currentClock()
      round = { period, timed, last: -1, previousAt: null, complete: new Set() }
      historyError = storageError = false
    }
    // Do not let a cold-start backfill block the next hourly boundary.
    if (untilNext <= 15_000) return wakeIn(untilNext)
    if (now < retryAt) return wakeIn(retryAt - now)
    const checks = round.timed ? checkpoints : backfillChecks
    const checkpoint = checks.findLast(ms => ms <= elapsed)
    if (checkpoint <= round.last) {
      const next = checks.find(ms => ms > round.last) ?? hour
      return wakeIn(next - elapsed)
    }
    round.last = checkpoint
    pending = true
    checkHistory(period).catch(error => {
      historyError = true
      round.timed = false
      const header = error?.headers?.['Retry-After']
      const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - exchangeNow()
      const restricted = [403, 418, 429, 451].includes(error?.status)
      retryAt = exchangeNow() + Math.max(restricted ? 60_000 : 10_000, delay || 0)
    }).finally(() => {
      pending = false
      tick()
    })
  }

  wakeIn(hour - exchangeNow() % hour)

  function handle(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    if (lifetime.signal.aborted) return jsonResponse({ message: '资金费监测已关闭。' }, 503)
    try {
      const symbol = new URL(request.url).searchParams.get('symbol')?.trim().toUpperCase()
      if (symbol && !symbolPattern.test(symbol)) return jsonResponse({ message: '请输入有效合约。' }, 400)
      funding.start()
      tick()
      const now = exchangeNow()
      const period = Math.floor(now / hour) * hour
      const rows = symbol ? store().contract(symbol, now - 30 * 24 * hour) : store().period(period)
      return jsonResponse({ period, now, checkedPeriod, historyError, storageError, rows: rows.map(row => ({
        ...row, firstSeenMs: row.pollReceivedAt == null ? null : row.pollReceivedAt - row.scheduledAt,
      })) })
    } catch (error) { return apiErrorResponse(error) }
  }

  function close() {
    clearTimeout(timer)
    lifetime.abort()
  }
  return { handle, close }
}
