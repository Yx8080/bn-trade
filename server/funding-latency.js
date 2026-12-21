import { futuresBase } from '../worker/futures.js'
import { ApiError, apiErrorResponse, binanceRequest, getTradingUser, jsonResponse } from '../worker/trading.js'
import { historyWeek, readHistoryRange } from './futures-history-range.js'
import { createExchangeClocks } from './exchange-clocks.js'
import { fundingTiming, median, withLedgerTimes } from './funding-timing.js'

export { createFundingClock } from './exchange-clocks.js'
export const fundingLatencyPath = '/api/futures/funding-latency'
const hour = 3_600_000
const targetMs = 250
const validTime = t => Number.isSafeInteger(t) && t > 0
const validSymbol = value => typeof value === 'string' && /^[\p{L}\p{N}_]{1,48}$/u.test(value)

export function latencyReport(samples, plans = []) {
  const rows = withLedgerTimes(samples, plans)
  const delays = []
  const booked = []
  let missing = 0
  let borderline = 0
  let clearWithin = 0
  const details = []
  for (const row of rows) {
    const { receivedAt, offsetMs, eventAt, transactionAt, scheduledAt, rttMs } = row
    const arrival = receivedAt != null && offsetMs != null ? receivedAt + offsetMs : null
    const uncertainty = rttMs == null ? null : Math.ceil(rttMs / 2)
    const valid = arrival != null && eventAt != null && uncertainty != null &&
      arrival >= transactionAt && arrival >= eventAt
    const fromSchedule = valid && scheduledAt != null && arrival >= scheduledAt ? arrival - scheduledAt : null
    row.fromSchedule = fromSchedule
    const fromTransaction = valid ? arrival - transactionAt : null
    const fromEvent = valid ? arrival - eventAt : null
    // The exchange cannot deliver a push before it was generated. Even if
    // the RTT interval straddles the cutoff, an event generated later missed it.
    const nearTarget = fromSchedule != null && fromSchedule + uncertainty > targetMs
      && Math.max(arrival - uncertainty, eventAt, transactionAt) <= scheduledAt + targetMs
    if (receivedAt == null) missing++
    if (fromTransaction != null) booked.push(fromTransaction)
    if (fromSchedule != null) {
      delays.push(fromSchedule)
      if (nearTarget) borderline++
      else if (fromSchedule <= targetMs) clearWithin++
    }
    if (details.length < 100) details.push({ ...row, arrival, fromSchedule, fromTransaction, fromEvent, nearTarget })
  }
  function stats(values) {
    values.sort((a, b) => a - b)
    const percentile = p => values[Math.ceil(values.length * p) - 1] ?? null
    return { count: values.length, within: values.filter(ms => ms <= targetMs).length,
      p50: median(values), p95: percentile(0.95), max: values.at(-1) ?? null }
  }
  return { targetMs, timing: fundingTiming(rows, plans), scheduled: stats(delays), booked: stats(booked), missing, borderline, clearWithin,
    unmeasured: rows.length - missing - delays.length, rows: details }
}

