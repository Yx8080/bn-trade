import { horizons, updateAlpha } from './alpha-signals.js'
import { hour } from './alpha-indicators.js'
import { createRounds, priceRange } from './alpha-rounds.js'
import { startTracking } from './alpha-lifecycle.js'

export function createAlphaSignalStore(db) {
  const rounds = createRounds(db)
  const read = db.prepare('SELECT symbol, snapshot FROM alpha_signal_state')
  const put = db.prepare('INSERT INTO alpha_signal_state (symbol,snapshot) VALUES (?,?) ON CONFLICT(symbol) DO UPDATE SET snapshot=excluded.snapshot')
  const remove = db.prepare('DELETE FROM alpha_signal_state WHERE symbol=?')
  const insert = db.prepare('INSERT INTO alpha_signal_events (symbol,started_at,next_at,payload) VALUES (?,?,?,?)')
  const finish = db.prepare(`UPDATE alpha_signal_events SET ended_at=?, end_reason=?
    WHERE id=(SELECT last_id FROM alpha_signal_rounds WHERE id=?) AND ended_at IS NULL`)
  const due = db.prepare(`SELECT e.id,e.payload,e.outcomes FROM alpha_signal_events e
    JOIN alpha_signal_rounds r ON e.id=r.id WHERE e.next_at <= ? ORDER BY e.next_at LIMIT 1`)
  const retry = db.prepare('UPDATE alpha_signal_events SET next_at=?, delayed=1 WHERE id=?')
  const save = db.prepare('UPDATE alpha_signal_events SET outcomes=?, next_at=?, delayed=0 WHERE id=?')
  const list = db.prepare(`SELECT e.id,e.payload,e.outcomes,tail.ended_at AS endedAt,tail.end_reason AS endReason,e.delayed,
      r.high,r.high_at,r.low,r.low_at,r.partial,r.covered_to,r.members
    FROM alpha_signal_rounds r JOIN alpha_signal_events e ON e.id=r.id
    JOIN alpha_signal_events tail ON tail.id=r.last_id ORDER BY r.id DESC LIMIT 1000`)
  const open = db.prepare(`SELECT e.id,e.payload FROM alpha_signal_rounds r
    JOIN alpha_signal_events e ON e.id=r.id JOIN alpha_signal_events tail ON tail.id=r.last_id
    WHERE tail.ended_at IS NULL`)
  // Allow a short delay for the final candle and any just-settled funding.
  const next = (at, h) => h ? at + h * hour + 120_000 : null
  const writer = {
    exists: rounds.exists,
    add(event) {
      const id = insert.run(event.symbol, event.at, next(event.at, 1), JSON.stringify(event)).lastInsertRowid
      rounds.start(id, event)
      return id
    },
    end: (id, at, reason) => finish.run(at, reason, id),
  }
  function event({ payload, outcomes, id, endedAt, endReason, delayed, members, ...range }) {
    const data = JSON.parse(payload)
    return { ...data, id, endedAt, endReason, delayed, members, outcomes: JSON.parse(outcomes),
      ...(members && { range: priceRange(data.price, range) }) }
  }
  return {
    rounds,
    load() {
      const states = new Map(read.all().map(row => [row.symbol, JSON.parse(row.snapshot)]))
      for (const { id, payload } of open.all()) {
        const e = JSON.parse(payload)
        const state = states.get(e.symbol) ?? { alphaId: e.alphaId }
        if (state.active?.id !== id || state.active.detectedAt == null) state.active = startTracking(id, e)
        states.set(e.symbol, state)
      }
      return states
    },
    // One atomic snapshot per scan, with no write lock until a row changes.
    batch(write) {
      db.exec('BEGIN')
      try {
        const result = write()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    observe(row, metrics, state, at, sampled) {
      if (updateAlpha(row, metrics, state, at, writer) || sampled) put.run(metrics.symbol, JSON.stringify(state))
    },
    unlist(symbol, state, at) {
      if (state.active) writer.end(state.active.id, at, '不在当前 Alpha 永续名单')
      remove.run(symbol)
    },
    due(at) {
      const row = due.get(at)
      return row && event(row)
    },
    complete(entry, outcomes) {
      save.run(JSON.stringify(outcomes), next(entry.at, horizons.find(h => !outcomes[h])), entry.id)
    },
    retry: (id, at) => retry.run(at + 15 * 60_000, id),
    list: () => list.all().map(event),
  }
}
