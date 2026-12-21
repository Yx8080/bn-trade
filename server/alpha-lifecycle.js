import { hour } from './alpha-indicators.js'
import { setupKey, trackingWindow } from './alpha-rounds.js'
import { breakoutEntry } from './alpha-entry.js'

const breakout = kind => kind === 'breakout' || kind === 'extended'
const long = kind => kind === 'base' || breakout(kind)
const missed = (checks, kind) => checks[kind].find(c => c.met === false)

export function startTracking(id, event) {
  const { kind, at, price, breakoutProof, breakdown, support, detectedAt, detectedPrice } = event
  return { id, kind, at, price, detectedAt: detectedAt ?? at, detectedPrice: detectedPrice ?? price,
    level: breakoutProof?.level ?? breakdown?.level ?? support ?? null,
    ...(event.entry && { entry: event.entry }),
    ...(breakoutProof && { breakoutProof }), ...(breakdown && { breakdown }) }
}

// Invalidation uses the fixed level from the first trigger. A later rolling
// high/low, or the original setup leaving the 3-bar search, cannot move it.
function closedThrough(a, m) {
  if (!m.barAt || !a.level || !m.series?.length) return
  const since = Math.max(a.at, a.promotedAt ?? 0)
  const start = m.barAt - (m.series.length - 1) * hour
  const index = m.series.findIndex((price, i) => start + i * hour > since &&
    (a.kind === 'short' ? price >= a.level : price < a.level))
  if (index >= 0) return { at: start + index * hour, price: m.series[index] }
}

function endCondition(a, m, watch, kind, now) {
  if (a.kind === 'short' && watch?.invalid) return { reason: '突破预警高点' }
  if (a.kind === 'risk') {
    if (kind === 'short') return { reason: '已确认破位做空' }
    if (watch?.invalid) return { reason: '突破预警高点' }
    if (!watch) return { reason: '48 小时预警期结束' }
    return
  }
  const broken = closedThrough(a, m)
  if (broken && broken.at <= a.at + trackingWindow) {
    const label = a.kind === 'short' ? '收回压力位' : '跌破支撑位'
    return { at: broken.at, reason: '1h 收盘 ' + broken.price + '，' + label + ' ' + a.level }
  }
  if (now >= a.at + trackingWindow) return { at: a.at + trackingWindow, reason: '72 小时跟踪期结束' }
  if (long(a.kind) && (kind === 'risk' || kind === 'short')) return { reason: '转入高位风险跟踪' }
}

function weakness(a, m, checks) {
  const kind = a.promotedAt ? 'breakout' : a.kind
  if (!m.price || !m.barAt) return null
  if (kind === 'base') {
    if (a.level && m.price < a.level) return '盘中跌破支撑，等小时收盘'
    if (checks.base.some(c => c.met == null)) return null
    return missed(checks, 'base')?.label ?? ''
  }
  if (breakout(kind)) {
    if (m.price < a.level) return '盘中跌破支撑，等小时收盘'
    if (m.oiChange == null || m.ratio == null) return null
    if (m.ratio < 3) return '4h 量比回落至 3 倍以下'
    if (m.oiChange <= 0) return '4h 持仓量未增长'
  }
  if (kind === 'short') {
    if (m.price >= a.level) return '盘中回到压力位，等小时收盘'
    const other = checks.short.filter((_, i) => i !== 3)
    if (other.some(c => c.met == null)) return null
    return other.find(c => !c.met)?.label ?? ''
  }
  return ''
}

function follow(a, m, kind, checks, now, row) {
  let dirty = false
  if (a.kind === 'base' && !a.promotedAt && kind === 'breakout' && m.breakoutProof) {
    Object.assign(a, { promotedAt: now, breakoutProof: m.breakoutProof, level: m.breakoutProof.level })
    dirty = true
  }
  // Once an already confirmed setup runs away, keep its original entry and
  // outcomes but do not present it as a fresh long when the price ticks back.
  if (a.breakoutProof && a.kind !== 'extended' && !a.heated && m.price >= a.level) {
    const screen = breakoutEntry(m.price, a.breakoutProof, m.change4h, row.change24h)
    if (screen?.blocked) {
      a.heated = { at: now, reason: screen.reasons[0] }
      dirty = true
    }
  }
  const reason = weakness(a, m, checks)
  if (reason == null) {
    // An hourly refresh temporarily lacks indicators. Pause the clock
    // rather than restarting it at every hour boundary.
    if (a.unmetSince && !a.missingSince) { a.missingSince = now; dirty = true }
  } else if (reason) {
    if (a.unmetSince && a.missingSince) {
      a.unmetSince += now - a.missingSince
      delete a.missingSince
      dirty = true
    }
    if (a.weakReason !== reason) {
      a.weakAt ??= now
      a.weakReason = reason
      dirty = true
    }
    if (a.kind === 'base' && !a.promotedAt && !a.unmetSince) { a.unmetSince = now; dirty = true }
  } else if (a.weakReason) {
    a.recoveredAt = now
    delete a.weakAt
    delete a.weakReason
    delete a.unmetSince
    delete a.missingSince
    dirty = true
  }
  return dirty
}