export function createFundingLatency(env, accounts, funding) {
  const watchers = new Map()
  const clocks = env.clocks ?? createExchangeClocks(env)
  const clock = clocks.binance
  let closed = false
  const queue = []
  let flushTimer

  function flush() {
    flushTimer = undefined
    for (const { watcher, sample } of queue.splice(0)) {
      try { env.orderStore.fundingLatency.record(watcher.id, sample) }
      catch { watcher.storageError = true }
    }
  }

  function record(watcher, symbol, transactionAt, fields) {
    const scheduledAt = symbol ? funding.settlementTime(symbol, transactionAt) : null
    // Round only for de-duplication against income rows. Never use a guessed
    // hour as the measurement baseline when the published schedule is missing.
    const nearest = Math.round(transactionAt / hour) * hour
    const period = symbol && Math.abs(transactionAt - nearest) < 60_000 ? nearest : transactionAt
    queue.push({ watcher, sample: { symbol, period, scheduledAt, transactionAt, ...fields } })
    flushTimer ??= setImmediate(flush)
  }

  function observe(watcher, status, timing) {
    if (closed) return
    watcher.state = status.state
    if (status.update !== 'funding' || !timing) return
    const { symbol, transactionAt, eventAt, receivedAt } = timing
    if (!validTime(transactionAt) || !validTime(eventAt) || !validTime(receivedAt)) return
    const sample = clock.current()
    record(watcher, validSymbol(symbol) ? symbol : '', transactionAt, {
      eventAt, receivedAt, offsetMs: sample?.offsetMs, rttMs: sample?.rttMs,
    })
  }

  // One read-only ledger check per hour while monitoring, including a WS outage.
  // No backfilling of apparent latency from previously held positions.
  async function reconcile(watcher, user, period) {
    const read = (path, params) => binanceRequest(env, futuresBase, path, { params, credentials: user })
    const rows = await readHistoryRange(read, '/fapi/v1/income', period, period + 59_999, { incomeType: 'FUNDING_FEE' })
    if (closed || watchers.get(user.id) !== watcher) return
    try { env.orderStore.fundingLive?.recordIncome(user.id, period, rows, clock.now()) }
    catch { watcher.storageError = true }
    for (const row of rows) {
      if (row?.incomeType === 'FUNDING_FEE' && validSymbol(row.symbol) && validTime(row.time)
        && row.time >= period && row.time < period + 60_000) record(watcher, row.symbol, row.time)
    }
    watcher.checked = period
    watcher.verifyError = false
  }

  // Older installations discarded a ledger timestamp when the WS arrived
  // first. Only repair existing observed settlements, one week per read.
  // This never changes a live plan, creates a push or assumes a schedule.
  async function recoverLedger(watcher, user, now) {
    const store = env.orderStore.fundingLatency
    const missing = store.since(user.id, now - 30 * 24 * hour).filter(row => row.symbol
      && row.receivedAt != null && row.incomeAt == null && row.scheduledAt > 0
      && row.scheduledAt < watcher.recoverBefore)
    if (!missing.length) { watcher.recoverBefore = 0; return }
    const end = missing[0].scheduledAt + 59_999
    const start = Math.max(end - historyWeek + 1, missing.at(-1).scheduledAt)
    const scope = new Set(missing.map(row => row.symbol + '/' + row.scheduledAt))
    const read = (path, params) => binanceRequest(env, futuresBase, path, { params, credentials: user })
    const rows = await readHistoryRange(read, '/fapi/v1/income', start, end, { incomeType: 'FUNDING_FEE' })
    if (closed || watchers.get(user.id) !== watcher) return
    const matched = []
    for (const row of rows) {
      if (row?.incomeType !== 'FUNDING_FEE' || !validSymbol(row.symbol) || !validTime(row.time)
        || row.time < start || row.time > end) continue
      const period = Math.floor(row.time / hour) * hour
      if (row.time >= period + 60_000 || !scope.delete(row.symbol + '/' + period)) continue
      matched.push({ symbol: row.symbol, scheduledAt: period, incomeAt: row.time })
    }
    store.restoreIncome(user.id, matched)
    watcher.recoverBefore = start
    watcher.recoverError = false
  }

  function track(user, now) {
    let watcher = watchers.get(user.id)
    if (watcher?.key !== user.apiKey) {
      watcher?.unsubscribe()
      watcher = { id: user.id, key: user.apiKey, startedAt: now, state: 'connecting', retryAt: 0,
        recoverBefore: now, recoverAt: now + 15_000 }
      watchers.set(user.id, watcher)
      watcher.unsubscribe = accounts.subscribe(user, (status, timing) => observe(watcher, status, timing))
      funding.start()
    }
    const period = Math.floor((now - 60_000) / hour) * hour
    if (period >= watcher.startedAt && watcher.checked !== period && !watcher.checking && now >= watcher.retryAt) {
      watcher.checking = reconcile(watcher, user, period).catch(error => {
        watcher.verifyError = true
        const retry = Number(error?.headers?.['Retry-After']) * 1000
        watcher.retryAt = clock.now() + Math.max(300_000, retry || 0)
      }).finally(() => { watcher.checking = undefined })
    } else if (watcher.recoverBefore && !watcher.checking && now >= watcher.recoverAt && now >= watcher.retryAt
      && now % hour > 120_000 && now % hour < hour - 90_000 && clock.current()) {
      watcher.recoverAt = now + 60_000
      watcher.checking = recoverLedger(watcher, user, now).catch(error => {
        watcher.recoverError = true
        watcher.recoverAt = clock.now() + Math.max(300_000, Number(error?.headers?.['Retry-After']) * 1000 || 0)
      }).finally(() => { watcher.checking = undefined })
    }
    return watcher
  }

  function tick() {
    if (closed) return
    try {
      const bound = env.orderStore.accounts
      const owners = new Set(bound.connectedOwners('live', 'futures'))
      for (const [id, watcher] of watchers) {
        if (!owners.has(id)) { watcher.unsubscribe(); watchers.delete(id) }
      }
      const now = clock.now()
      for (const id of owners) {
        const user = bound.getUserById('live', id)
        if (user?.apiKey) track(user, now)
      }
    } catch { console.warn('资金费延迟监测初始化失败，稍后重试。') }
  }
  const timer = setInterval(tick, 3_000)
  timer.unref()

  async function handle(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    try {
      const user = await getTradingUser(request, env)
      if (!user.apiKey || (user.markets && !user.markets.includes('futures'))) {
        throw new ApiError(403, 'FUTURES_NOT_CONFIGURED', '当前币安密钥需要合约访问权限。')
      }
      if (closed) throw new ApiError(503, 'ACCOUNT_STREAM_CLOSED', '账户推送已关闭。')
      tick()
      const watcher = watchers.get(user.id)
      const start = clock.now() - 30 * 24 * hour
      const store = env.orderStore.fundingLatency
      const rows = store.since(user.id, start)
      const measurementStart = store.measurementStart()
      return jsonResponse({ ...latencyReport(rows, store.executions(user.id, start)), state: watcher?.state ?? 'disconnected',
        measurementStart: measurementStart > start ? measurementStart : undefined,
        startedAt: watcher?.startedAt, clock: clock.current(), storageError: !!watcher?.storageError,
        verifyError: !!(watcher?.verifyError || watcher?.recoverError), lastChecked: watcher?.checked ?? null })
    } catch (error) { return apiErrorResponse(error) }
  }

  function close() {
    closed = true
    if (!env.clocks) clocks.close()
    clearInterval(timer)
    for (const watcher of watchers.values()) watcher.unsubscribe()
    watchers.clear()
    clearImmediate(flushTimer)
    flush()
  }
  return { handle, close, currentClock: clock.current }
}
