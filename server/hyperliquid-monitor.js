import { randomUUID } from 'node:crypto'
import { hyperliquidAddress } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'
import { collectHyperliquidTradeTimes, mergeHyperliquidTradeTimes } from './hyperliquid-positions.js'
import { createHyperliquidSource } from './hyperliquid-source.js'
import { createHyperliquidStream } from './hyperliquid-stream.js'

const sampleInterval = 30_000
const reconciliationInterval = 5 * 60_000
const requestGap = 9_000
const checkpointInterval = 12_000
const leaseDuration = 30_000
const batchDelay = 220
const flushBatchSize = 5_000

export function hyperliquidLive(lastSeen, at = Date.now()) {
  return Number.isSafeInteger(lastSeen) && at - lastSeen < leaseDuration
}

const fillCoverage = state => Object.hasOwn(state, 'fillsThrough') ? state.fillsThrough : state.fillsAt
const fillsDue = (state, wallet, at) => !wallet?.bridged || at - (state.fillsRestThrough ?? 0) >= reconciliationInterval
const errorText = error => error instanceof ApiError ? error.message : '暂时无法解析 Hyperliquid 公开数据。'

function keepObservationTimes(positions, previous, at) {
  const seen = new Map((previous ?? []).map(row => [row.symbol + ':' + row.side, row.observedAt]))
  return positions.map(row => ({ ...row, observedAt: seen.get(row.symbol + ':' + row.side) ?? at }))
}

