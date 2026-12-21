import { collectHyperliquidTradeTimes, hyperliquidPaperCopyEvents } from './hyperliquid-positions.js'
import { createActivityArchive } from './hyperliquid-activity-archive.js'

const historyAge = 7 * 24 * 60 * 60 * 1000
// Leave an overlap for split orders that started before the rolling day.
const activityAge = 25 * 60 * 60 * 1000
// Outside the rolling window keep a small recent history for quieter wallets.
// This is a retention floor, never a limit on position calculations.
const historicalFillCount = 5_000

export function createHyperliquidStore(db, enqueueMail, recordPaperCopy, recordCopySignals) {
  const status = db.prepare('SELECT payload FROM hyperliquid_monitor_status WHERE address = ?')
  const due = db.prepare(`SELECT requested.value AS address, s.payload FROM json_each(?) requested
    LEFT JOIN hyperliquid_monitor_status s ON s.address = requested.value
    WHERE coalesce(s.next_sample_at, 0) <= ? ORDER BY coalesce(s.next_sample_at, 0), requested.value LIMIT 1`)
  const versions = db.prepare(`SELECT requested.value AS address, coalesce(s.revision, 0) AS revision FROM json_each(?) requested
    LEFT JOIN hyperliquid_monitor_status s ON s.address = requested.value`)
  const save = db.prepare(`INSERT INTO hyperliquid_monitor_status (address, next_sample_at, payload, revision)
    VALUES (:address, coalesce(:nextAt, 0), :payload, 1)
    ON CONFLICT(address) DO UPDATE SET next_sample_at = coalesce(:nextAt, next_sample_at),
    payload = excluded.payload, revision = revision + 1`)
  const add = db.prepare(`INSERT INTO hyperliquid_fills (address, fill_id, time, notional, payload)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
  const expire = db.prepare('DELETE FROM hyperliquid_fills WHERE time < ?')
  const cutoff = db.prepare(`SELECT time FROM hyperliquid_fills WHERE address = ?
    ORDER BY time DESC, fill_id DESC LIMIT 1 OFFSET ?`)
  const trim = db.prepare('DELETE FROM hyperliquid_fills WHERE address = ? AND time < ?')
  const read = db.prepare(`SELECT time, notional, payload FROM hyperliquid_fills WHERE address = ? AND time BETWEEN ? AND ?
    AND (? = '' OR json_extract(payload, '$.symbol') = ?) ORDER BY time DESC, fill_id DESC LIMIT ?`)
  const lease = db.prepare(`INSERT INTO hyperliquid_monitor_lease (id, owner, expires_at)
    VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE owner = excluded.owner OR expires_at <= ? RETURNING next_at AS nextAt`)
  const schedule = db.prepare('UPDATE hyperliquid_monitor_lease SET next_at = ? WHERE id = 1 AND owner = ?')
  const release = db.prepare('UPDATE hyperliquid_monitor_lease SET expires_at = 0 WHERE id = 1 AND owner = ?')
  const ownsLease = db.prepare('SELECT 1 FROM hyperliquid_monitor_lease WHERE id = 1 AND owner = ? AND expires_at > ?')

  const readStatus = address => {
    const state = JSON.parse(status.get(address)?.payload ?? '{}')
    // Remember where the old 5,000-fill archive ended, including across restarts.
    if (state.fillsAt && !Object.hasOwn(state, 'activityTruncatedAt')) {
      state.activityTruncatedAt = cutoff.get(address, historicalFillCount - 1)?.time ?? null
    }
    return state
  }
  const readRange = (address, start, end, symbol = '', limit = -1) => read.all(address, start, end, symbol, symbol, limit)
    .map(({ time, notional, payload }) => ({ ...JSON.parse(payload), time, notional }))
  const activity = createActivityArchive(db, address => readRange(address, 0, Number.MAX_SAFE_INTEGER))
  function readFills(address, at, symbol = '', limit = -1) {
    if (limit >= 0) return readRange(address, at - historyAge, Number.MAX_SAFE_INTEGER, symbol, limit)
    const raw = activity.retained(address, readStatus(address), at)
    return [...raw.values()].filter(fill => fill.time >= at - historyAge && (!symbol || fill.symbol === symbol))
      .sort((a, b) => b.time - a.time || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  }
  const positionTradeTimes = (address, at, state = readStatus(address)) =>
    state.positionTradeTimes ?? collectHyperliquidTradeTimes(readFills(address, at))

  function recordBatch(owner, updates, at) {
    const changes = []
    let owns
    db.exec('BEGIN IMMEDIATE')
    try {
      owns = Boolean(ownsLease.get(owner, at))
      if (owns) {
        for (const { address, state, fills, nextAt, liveOpens } of updates) {
          const previousTimes = state.positionTradeTimes ?? positionTradeTimes(address, at)
          const times = fills.length ? collectHyperliquidTradeTimes(fills, previousTimes) : previousTimes
          const inserted = []
          for (const { time, notional, ...fill } of fills) {
            enqueueMail?.(address, { ...fill, time, notional }, at)
            if (time >= at - historyAge && add.run(address, fill.id, time, notional, JSON.stringify({ ...fill, observedAt: at })).changes) {
              inserted.push({ ...fill, time, notional, observedAt: at })
            }
          }
          if (inserted.length) {
            const events = hyperliquidPaperCopyEvents(address, inserted, at)
            recordPaperCopy?.(events)
            recordCopySignals?.(events, liveOpens, at)
            const oldest = cutoff.get(address, historicalFillCount - 1)
            const keepFrom = oldest ? Math.min(at - activityAge, oldest.time) : at - historyAge
            if (oldest) trim.run(address, keepFrom)
            changes.push({ address, inserted, keepFrom, previous: state.fillsChangedAt })
          }
          const snapshot = { activityTruncatedAt: null, ...state, positionTradeTimes: times, ...(inserted.length && { fillsChangedAt: at }) }
          save.run({ address, nextAt: nextAt ?? null, payload: JSON.stringify(snapshot) })
        }
        expire.run(at - historyAge)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    if (owns) activity.committed(changes, at, at - historyAge)
    return owns
  }

  return {
    status: readStatus,
    versions: addresses => versions.all(JSON.stringify(addresses)),
    fills: readFills,
    fillWindow(address, start, end, { owner, state = readStatus(address), includePrior = false } = {}) {
      return activity.window(address, start, end, owner ?? 'guest', state, includePrior)
    },
    positionTradeTimes,
    due(addresses, at) {
      const task = due.get(JSON.stringify(addresses), at)
      return task && { address: task.address, state: JSON.parse(task.payload ?? '{}') }
    },
    claim: (owner, at, expires) => lease.get(owner, expires, at),
    schedule: (owner, nextAt) => schedule.run(nextAt, owner),
    release: owner => release.run(owner),
    recordBatch,
    record: (owner, address, state, fills, at, nextAt) => recordBatch(owner, [{ address, state, fills, nextAt }], at),
  }
}
