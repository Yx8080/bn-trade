export const freshnessMs = 5 * 60_000
const retryDelayMs = 15_000
const deliveryLease = 120_000
const maxDeliveryAttempts = 2

export function createCloseMailStore(db, observedPositions) {
  const removeUnwatched = db.prepare(`DELETE FROM monitor_mail_sources
    WHERE mailbox=? AND portfolio_id NOT IN (SELECT value FROM json_each(?))`)
  const addNew = db.prepare(`INSERT INTO monitor_mail_sources (mailbox,portfolio_id,since)
    SELECT ?,value,? FROM json_each(?) WHERE true ON CONFLICT DO NOTHING`)
  const enableOpenings = db.prepare('INSERT INTO monitor_mail_openings (mailbox,since) VALUES (?,?) ON CONFLICT DO NOTHING')
  const binanceOrders = db.prepare(`SELECT o.portfolio_id AS portfolioId, o.trade_key AS tradeId, o.payload,
    o.updated_at AS tradeTime, m.mode, m.changed_at AS modeAt,
    coalesce(d.attempts,0) AS attempts
    FROM monitor_mail_sources s
    JOIN monitor_mail_openings a ON a.mailbox=s.mailbox
    JOIN observed_trades o ON o.portfolio_id=s.portfolio_id
    LEFT JOIN monitor_portfolio_mail_modes m ON m.portfolio_id=s.portfolio_id
    LEFT JOIN monitor_mail_deliveries d ON (d.mailbox,d.portfolio_id,d.trade_key)=(s.mailbox,o.portfolio_id,o.trade_key)
    WHERE s.mailbox=? AND o.superseded_at_revision IS NULL AND o.updated_at >= max(?,s.since)
      AND o.updated_at <= ? AND d.sent_at IS NULL AND coalesce(d.next_attempt,0) <= ?
      AND coalesce(d.attempts,0) < ?
      AND (o.payload ->> '$.positionSide') IN ('LONG','SHORT') AND (o.payload ->> '$.side') IN ('BUY','SELL')
      AND (o.updated_at > a.since
        OR (o.payload ->> '$.positionSide'='LONG' AND o.payload ->> '$.side'='SELL')
        OR (o.payload ->> '$.positionSide'='SHORT' AND o.payload ->> '$.side'='BUY'))
    ORDER BY o.updated_at,o.revision`)
  const nextOkx = db.prepare(`SELECT e.portfolio_id AS portfolioId, e.event_id AS tradeId, e.event_at AS tradeTime, e.payload,
    coalesce(d.attempts,0) AS attempts
    FROM monitor_mail_sources s JOIN okx_lead_mail_events e ON e.portfolio_id=s.portfolio_id
    LEFT JOIN monitor_portfolio_mail_modes m ON m.portfolio_id=s.portfolio_id
    LEFT JOIN monitor_mail_deliveries d ON (d.mailbox,d.portfolio_id,d.trade_key)=(s.mailbox,e.portfolio_id,e.event_id)
    WHERE s.mailbox=:mailbox AND e.event_at BETWEEN max(:freshAfter,s.since) AND :now
      AND (e.action IN ('open','close') OR (coalesce(m.mode,'all')='all' AND e.event_at>=coalesce(m.changed_at,0)))
      AND d.sent_at IS NULL AND coalesce(d.next_attempt,0)<=:now AND coalesce(d.attempts,0)<:maxAttempts
    ORDER BY e.event_at, CASE e.action WHEN 'open' THEN 0 WHEN 'close' THEN 2 ELSE 1 END, e.portfolio_id,e.event_id LIMIT 1`)
  const reserve = db.prepare(`INSERT INTO monitor_mail_deliveries (mailbox,portfolio_id,trade_key,next_attempt,attempts)
    VALUES (?,?,?,?,1) ON CONFLICT(mailbox,portfolio_id,trade_key)
    DO UPDATE SET next_attempt=excluded.next_attempt,attempts=attempts+1`)
  const sent = db.prepare(`UPDATE monitor_mail_deliveries SET sent_at=?
    WHERE (mailbox,portfolio_id,trade_key,next_attempt)=(?,?,?,?)`)
  const retry = db.prepare(`UPDATE monitor_mail_deliveries SET next_attempt=?
    WHERE (mailbox,portfolio_id,trade_key,next_attempt)=(?,?,?,?)`)

  const key = job => [job.mailbox, job.portfolioId, job.tradeId, job.reservedUntil]

  function updateSources(mailbox, ids, now) {
    enableOpenings.run(mailbox, now)
    removeUnwatched.run(mailbox, ids)
    addNew.run(mailbox, now, ids)
  }

  function nextBinance(mailbox, freshAfter, now) {
    const actions = new Map()
    for (const row of binanceOrders.iterate(mailbox, freshAfter, now, now, maxDeliveryAttempts)) {
      if (!actions.has(row.portfolioId)) actions.set(row.portfolioId, observedPositions?.mailActions(row.portfolioId, freshAfter, now))
      const action = actions.get(row.portfolioId)?.get(row.tradeId)
      if ((row.mode === 'open-close' || row.modeAt > row.tradeTime) && action !== 'open' && action !== 'close') continue
      return { ...row, action }
    }
  }

  return {
    sync(mailboxes, portfolioIds, now) {
      const ids = JSON.stringify(portfolioIds)
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const mailbox of mailboxes) updateSources(mailbox, ids, now)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    claim(mailbox, portfolioIds, now) {
      const ids = JSON.stringify(portfolioIds)
      db.exec('BEGIN IMMEDIATE')
      try {
        // Existing mailboxes already have a closing-order cutoff. Start the
        // opening-order window when the expanded notification first runs.
        updateSources(mailbox, ids, now)
        const freshAfter = now - freshnessMs
        const binance = nextBinance(mailbox, freshAfter, now)
        const okx = nextOkx.get({ mailbox, freshAfter, now, maxAttempts: maxDeliveryAttempts })
        const row = binance && (!okx || binance.tradeTime <= okx.tradeTime) ? binance : okx
        let job
        if (row) {
          const reservedUntil = now + deliveryLease
          reserve.run(mailbox, row.portfolioId, row.tradeId, reservedUntil)
          job = { mailbox, portfolioId: row.portfolioId, tradeId: row.tradeId, action: row.action,
            trade: JSON.parse(row.payload), attempts: row.attempts + 1, reservedUntil }
        }
        db.exec('COMMIT')
        return job
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    sent: (job, now) => sent.run(now, ...key(job)),
    retry(job, now) {
      const nextAttempt = now + retryDelayMs
      if (job.attempts >= maxDeliveryAttempts || job.trade.orderUpdateTime < nextAttempt - freshnessMs) return false
      return retry.run(nextAttempt, ...key(job)).changes > 0
    },
  }
}