// A candidate is kept through the current hour so live price changes and
// staggered hour-boundary refreshes cannot repeatedly add/remove its row.
function rememberCandidate(m, checks, state, now, screen) {
  if (!m.price || !m.barAt) return false
  const old = state.candidate
  for (const kind of ['breakout', 'base']) {
    const list = checks[kind]
    if (!list.slice(0, kind === 'base' ? 3 : 1).every(c => c.met) ||
        list.some(c => c.met == null) || list.filter(c => !c.met).length !== 1) continue
    const pivot = kind === 'breakout' ? m.breakout?.at : null
    const heated = kind === 'breakout' && screen?.blocked ? { at: now, reason: screen.reasons[0] } : undefined
    if (old?.kind === kind && old.pivot === pivot && old.barAt === m.barAt) {
      if (!heated || old.heated) return false
      state.candidate = { ...old, heated }
      return true
    }
    const same = old?.kind === kind && old.pivot === pivot && m.barAt - old.barAt <= hour
    state.candidate = { kind, pivot, barAt: m.barAt, at: same ? old.at : now, price: same ? old.price : m.price, heated }
    return true
  }
  if (!old || m.barAt <= old.barAt) return false
  delete state.candidate
  return true
}

export function advanceRound(row, m, state, now, store, checks, kind, screen) {
  let dirty = false
  const a = state.active
  if (a) {
    let end = endCondition(a, m, state.warning, kind, now)
    if (!end) {
      dirty = follow(a, m, kind, checks, now, row)
      if (a.kind !== 'base' || a.promotedAt || !a.unmetSince || a.missingSince || now - a.unmetSince < hour) return dirty
      end = { reason: '低位条件连续 1 小时未恢复 · ' + a.weakReason }
    }
    store.end(a.id, end.at ?? now, end.reason)
    delete state.active
    if (long(a.kind)) state.longEndedAt = end.at ?? now
    dirty = true
  }
  if (state.longEndedAt && (!m.barAt || m.barAt <= state.longEndedAt) && (!kind || long(kind))) return dirty
  if (!kind) {
    if (!state.warning?.invalid && state.warning) return dirty
    return rememberCandidate(m, checks, state, now, screen) || dirty
  }
  if (kind === 'risk' && state.warning) return dirty
  if (kind === 'risk') state.warning = { at: now, peak: Math.max(m.price, m.high24), lowRate: m.rate }
  const c = state.candidate
  if (kind === 'breakout' && c?.heated && c.pivot === m.breakout?.at && c.barAt === m.barAt) return dirty
  const setup = kind === 'extended' ? 'breakout' : kind
  const fromCandidate = c?.kind === setup && m.barAt - c.barAt <= hour && (setup !== 'breakout' || c.pivot === m.breakout?.at)
  const entry = {
    kind, symbol: m.symbol, alphaId: row.alphaId, token: row.symbol, at: now, price: m.price,
    detectedAt: fromCandidate ? c.at : now, detectedPrice: fromCandidate ? c.price : m.price,
    marketCap: row.marketCap ?? null,
    ...(kind === 'base' && { support: m.low24 ?? null }),
    ...(breakout(kind) && { breakoutProof: m.breakoutProof ?? m.breakout, entry: screen }),
    ...(kind === 'short' && { breakdown: m.breakdown }),
    nextAt: m.nextAt, rate: m.rate, reasons: checks[setup].map(c => c.label + ' · ' + c.value),
  }
  if (kind === 'extended') entry.reasons.push(...screen.reasons)
  const key = setupKey(entry)
  if (key && (state.finishedSetup === key || store.exists(key))) {
    if (state.finishedSetup === key) return dirty
    state.finishedSetup = key
    return true
  }
  delete state.candidate
  state.active = startTracking(store.add(entry), entry)
  return true
}
