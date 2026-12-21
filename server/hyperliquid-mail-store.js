import { randomUUID } from 'node:crypto'
import { freshnessMs } from './close-mail-store.js'

const retryDelay = 30_000
const maxBatchEvents = 300
const deliveryLease = 120_000
const maxRetryDelay = 15 * 60_000
const largeShortAmountUsdc = 10_000
const shortNotionalPrefix = 'short:'
const shortPnlPrefix = 'short-pnl:'
const pending = 'sent_at IS NULL AND suppressed_at IS NULL'
// A threshold alert needs all contributing fills. Other events in its SMTP batch expire independently.
const firstFillTime = "coalesce(payload ->> '$.fills[0].time', time)"

export function migrateHyperliquidReductionMail(db, at) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('hyperliquid_mail_sources') WHERE name='reduction_since'").get()) return
  db.exec('ALTER TABLE hyperliquid_mail_sources ADD COLUMN reduction_since INTEGER NOT NULL DEFAULT 0')
  db.prepare('UPDATE hyperliquid_mail_sources SET reduction_since=?').run(at)

  const legacyReduction = `${pending} AND fill_id LIKE '${shortNotionalPrefix}[%'
    AND payload ->> '$.fills[0].side'='B'`
  // Recheck unsent reductions under the P&L rule and retain their fills for the same order.
  db.prepare(`UPDATE hyperliquid_mail_short_fills
    SET order_key=? || substr(order_key,?), notional_usdc=NULL
    WHERE order_key LIKE '${shortNotionalPrefix}[%' AND payload ->> '$.side'='B'`)
    .run(shortPnlPrefix, shortNotionalPrefix.length + 1)
  db.prepare(`INSERT INTO hyperliquid_mail_short_fills
    (mailbox,address,order_key,fill_id,symbol,time,notional,notional_usdc,payload)
    SELECT mailbox,address,? || substr(fill_id,?),f.value ->> '$.id',f.value ->> '$.symbol',
      f.value ->> '$.time',f.value ->> '$.notional',NULL,f.value
    FROM hyperliquid_mail_events, json_each(payload,'$.fills') f
    WHERE ${legacyReduction} ON CONFLICT DO NOTHING`)
    .run(shortPnlPrefix, shortNotionalPrefix.length + 1)
  db.prepare(`UPDATE hyperliquid_mail_events SET suppressed_at=? WHERE ${legacyReduction}`).run(at)
}

