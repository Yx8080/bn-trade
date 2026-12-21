// Retain the first private push per account, contract and settlement. An income
// record can reveal a gap, but can never supply a WebSocket receipt timestamp.
export function createFundingLatencyStore(db) {
  // A restart can fetch the previous settlement again. Apply the same cutoff
  // when reading historical fills for timing, leaving the risk ledger intact.
  const boundary = db.prepare('SELECT started_at FROM funding_measurement_window WHERE id=1')
  const measurementStart = () => boundary.get()?.started_at ?? 0
  // Keep first visibility immutable. Later polls can supply a missing mark
  // for simulations, but never time a historical rate or a legacy WS row.
  const rate = db.prepare(`INSERT INTO funding_market_settlements
    (scheduled_at, symbol, funding_at, funding_rate, funding_mark_price, poll_sent_at, poll_received_at, previous_miss_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scheduled_at, symbol) DO UPDATE SET funding_at=excluded.funding_at,
      funding_rate=excluded.funding_rate, funding_mark_price=excluded.funding_mark_price
    WHERE funding_market_settlements.funding_at IS NULL OR (funding_market_settlements.funding_mark_price IS NULL
      AND excluded.funding_mark_price IS NOT NULL)`)
  const columns = `SELECT scheduled_at AS scheduledAt, symbol, funding_at AS fundingAt, funding_rate AS fundingRate,
    poll_sent_at AS pollSentAt, poll_received_at AS pollReceivedAt, previous_miss_at AS previousMissAt
    FROM funding_market_settlements`
  const periodRows = db.prepare(columns + ' WHERE scheduled_at=? ORDER BY symbol')
  const contractRows = db.prepare(columns + ' WHERE symbol=? AND scheduled_at>=? ORDER BY scheduled_at DESC LIMIT 100')
  function batch(rows, write) {
    if (!rows.length) return
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) write(row)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const insert = db.prepare(`INSERT INTO funding_latency
    (user_id, period, symbol, scheduled_at, transaction_at, event_at, received_at, offset_ms, rtt_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, period, symbol) DO UPDATE SET
      scheduled_at = COALESCE(excluded.scheduled_at, funding_latency.scheduled_at),
      transaction_at = excluded.transaction_at, event_at = excluded.event_at,
      received_at = excluded.received_at, offset_ms = excluded.offset_ms, rtt_ms = excluded.rtt_ms
    WHERE funding_latency.received_at IS NULL AND excluded.received_at IS NOT NULL`)
  // The ledger timestamp can precede the private event T. Keep both when the
  // hourly check and the first push arrive in either order.
  const ledger = db.prepare(`INSERT INTO funding_latency
    (user_id, period, symbol, scheduled_at, transaction_at, income_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, period, symbol) DO UPDATE SET
      scheduled_at=COALESCE(funding_latency.scheduled_at, excluded.scheduled_at),
      income_at=COALESCE(funding_latency.income_at, excluded.income_at)`)
  const query = db.prepare(`SELECT symbol, scheduled_at AS scheduledAt, transaction_at AS transactionAt, income_at AS incomeAt,
    event_at AS eventAt, received_at AS receivedAt, offset_ms AS offsetMs, rtt_ms AS rttMs
    FROM funding_latency WHERE user_id = ? AND period >= ? ORDER BY period DESC, received_at DESC, symbol`)
  const repair = db.prepare(`UPDATE funding_latency SET income_at=? WHERE user_id=? AND period=? AND symbol=?
    AND scheduled_at=period AND received_at IS NOT NULL AND income_at IS NULL`)
  // Count only the plan's own fills. Never substitute a local ACK, a
  // later flat-position check or an independently matched closing order.
  const plans = db.prepare(`SELECT p.payload, i.entries, i.checked_at AS checkedAt
    FROM funding_live_plans p LEFT JOIN funding_live_income i ON p.id=i.plan_id
    WHERE p.owner=? AND p.scheduled_at>=? AND p.state='closed'`)
  const fills = db.prepare(`SELECT f.time, f.quantity FROM platform_orders o JOIN platform_fills f
    ON f.environment=o.environment AND f.market=o.market AND f.user_id=o.user_id AND f.client_id=o.client_id
    WHERE o.environment='live' AND o.market='futures' AND o.user_id=? AND o.symbol=? AND o.client_id=?`)
  return {
    measurementStart,
    rates(period, rows, poll) {
      if (period < measurementStart()) return
      batch(rows, row => rate.run(period, row.symbol, row.fundingTime, row.fundingRate,
        Number(row.markPrice) > 0 && Number.isFinite(Number(row.markPrice)) ? String(row.markPrice) : null,
        poll?.sentAt ?? null, poll?.receivedAt ?? null, poll?.previousMissAt ?? null))
    },
    period: at => at < measurementStart() ? [] : periodRows.all(at),
    contract: (symbol, start) => contractRows.all(symbol, Math.max(start, measurementStart())),
    record(owner, { symbol, period, scheduledAt, transactionAt, eventAt, receivedAt, offsetMs, rttMs }) {
      if (period < measurementStart()) return
      if (receivedAt == null) return ledger.run(owner, period, symbol, scheduledAt ?? null, transactionAt, transactionAt)
      insert.run(owner, period, symbol, scheduledAt ?? null, transactionAt, eventAt ?? null, receivedAt ?? null,
        offsetMs ?? null, rttMs ?? null)
    },
    since(owner, start) { return query.all(owner, Math.max(start, measurementStart())) },
    restoreIncome(owner, rows) {
      batch(rows, row => repair.run(row.incomeAt, owner, row.scheduledAt, row.symbol))
    },
    executions(owner, start) {
      return plans.all(owner, Math.max(start, measurementStart())).map(({ payload, entries, checkedAt }) => {
        const plan = JSON.parse(payload)
        return { plan, checkedAt, entries: entries && JSON.parse(entries),
          entryFills: plan.entrySentAt && plan.openId ? fills.all(owner, plan.symbol, plan.openId) : [],
          fills: plan.exitSentAt && plan.closeId ? fills.all(owner, plan.symbol, plan.closeId) : [] }
      })
    },
  }
}
