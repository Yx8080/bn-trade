import { hour } from './alpha-indicators.js'

export const trackingWindow = 72 * hour
const minute = 60_000

// A setup is identified by the closed pivot bar, never by the instant at
// which a live quote happened to cross it.
export function setupKey(e) {
  const kind = e.kind === 'extended' ? 'breakout' : e.kind
  const pivot = kind === 'breakout' ? e.breakoutProof ?? e.breakout : kind === 'short' ? e.breakdown : null
  if (!pivot?.at || !(pivot.level > 0)) return null
  return JSON.stringify([e.alphaId, e.symbol, kind, pivot.at, pivot.level])
}

export function priceRange(price, r) {
  return {
    high: r.high, low: r.low, highAt: r.high_at, lowAt: r.low_at,
    rise: (r.high / price - 1) * 100, fall: (r.low / price - 1) * 100,
    through: r.covered_to, partial: !!r.partial,
  }
}

export function createRounds(db) {
  const insert = db.prepare(`INSERT INTO alpha_signal_rounds
    (id,last_id,round_key,high,low,high_at,low_at,covered_to,sync_at) VALUES (?,?,?,?,?,?,?,?,?)`)
  const existing = db.prepare('SELECT id FROM alpha_signal_rounds WHERE round_key=?')
  const append = db.prepare('UPDATE alpha_signal_rounds SET last_id=?, members=members+1 WHERE id=?')
  function start(id, e, key = setupKey(e)) {
    insert.run(id, id, key ?? 'event:' + id, e.price, e.price, e.at, e.at, e.at, e.at + minute)
  }

  // Read-only with respect to the original journal. This also handles an
  // older server writing additional rows between two upgrades.
  function indexHistory() {
    const history = db.prepare(`SELECT id,payload,ended_at FROM alpha_signal_events
      WHERE id > (SELECT coalesce(max(last_id),0) FROM alpha_signal_rounds) ORDER BY id`).all()
    const previous = new Map()
    for (const raw of history) {
      const e = JSON.parse(raw.payload)
      const asset = JSON.stringify([e.alphaId, e.symbol])
      const last = previous.get(asset)
      const key = setupKey(e)
      // Older base/risk signals did not save a technical level. Only coalesce
      // adjacent same-kind entries less than one hour apart in the legacy log.
      const adjacent = e.kind !== 'breakout' && last?.kind === e.kind &&
        last.end != null && e.at >= last.end && e.at - last.end < hour && e.at - last.start < trackingWindow
      const first = key ? existing.get(key)?.id : adjacent ? last.id : null
      if (first) append.run(raw.id, first)
      else start(raw.id, e, key)
      previous.set(asset, { kind: e.kind, end: raw.ended_at, id: first ?? raw.id, start: first && last ? last.start : e.at })
    }
  }
  db.exec('SAVEPOINT alpha_index')
  try {
    indexHistory()
    db.exec('RELEASE alpha_index')
  } catch (error) {
    db.exec('ROLLBACK TO alpha_index; RELEASE alpha_index')
    throw error
  }

  const live = db.prepare(`SELECT e.id,e.symbol,e.started_at,json_extract(e.payload,'$.alphaId') AS alpha_id,
    r.high,r.low FROM alpha_signal_events e JOIN alpha_signal_rounds r ON e.id=r.id
    WHERE e.started_at >= ? AND e.started_at <= ?`)
  const update = db.prepare(`UPDATE alpha_signal_rounds SET
    high_at=CASE WHEN ? > high THEN ? ELSE high_at END, high=max(high,?),
    low_at=CASE WHEN ? < low THEN ? ELSE low_at END, low=min(low,?) WHERE id=?`)
  function extend(id, hi, ht, lo, lt) {
    update.run(hi, ht, hi, lo, lt, lo, id)
  }
  const read = db.prepare('SELECT * FROM alpha_signal_rounds WHERE id=?')
  const due = db.prepare(`SELECT r.id,e.symbol,e.started_at AS at,r.covered_to AS start,r.partial,r.high,r.low
    FROM alpha_signal_rounds r JOIN alpha_signal_events e ON e.id=r.id
    WHERE r.sync_at <= ? ORDER BY r.sync_at,r.id LIMIT 1`)
  const save = db.prepare(`UPDATE alpha_signal_rounds SET covered_to=?,sync_at=?,partial=? WHERE id=?`)
  const retry = db.prepare('UPDATE alpha_signal_rounds SET sync_at=? WHERE id=?')
  return {
    start,
    exists: key => !!key && !!existing.get(key),
    range: active => priceRange(active.price, read.get(active.id)),
    // Include ended rounds. A WS burst can cross both extremes between two
    // UI frames, so use all trades received since the last frame.
    track(quotes, now) {
      for (const r of live.all(now - trackingWindow, now)) {
        const q = quotes.get(r.symbol)
        if (!q || q.alphaId !== r.alpha_id) continue
        let hi = r.high, lo = r.low, ht = now, lt = now
        for (const tick of q.trades) {
          if (tick.time < r.started_at || tick.time > r.started_at + trackingWindow) continue
          if (tick.price > hi) { hi = tick.price; ht = tick.time }
          if (tick.price < lo) { lo = tick.price; lt = tick.time }
        }
        if (hi > r.high || lo < r.low) extend(r.id, hi, ht, lo, lt)
      }
    },
    due: now => due.get(now),
    retry: (id, now) => retry.run(now + 5 * minute, id),
    save(entry, sample, now) {
      if (sample.high > 0 && sample.low > 0) extend(entry.id, sample.high, sample.highAt, sample.low, sample.lowAt)
      const end = entry.at + trackingWindow
      const next = sample.to === end ? (sample.partial && now < end + 24 * hour ? now + hour : null)
        : sample.to < now - 2 * minute ? now : Math.min(now + 5 * minute, end + 2000)
      save.run(sample.to, next, Number(sample.partial), entry.id)
    },
  }
}