export function createHyperliquidMailStore(db) {
  const removeSources = db.prepare(`DELETE FROM hyperliquid_mail_sources
    WHERE mailbox NOT IN (SELECT value FROM json_each(?)) OR address NOT IN (SELECT value FROM json_each(?))`)
  const registerSources = db.prepare(`INSERT INTO hyperliquid_mail_sources (mailbox,address,since,short_since,reduction_since)
    SELECT m.value,a.value,:at,:at,:at FROM json_each(:mailboxes) m CROSS JOIN json_each(:addresses) a
    WHERE true ON CONFLICT DO NOTHING`)
  const enqueue = db.prepare(`INSERT INTO hyperliquid_mail_events (mailbox,address,fill_id,time,queued_at,payload)
    SELECT mailbox,address,?,?,?,? FROM hyperliquid_mail_sources WHERE address=? AND since<? ON CONFLICT DO NOTHING`)
  const expire = db.prepare(`UPDATE hyperliquid_mail_events SET suppressed_at=?
    WHERE ${pending} AND ${firstFillTime}<?`)
  const mailMode = db.prepare('SELECT mode,changed_at AS changedAt FROM monitor_portfolio_mail_modes WHERE portfolio_id=?')
  const suppressPartial = db.prepare(`UPDATE hyperliquid_mail_events SET suppressed_at=? WHERE ${pending}
    AND coalesce((SELECT mode FROM monitor_portfolio_mail_modes WHERE portfolio_id='hyperliquid:' || address), 'open-close') = 'open-close'
    AND json_type(payload,'$.fills') IS NULL
    AND NOT coalesce((payload ->> '$.start')=0 OR ((payload ->> '$.quantity') >= abs(payload ->> '$.start') AND (
      ((payload ->> '$.start')>0 AND (payload ->> '$.side')='A') OR
      ((payload ->> '$.start')<0 AND (payload ->> '$.side')='B'))),0)`)
  const removeUnwatchedShorts = db.prepare(`DELETE FROM hyperliquid_mail_short_fills AS f WHERE NOT EXISTS (
    SELECT 1 FROM hyperliquid_mail_sources s WHERE (s.mailbox,s.address)=(f.mailbox,f.address))`)
  const removePreviousModeShorts = db.prepare(`DELETE FROM hyperliquid_mail_short_fills AS f WHERE EXISTS (
    SELECT 1 FROM monitor_portfolio_mail_modes m WHERE m.portfolio_id='hyperliquid:' || f.address
    AND (m.mode='all' OR f.time<=m.changed_at))`)
  const holdShort = db.prepare(`INSERT INTO hyperliquid_mail_short_fills
    (mailbox,address,order_key,fill_id,symbol,time,notional,notional_usdc,payload)
    SELECT s.mailbox,:address,:orderKey,:fillId,:symbol,:time,:notional,:notionalUsdc,:payload
    FROM hyperliquid_mail_sources s WHERE s.address=:address
    AND :time>max(s.since,s.short_since,:modeAt,CASE WHEN :reduction THEN s.reduction_since ELSE 0 END)
    AND NOT EXISTS (SELECT 1 FROM hyperliquid_mail_events e
      WHERE (e.mailbox,e.address,e.fill_id)=(s.mailbox,:address,:orderKey))
    ON CONFLICT DO NOTHING RETURNING mailbox`)
  const shortTotal = db.prepare(`SELECT sum(notional_usdc) AS notional,
    sum((payload ->> '$.pnl') * (notional_usdc / notional)) AS pnl FROM hyperliquid_mail_short_fills
    WHERE (mailbox,address,order_key)=(?,?,?) AND time>=? HAVING count(*)=count(notional_usdc)`)
  const shortEntries = db.prepare(`SELECT payload FROM hyperliquid_mail_short_fills
    WHERE (mailbox,address,order_key)=(?,?,?) AND time>=? ORDER BY time,fill_id`)
  const deleteShortOrder = db.prepare(`DELETE FROM hyperliquid_mail_short_fills WHERE (mailbox,address,order_key)=(?,?,?)`)
  const enqueueShortOrder = db.prepare(`INSERT INTO hyperliquid_mail_events (mailbox,address,fill_id,time,queued_at,payload)
    VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
  const unvaluedSymbols = db.prepare(`SELECT DISTINCT symbol FROM hyperliquid_mail_short_fills
    WHERE notional_usdc IS NULL AND time>=?`)
  const valueShortFills = db.prepare(`UPDATE hyperliquid_mail_short_fills SET notional_usdc=notional*?
    WHERE symbol=? AND notional_usdc IS NULL AND time>=? RETURNING mailbox,address,order_key AS orderKey`)
  const assigned = db.prepare(`SELECT batch_id AS batchId,attempts FROM hyperliquid_mail_events
    WHERE mailbox=? AND ${pending} AND batch_id IS NOT NULL AND next_attempt<=?
    ORDER BY next_attempt,queued_at LIMIT 1`)
  const lastAccepted = db.prepare(`SELECT max(sent_at) AS sentAt FROM hyperliquid_mail_events
    WHERE mailbox=? AND sent_at IS NOT NULL`)
  const assign = db.prepare(`UPDATE hyperliquid_mail_events SET batch_id=? WHERE rowid IN (
    SELECT rowid FROM hyperliquid_mail_events WHERE mailbox=? AND ${pending} AND batch_id IS NULL
    ORDER BY queued_at,time,address,fill_id LIMIT ?)`)
  const reserve = db.prepare(`UPDATE hyperliquid_mail_events SET attempts=attempts+1,next_attempt=?
    WHERE mailbox=? AND batch_id=? AND ${pending}`)
  const entries = db.prepare(`SELECT address,fill_id AS eventId,payload FROM hyperliquid_mail_events
    WHERE mailbox=? AND batch_id=? AND ${pending} ORDER BY time,address,fill_id`)
  const markSent = db.prepare(`UPDATE hyperliquid_mail_events SET sent_at=?,payload=NULL,last_error=''
    WHERE mailbox=? AND batch_id=? AND next_attempt=? AND ${pending}`)
  const defer = db.prepare(`UPDATE hyperliquid_mail_events SET next_attempt=?,last_error=?,
    suppressed_at=CASE WHEN ${firstFillTime}<? THEN ? END
    WHERE mailbox=? AND batch_id=? AND next_attempt=? AND ${pending} RETURNING suppressed_at`)
  const authCooldown = db.prepare(`SELECT max(next_attempt) AS retryAt FROM hyperliquid_mail_events
    WHERE ${pending} AND last_error GLOB 'EAUTH*'`)
  const pendingStatus = db.prepare(`SELECT count(DISTINCT address || '/' || fill_id) AS pending,
    coalesce(max(last_error <> ''),0) AS retrying, coalesce(max(last_error GLOB 'EAUTH*'),0) AS authFailed FROM hyperliquid_mail_events
    WHERE ${pending} AND mailbox IN (SELECT value FROM json_each(?)) AND ${firstFillTime}>=?`)

  function transaction(write) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function claim(mailbox, at) {
    expire.run(at, at - freshnessMs)
    if (authCooldown.get().retryAt > at) return
    const existing = assigned.get(mailbox, at)
    let batchId = existing?.batchId
    if (!batchId) {
      batchId = randomUUID()
      if (!assign.run(batchId, mailbox, maxBatchEvents).changes) return
    }
    const reservedUntil = at + deliveryLease
    reserve.run(reservedUntil, mailbox, batchId)
    const fills = entries.all(mailbox, batchId).flatMap(({ address, eventId, payload }) => {
      const event = JSON.parse(payload)
      return event.fills
        ? event.fills.map(fill => ({ address, fill: { ...fill, mailOrderKey: eventId } }))
        : [{ address, fill: event }]
    }).sort((a, b) => a.fill.time - b.fill.time)
    return { mailbox, batchId, reservedUntil, attempts: (existing?.attempts ?? 0) + 1, fills }
  }

  function qualifyShortOrder(mailbox, address, orderKey, at) {
    const key = [mailbox, address, orderKey]
    const freshAfter = at - freshnessMs
    const totals = shortTotal.get(...key, freshAfter)
    if (!totals) return false
    const eligible = orderKey.startsWith(shortPnlPrefix)
      ? Math.abs(totals.pnl ?? 0) - largeShortAmountUsdc > largeShortAmountUsdc * Number.EPSILON
      : totals.notional >= largeShortAmountUsdc
    if (!eligible) return false
    const fills = shortEntries.all(...key, freshAfter).map(({ payload }) => JSON.parse(payload))
    const { changes } = enqueueShortOrder.run(...key, fills.at(-1).time, at, JSON.stringify({ fills }))
    deleteShortOrder.run(...key)
    return changes > 0
  }

  return {
    sync(mailboxIds, addresses, at) {
      const mailboxes = JSON.stringify(mailboxIds)
      const wallets = JSON.stringify(addresses)
      transaction(() => {
        removeSources.run(mailboxes, wallets)
        registerSources.run({ at, mailboxes, addresses: wallets })
        removeUnwatchedShorts.run()
      })
    },
    enqueue(address, fill, at) {
      const { start, side, quantity, time, symbol, orderId, notional, id } = fill
      if (time < at - freshnessMs) return
      const transition = start === 0 || quantity >= Math.abs(start) && (start > 0 ? side === 'A' : side === 'B')
      const preference = transition ? undefined : mailMode.get('hyperliquid:' + address)
      if (transition || preference?.mode === 'all' && time > preference.changedAt) {
        enqueue.run(id, time, at, JSON.stringify(fill), address, time)
        return
      }
      if (preference?.mode === 'all' || !(start < 0) || !Number.isFinite(notional) || !(notional > 0)) return

      const reduction = side === 'B'
      const prefix = reduction ? shortPnlPrefix : shortNotionalPrefix
      const orderKey = prefix + JSON.stringify([symbol, side, orderId ?? null, orderId == null ? id : null])
      const notionalUsdc = symbol.includes(':') ? null : notional
      const held = holdShort.all({ address, orderKey, fillId: id, symbol, time, notional, notionalUsdc,
        payload: JSON.stringify(fill), modeAt: preference?.changedAt ?? 0, reduction: Number(reduction) })
      if (notionalUsdc != null) {
        for (const { mailbox } of held) qualifyShortOrder(mailbox, address, orderKey, at)
      }
    },
    unvaluedSymbols: (at = Date.now()) => unvaluedSymbols.all(at - freshnessMs).map(({ symbol }) => symbol),
    valueShortOrders(rates, at) {
      if (!rates.size) return false
      return transaction(() => {
        const orders = new Map()
        for (const [symbol, rate] of rates) {
          if (!Number.isFinite(rate) || !(rate > 0)) continue
          for (const { mailbox, address, orderKey } of valueShortFills.all(rate, symbol, at - freshnessMs)) {
            const key = [mailbox, address, orderKey]
            orders.set(JSON.stringify(key), key)
          }
        }
        let queued = false
        for (const key of orders.values()) queued = qualifyShortOrder(...key, at) || queued
        return queued
      })
    },
    applyModes(at) {
      suppressPartial.run(at)
      removePreviousModeShorts.run()
    },
    claim: (mailbox, at) => transaction(() => claim(mailbox, at)),
    sent: (job, at) => markSent.run(at, job.mailbox, job.batchId, job.reservedUntil),
    retry(job, at, error) {
      const baseDelay = error.startsWith('EAUTH') ? 120_000 : retryDelay
      const delay = Math.min(maxRetryDelay, baseDelay * 2 ** Math.min(job.attempts - 1, 5))
      const nextAttempt = at + delay
      return defer.all(nextAttempt, error, nextAttempt - freshnessMs, at, job.mailbox, job.batchId, job.reservedUntil)
        .some(row => row.suppressed_at == null)
    },
    status(mailboxIds, at = Date.now()) {
      const { pending, retrying, authFailed } = pendingStatus.get(JSON.stringify(mailboxIds), at - freshnessMs)
      return { pending, retrying: Boolean(retrying), authFailed: Boolean(authFailed),
        lastAcceptedAt: Math.max(0, ...mailboxIds.map(id => lastAccepted.get(id).sentAt ?? 0)) || null }
    },
  }
}