export function createHyperliquidMonitor({ fetchPublic, fetchRanking, openSocket, getStore, getPortfolioIds, onFillsRecorded, now = Date.now }) {
  const source = createHyperliquidSource(fetchPublic, now, fetchRanking)
  const controller = new AbortController()
  const owner = randomUUID()
  const pending = new Map()
  let active = new Set()
  let leaseExpiresAt = 0
  let nextRestAt = 0
  let lastCheckpoint = 0
  let lastWarning = -Infinity
  let flushTimer
  let running
  let ranking

  const stream = openSocket && createHyperliquidStream({ openSocket, now, receive: enqueue,
    disconnected: addresses => {
      for (const address of addresses) enqueue(address)
    },
  })

  function warn(error) {
    if (now() - lastWarning < 30_000) return
    lastWarning = now()
    console.warn('Hyperliquid 后台监控失败。', error?.code ?? error?.name)
  }

  function flushSoon(delay = batchDelay) {
    if (flushTimer || !pending.size) return
    flushTimer = setTimeout(flush, delay)
    flushTimer.unref()
  }

  function enqueue(address, sample = {}) {
    if (controller.signal.aborted || leaseExpiresAt <= now() || !active.has(address)) return
    const previous = pending.get(address) ?? { fills: new Map(), liveOpens: new Set() }
    for (const fill of sample.fills ?? []) {
      previous.fills.set(fill.id, fill)
      if (sample.live) previous.liveOpens.add(fill.id)
    }
    if (previous.fills.size > flushBatchSize) {
      // Keep the live-signal safety check, but never discard uncommitted trades.
      const wallet = stream?.wallet(address)
      if (wallet) wallet.bridged = false
      previous.liveOpens.clear()
    }
    if (sample.positions) {
      previous.positions = sample.positions
      previous.positionsAt = sample.positionsAt
    }
    if (sample.fillsAt) previous.fillsAt = sample.fillsAt
    pending.set(address, previous)
    if (previous.fills.size >= flushBatchSize || (onFillsRecorded && sample.fills?.length)) flush()
    else flushSoon()
  }

  function flush() {
    clearTimeout(flushTimer)
    flushTimer = undefined
    if (!pending.size) return
    const at = now()
    if (leaseExpiresAt <= at) { pending.clear(); return }
    try {
      const store = getStore()
      const updates = [...pending].flatMap(([address, sample]) => {
        if (!active.has(address)) return []
        const previous = store.status(address)
        const wallet = stream?.wallet(address)
        const fillsThrough = fillCoverage(previous) ?? null
        const state = {
          ...previous,
          ...(sample.positions ? { positions: keepObservationTimes(sample.positions, previous.positions, sample.positionsAt),
            positionsAt: sample.positionsAt, positionError: '' } : {}),
          ...(sample.fillsAt ? { fillsAt: Math.max(previous.fillsAt ?? 0, sample.fillsAt) } : {}),
          wsPositionsAt: wallet?.positionsReady ? at : null,
          wsFillsAt: wallet?.fillsSince != null ? at : null,
          fillsThrough: wallet?.bridged ? Math.max(fillsThrough ?? 0, at) : fillsThrough,
        }
        return [{ address, state, fills: [...sample.fills.values()], liveOpens: sample.liveOpens }]
      })
      const saved = updates.length && store.recordBatch(owner, updates, at)
      if (updates.length && !saved) {
        leaseExpiresAt = 0
        stream?.close()
      }
      pending.clear()
      if (saved) {
        const changed = updates.filter(update => update.fills.length).map(update => update.address)
        if (changed.length) onFillsRecorded?.(changed)
      }
    } catch (error) {
      warn(error)
      flushSoon(1000)
    }
  }

  function release() {
    stream?.close()
    flush()
    clearTimeout(flushTimer)
    flushTimer = undefined
    pending.clear()
    if (leaseExpiresAt) getStore().release(owner)
    leaseExpiresAt = 0
  }

  function deferLimitedRequests(reasons, at) {
    for (const error of reasons) {
      if (error?.status !== 429) continue
      const header = error.retryAfter ?? ''
      const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - at
      const delay = Number.isSafeInteger(wait) ? Math.max(60_000, wait) : 60_000
      nextRestAt = Math.max(nextRestAt, at + delay)
    }
  }

  async function sample(store, address, state, at) {
    const wallet = stream?.wallet(address)
    const signal = controller.signal
    const [positions, fills] = await Promise.allSettled([
      wallet?.positionsReady ? undefined : source.positions(address, signal),
      fillsDue(state, wallet, at) ? source.fills(address, state.fillsRestThrough ?? fillCoverage(state), at, signal, state.fillsResumeAt) : undefined,
    ])
    if (signal.aborted || !active.has(address)) return
    const completeAt = now()
    const reasons = [positions, fills].filter(result => result.status === 'rejected').map(result => result.reason)
    deferLimitedRequests(reasons, completeAt)
    let nextSample = Math.max(at + sampleInterval, nextRestAt)
    if (fills.value?.resumeAt != null) {
      nextRestAt = Math.max(nextRestAt, at + 2 * requestGap)
      nextSample = nextRestAt
    }
    store.schedule(owner, nextRestAt)

    const latest = store.status(address)
    const live = stream?.wallet(address)
    const next = { ...latest }
    if (!live?.positionsReady && (latest.positionsAt ?? 0) <= at) {
      if (positions.value) {
        next.positions = keepObservationTimes(positions.value, latest.positions, completeAt)
        next.positionsAt = completeAt
        next.positionError = ''
      } else if (positions.status === 'rejected') next.positionError = errorText(positions.reason)
    }
    if (fills.value) {
      next.fillsAt = Math.max(latest.fillsAt ?? 0, at)
      next.fillsResumeAt = fills.value.resumeAt
      next.fillsThrough = fills.value.resumeAt == null ? Math.max(fillCoverage(latest) ?? 0, at) : fillCoverage(latest) ?? null
      if (fills.value.resumeAt == null) next.fillsRestThrough = at
      next.fillError = ''
      if (fills.value.capped) next.cappedAt = at
    } else if (fills.status === 'rejected') {
      next.fillError = errorText(fills.reason)
    }
    const saved = store.record(owner, address, next, fills.value?.rows ?? [], completeAt, nextSample)
    // Only a REST range ending after this connection's fill snapshot bridges the gap.
    if (saved && fills.value && fills.value.resumeAt == null && live && live === wallet &&
      live.fillsSince != null && live.fillsSince <= at) live.bridged = true
    if (saved && fills.value?.rows.length) onFillsRecorded?.([address])
  }

  function historyTask(store, at) {
    return [...active].map(address => ({ address, state: store.status(address) }))
      .filter(({ address, state }) => state.positions?.length && state.positionHistory !== null &&
        (!stream || stream.wallet(address)?.bridged) && (state.positionHistory?.retryAt ?? 0) <= at)
      .sort((a, b) => (a.state.positionHistory?.sampledAt ?? 0) - (b.state.positionHistory?.sampledAt ?? 0))[0]
  }

  async function backfillPositionTimes(store, address, state, at) {
    const progress = state.positionHistory ?? { startTime: 0, endTime: at }
    let page
    try {
      page = await source.fillsByTime(address, progress.startTime, progress.endTime, controller.signal)
    } catch (error) {
      if (controller.signal.aborted || !active.has(address)) return
      const sampledAt = now()
      deferLimitedRequests([error], sampledAt)
      store.schedule(owner, nextRestAt)
      const latest = store.status(address)
      store.record(owner, address, { ...latest, positionHistory: { ...progress, sampledAt, retryAt: sampledAt + 60_000 } }, [], sampledAt)
      warn(error)
      return
    }
    if (controller.signal.aborted || !active.has(address)) return
    const sampledAt = now()
    const latest = store.status(address)
    const times = collectHyperliquidTradeTimes(page.rows, progress.times)
    const next = page.resumeAt != null && page.resumeAt <= progress.endTime
      ? { ...latest, positionHistory: { startTime: page.resumeAt, endTime: progress.endTime, sampledAt, times } }
      : { ...latest, positionHistory: null, positionHistoryAt: sampledAt,
        positionTradeTimes: mergeHyperliquidTradeTimes(store.positionTradeTimes(address, sampledAt, latest), times) }
    // The scan enriches timestamps separately from the recent fill archive and alert delivery.
    store.record(owner, address, next, [], sampledAt)
  }

  function poll() {
    if (controller.signal.aborted) return
    const at = now()
    try {
      active = new Set(getPortfolioIds().map(hyperliquidAddress).filter(Boolean))
      if (!active.size) {
        if (leaseExpiresAt) release()
        return running
      }
      const store = getStore()
      if (leaseExpiresAt - at <= leaseDuration / 2) {
        const lease = store.claim(owner, at, at + leaseDuration)
        if (!lease) { release(); return running }
        leaseExpiresAt = at + leaseDuration
        nextRestAt = Math.max(nextRestAt, lease.nextAt)
      }
      stream?.sync(active, at)
      if (stream && at - lastCheckpoint >= checkpointInterval) {
        lastCheckpoint = at
        for (const address of active) {
          const wallet = stream.wallet(address)
          if (wallet?.positionsReady || wallet?.fillsSince != null) enqueue(address)
        }
      }
      if (running || at < nextRestAt) return running
      const needed = [...active].filter(address => {
        const wallet = stream?.wallet(address)
        if (wallet?.positionsReady && wallet.bridged) return fillsDue(store.status(address), wallet, at)
        return wallet?.fillsSince != null || !stream?.waiting(address, at)
      })
      const currentTask = needed.length && store.due(needed, at)
      const task = currentTask || historyTask(store, at)
      if (!task) return
      nextRestAt = at + requestGap
      store.schedule(owner, nextRestAt)
      const collect = currentTask ? sample : backfillPositionTimes
      running = collect(store, task.address, task.state, at).catch(warn).finally(() => { running = undefined })
      return running
    } catch (error) { warn(error) }
  }

  const timer = setInterval(poll, 3_000)
  timer.unref()
  return {
    poll,
    leaderboard() {
      ranking ??= source.leaderboard(controller.signal).finally(() => { ranking = undefined })
      return ranking
    },
    async close() {
      clearInterval(timer)
      release()
      controller.abort()
      await Promise.allSettled([running, ranking])
    },
  }
}
