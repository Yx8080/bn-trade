import { setTimeout as delay } from 'node:timers/promises'
import { apiErrorResponse, jsonResponse } from '../worker/trading.js'
import { createIndicatorReader, currentDailyMoves, hour } from './alpha-indicators.js'
import { alphaMetrics, assessAlpha, primaryContract } from './alpha-signals.js'
import { settleAlpha, feePerSide } from './alpha-replay.js'
import { createAlphaLive } from './alpha-live.js'
import { createAlphaDex } from './alpha-dex.js'
import { currentHolders } from './alpha-holders.js'
import { createAlphaPush } from './alpha-push.js'
import { readExtremes } from './alpha-extremes.js'
import { trackingWindow } from './alpha-rounds.js'
import { breakoutEntry } from './alpha-entry.js'

export const alphaReviewPath = '/api/monitor/alpha-signals'
const methodError = () => jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })

export function createAlphaMonitor({ market, funding, store, fetchBinance, openSocket, now = Date.now }) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const reader = createIndicatorReader({
    fetchBinance: (url, init) => fetchBinance(url, { ...init, signal: AbortSignal.any([signal, init.signal]) }),
  }, signal, now)
  const sampled = new Set()
  const live = createAlphaLive(openSocket, now)
  const dex = createAlphaDex(fetchBinance, signal, now)
  const push = createAlphaPush()
  let states, timer, liveTimer, batch, polling, replay, current, snapshot
  let reconciling, nextSync = 0
  let failed = false

  // Initial loads are deliberately staggered. Later rounds reuse the closed
  // candle series and refresh only OI and chain flow every five minutes.
  async function collect(queue) {
    async function worker() {
      while (!signal.aborted && queue.length) {
        const { row, symbol, state } = queue.shift()
        const next = await reader.collect(row, symbol, state.sample)
        if (signal.aborted) return
        if (states.get(symbol) === state) {
          state.sample = next
          sampled.add(symbol)
        }
        await delay(600, undefined, { signal, ref: false }).catch(() => {})
      }
    }
    await Promise.all([worker(), worker(), worker()])
  }

  function scan(data) {
    if (signal.aborted || current?.fetchedAt >= data.fetchedAt) return current
    snapshot = data
    live.watch(data.rows)
    return publish()
  }

  // Only the 30s reconciliation and on-demand snapshots use the market API.
  // Streaming updates are coalesced in memory before reading the signal state.
  function publish() {
    if (signal.aborted || !snapshot) return
    const at = now()
    const data = live.merge(snapshot, at)
    data.sources.funding = funding.binanceStreaming?.() ?? false
    data.stale = at - data.fetchedAt > 90_000
    const db = store()
    let result
    try {
      result = db.batch(() => evaluate(data, db, at))
    } catch (error) {
      states = db.load()
      sampled.clear()
      throw error
    }
    const { rows, ready, supported, queue } = result
    if (queue.length && !batch) {
      batch = collect(queue).catch(() => { failed = true }).finally(() => { batch = undefined })
    }
    const previous = current
    const updatedAt = Math.max(at, (previous?.updatedAt ?? 0) + 1)
    // DEX observations are independent of contract triggers and their replay.
    dex.watch(rows)
    dex.poll(at)
    for (const row of rows) row.dex = dex.read(row, at)
    current = { ...data, rows, ready, supported, scanning: !!batch, updatedAt,
      dexRetryAt: dex.retryAt() > at ? dex.retryAt() : null }
    push.publish(previous, current)
    return current
  }

  function evaluate(data, db, at) {
    const queue = [], listed = new Set()
    const ticks = live.takeTicks()
    const quotes = new Map()
    for (const row of data.rows) {
      const pair = primaryContract(row)
      if (!pair) continue
      const trades = ticks.get(pair.symbol) ?? []
      if (pair.price && pair.time && pair.time > (trades.at(-1)?.time ?? 0)) trades.push(pair)
      quotes.set(pair.symbol, { alphaId: row.alphaId, trades })
    }
    db.rounds.track(quotes, at)
    let ready = 0, supported = 0
    const rows = data.rows.map(row => {
      const pair = primaryContract(row)
      if (!pair) return { ...row, analysis: null }
      supported++
      const symbol = pair.symbol
      listed.add(symbol)
      let state = states.get(symbol)
      if (state && state.alphaId !== row.alphaId) {
        db.unlist(symbol, state, at)
        state = undefined
      }
      if (!state) {
        state = { alphaId: row.alphaId }
        states.set(symbol, state)
      }
      const age = at - (state.sample?.sampledAt ?? 0)
      const hourly = state.sample?.hourly
      if (age >= 300_000 || (hourly && hourly.low24 === undefined)
        || (fetchBinance && row.alphaPair && state.sample?.volume && state.sample.volume.dailyMoves === undefined)
        || (fetchBinance && row.address && row.chainId && state.sample?.concentration === undefined)
        || (age >= 60_000 && hourly?.at !== Math.floor(at / hour) * hour)) {
        queue.push({ row, symbol, state })
      }
      const metrics = alphaMetrics(row, pair, state, funding.binanceQuote(symbol), funding.binanceInterval(symbol), at)
      if (metrics.barAt) ready++
      const fresh = !data.stale || (at - row.liveAt < 90_000 && at - pair.liveAt < 90_000)
      if (fresh) {
        db.observe(row, metrics, state, at, sampled.has(symbol))
        sampled.delete(symbol)
      }
      const { checks, entry } = assessAlpha(row, metrics, state.warning, at)
      const active = state.active ? { ...state.active, range: db.rounds.range(state.active) } : null
      const anchor = active?.breakoutProof
      // Older entries only recorded the price and pivot. Never substitute
      // today's 4h/24h gains for unavailable historical values.
      if (anchor && !active.entry) active.entry = breakoutEntry(active.price, anchor)
      const liveEntry = anchor ? breakoutEntry(metrics.price, anchor, metrics.change4h, row.change24h) : entry
      return { ...row, holders: currentHolders(row, state.sample, at),
        dailyMoves: currentDailyMoves(row, state.sample, at),
        analysis: { ...metrics, checks, active, fresh, candidate: state.candidate ?? null,
        entry: liveEntry,
        cooling: !!(state.longEndedAt && (!metrics.barAt || metrics.barAt <= state.longEndedAt)),
        warning: state.warning ? { ...state.warning } : null } }
    })
    if (listed.size && !data.coinUnavailable) {
      for (const [symbol, state] of states) {
        if (listed.has(symbol)) continue
        db.unlist(symbol, state, at)
        states.delete(symbol)
        sampled.delete(symbol)
      }
    }
    return { rows, ready, supported, queue }
  }

  async function reconcileExtremes() {
    const db = store()
    const entry = db.rounds.due(now())
    if (!entry) return
    try {
      const sample = await readExtremes(entry, now(), reader.read)
      if (!signal.aborted) db.batch(() => db.rounds.save(entry, sample, now()))
    } catch {
      if (!signal.aborted) db.rounds.retry(entry.id, now())
    }
  }
  async function fillOutcomes() {
    const db = store()
    for (let i = 0; i < 4 && !signal.aborted; i++) {
      const entry = db.due(now())
      if (!entry) return
      try {
        const outcomes = await settleAlpha(entry, now(), reader.read)
        if (!signal.aborted) db.complete(entry, outcomes)
      } catch {
        if (!signal.aborted) db.retry(entry.id, now())
      }
    }
  }
  function tick() {
    if (signal.aborted) return
    if (!polling) {
      polling = market.snapshot().then(data => { scan(data); failed = false })
        .catch(() => { failed = true }).finally(() => { polling = undefined })
    }
    if (!replay) replay = fillOutcomes().catch(() => { failed = true }).finally(() => { replay = undefined })
  }
  function start(restore = false) {
    if (timer || signal.aborted) return
    states = store().load()
    if (restore && !states.size) return
    funding.start()
    timer = setInterval(tick, 30_000)
    timer.unref()
    liveTimer = setInterval(() => {
      try { publish() } catch { failed = true }
      if (!reconciling && now() >= nextSync) {
        nextSync = now() + 4000
        reconciling = reconcileExtremes().catch(() => { failed = true }).finally(() => { reconciling = undefined })
      }
    }, 1000)
    liveTimer.unref()
    tick()
  }
  // Activate on first visit, then keep collecting while the local server runs.
  const restore = setTimeout(() => {
    try { start(true) } catch { failed = true }
  }, 10_000)
  restore.unref()

  return {
    stream(request) {
      if (request.method !== 'GET') return methodError()
      try {
        start()
        return push.stream(current)
      } catch (error) { return apiErrorResponse(error) }
    },
    async handle(request) {
      if (request.method !== 'GET') return methodError()
      try {
        start()
        const data = await market.snapshot()
        return jsonResponse(scan(data))
      } catch (error) { return apiErrorResponse(error) }
    },
    review(request) {
      if (request.method !== 'GET') return methodError()
      try {
        start()
        const prices = new Map(current?.rows.map(r => [r.analysis?.symbol, r]))
        const at = now()
        const rows = store().list().map(event => {
          const row = prices.get(event.symbol)
          const price = row?.alphaId === event.alphaId && row?.analysis?.fresh ? row.analysis.price : null
          const active = states.get(event.symbol)?.active
          const finished = at >= event.at + trackingWindow
          return { ...event, progress: active?.id === event.id ? active : undefined,
            originalDistance: event.breakoutProof ? (event.price / event.breakoutProof.level - 1) * 100 : null,
            latest: finished ? event.outcomes[72]?.price ?? null : price, finished }
        })
        return jsonResponse({ rows, feePerSide, failed, scannedAt: current?.updatedAt ?? null })
      } catch (error) { return apiErrorResponse(error) }
    },
    close() {
      clearTimeout(restore)
      clearInterval(timer)
      clearInterval(liveTimer)
      lifetime.abort()
      push.close()
      return Promise.allSettled([polling, batch, replay, reconciling, live.close(), dex.close()])
    },
  }
}
