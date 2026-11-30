const day = 86_400_000
const deliveryLease = 120_000

export function createCloseMailStore(db) {
  const removeUnwatched = db.prepare(`DELETE FROM monitor_mail_sources
    WHERE mailbox=? AND portfolio_id NOT IN (SELECT value FROM json_each(?))`)
  const addNew = db.prepare(`INSERT INTO monitor_mail_sources (mailbox,portfolio_id,since)
    SELECT ?,value,? FROM json_each(?) WHERE true ON CONFLICT DO NOTHING`)
  const enableOpenings = db.prepare('INSERT INTO monitor_mail_openings (mailbox,since) VALUES (?,?) ON CONFLICT DO NOTHING')
  const next = db.prepare(`SELECT o.portfolio_id AS portfolioId, o.trade_key AS tradeId, o.payload,
    coalesce(d.attempts,0) AS attempts
    FROM monitor_mail_sources s
    JOIN monitor_mail_openings a ON a.mailbox=s.mailbox
    JOIN observed_trades o ON o.portfolio_id=s.portfolio_id
    LEFT JOIN monitor_mail_deliveries d ON (d.mailbox,d.portfolio_id,d.trade_key)=(s.mailbox,o.portfolio_id,o.trade_key)
    WHERE s.mailbox=? AND o.superseded_at_revision IS NULL AND o.updated_at >= max(?,s.since)
      AND o.updated_at <= ? AND d.sent_at IS NULL AND coalesce(d.next_attempt,0) <= ?
      AND (o.payload ->> '$.positionSide') IN ('LONG','SHORT') AND (o.payload ->> '$.side') IN ('BUY','SELL')
      AND (o.updated_at > a.since
        OR (o.payload ->> '$.positionSide'='LONG' AND o.payload ->> '$.side'='SELL')
        OR (o.payload ->> '$.positionSide'='SHORT' AND o.payload ->> '$.side'='BUY'))
    ORDER BY o.updated_at,o.revision LIMIT 1`)
  const reserve = db.prepare(`INSERT INTO monitor_mail_deliveries (mailbox,portfolio_id,trade_key,next_attempt,attempts)
    VALUES (?,?,?,?,1) ON CONFLICT(mailbox,portfolio_id,trade_key)
    DO UPDATE SET next_attempt=excluded.next_attempt,attempts=attempts+1`)
  const sent = db.prepare(`UPDATE monitor_mail_deliveries SET sent_at=?
    WHERE (mailbox,portfolio_id,trade_key,next_attempt)=(?,?,?,?)`)
  const retry = db.prepare(`UPDATE monitor_mail_deliveries SET next_attempt=?
    WHERE (mailbox,portfolio_id,trade_key,next_attempt)=(?,?,?,?)`)

  const key = job => [job.mailbox, job.portfolioId, job.tradeId, job.reservedUntil]
  return {
    claim(mailbox, portfolioIds, now) {
      const ids = JSON.stringify(portfolioIds)
      db.exec('BEGIN IMMEDIATE')
      try {
        // Existing mailboxes already have a closing-order cutoff. Start the
        // opening-order window when the expanded notification first runs.
        enableOpenings.run(mailbox, now)
        removeUnwatched.run(mailbox, ids)
        addNew.run(mailbox, now, ids)
        const row = next.get(mailbox, now - day, now, now)
        let job
        if (row) {
          const reservedUntil = now + deliveryLease
          reserve.run(mailbox, row.portfolioId, row.tradeId, reservedUntil)
          job = { mailbox, portfolioId: row.portfolioId, tradeId: row.tradeId,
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
    retry: (job, now) => retry.run(now + Math.min(900_000, 15_000 * 2 ** Math.min(6, job.attempts - 1)), ...key(job)),
  }
}
