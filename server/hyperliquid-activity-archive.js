// The old archive could discard the beginning of a busy wallet's day. Its public
// fill data was also recorded as source signals, separately from simulated trades.
export function createActivityArchive(db, readFills) {
  const signals = db.prepare(`SELECT signal_id AS signalId, symbol, time, direction,
      previous_quantity AS previous, source_quantity AS quantity, source_price AS price
    FROM paper_copy_events WHERE owner_id=? AND portfolio_id=? AND time BETWEEN ? AND ?
      AND previous_quantity >= 0 AND source_quantity > 0 AND source_price > 0`)
  const archive = new Map()
  const recent = new Map()

  function load(owner, address, start, end) {
    const cached = archive.get(address)
    if (cached?.owner === owner && cached.start <= start && cached.end === end) return cached.fills
    const fills = new Map()
    for (const row of signals.iterate(owner, 'hyperliquid:' + address, start, end)) {
      const { signalId, symbol, time, direction, previous, quantity, price } = row
      const incoming = signalId.endsWith(':in')
      if (!incoming && !signalId.endsWith(':out')) continue
      const id = signalId.slice(0, incoming ? -3 : -4)
      const side = incoming === (direction === 'long') ? 'B' : 'A'
      const fill = fills.get(id) ?? { id, symbol, time, price, side, start: 0, quantity: 0, recovered: true }
      // A reversal emits an exit and an entry under the same exchange fill ID.
      // The archive has no order ID, so keep that unknown during order grouping.
      fill.start += direction === 'long' ? previous : -previous
      fill.quantity += quantity
      fills.set(id, fill)
    }
    archive.set(address, { owner, start, end, fills })
    return fills
  }

  // Share raw, committed history with position calculations. Workspace-specific
  // signal recovery belongs only in the activity report below.
  function retained(address, state, at) {
    let cached = recent.get(address)
    if (!cached || cached.changedAt !== state.fillsChangedAt) {
      cached = { changedAt: state.fillsChangedAt, keepFrom: 0, fills: new Map(readFills(address).map(fill => [fill.id, fill])) }
      recent.set(address, cached)
    }
    cached.lastRead = at
    for (const [id, fill] of cached.fills) {
      if (fill.time < cached.keepFrom) cached.fills.delete(id)
    }
    return cached.fills
  }

  return {
    retained,
    // Avoid re-parsing a full day of JSON on the trading server every 15s.
    // Only committed public fills are cached. Recovered data stays workspace-scoped.
    committed(changes, at, expireBefore) {
      for (const [address, cached] of recent) {
        if (at - cached.lastRead > 60_000) {
          recent.delete(address)
          archive.delete(address)
        } else cached.keepFrom = Math.max(cached.keepFrom, expireBefore)
      }
      for (const { address, previous, inserted, keepFrom } of changes) {
        const cached = recent.get(address)
        if (!cached) continue
        if (previous !== cached.changedAt) {
          recent.delete(address)
          continue
        }
        cached.changedAt = at
        cached.keepFrom = Math.max(cached.keepFrom, keepFrom)
        for (const fill of inserted) cached.fills.set(fill.id, fill)
      }
    },
    window(address, start, end, owner, state, includePrior) {
      const raw = retained(address, state, end)
      const fills = []
      for (const fill of raw.values()) {
        if (fill.time <= end && (includePrior || fill.time >= start)) fills.push(fill)
      }
      const capped = state.activityTruncatedAt != null && state.activityTruncatedAt >= start
      if (capped) {
        const archived = load(owner, address, start, Math.min(end, state.activityTruncatedAt))
        for (const fill of archived.values()) {
          if (fill.time >= start && !raw.has(fill.id)) fills.push(fill)
        }
      } else archive.delete(address)
      return { fills, capped }
    },
  }
}
