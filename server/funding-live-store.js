import { ApiError, invalidData, isDecimal } from '../worker/trading.js'
import { createFundingLossLimit } from './funding-live-limit.js'
import { createReviewStore } from './funding-review.js'

export function createFundingLiveStore(db, pnl) {
  const limit = createFundingLossLimit(db, pnl)
  const add = db.prepare('INSERT INTO funding_live_plans(id,owner,scheduled_at,state,payload) VALUES(?,?,?,?,?)')
  const change = db.prepare('UPDATE funding_live_plans SET state=?,scheduled_at=?,payload=?,version=version+1 WHERE id=? AND owner=? AND version=?')
  const active = db.prepare("SELECT payload FROM funding_live_plans WHERE state NOT IN ('skipped','failed','closed','cancelled','review','resolved')")
  const list = db.prepare(`SELECT p.payload,i.checked_at AS checkedAt,i.entries FROM funding_live_plans p
    LEFT JOIN funding_live_income i ON i.plan_id=p.id WHERE p.owner=? AND
    (p.state NOT IN ('skipped','failed','closed','cancelled','resolved') OR p.rowid IN (
      SELECT rowid FROM funding_live_plans WHERE owner=? AND state IN ('skipped','failed','closed','cancelled','resolved')
      ORDER BY scheduled_at DESC,rowid DESC LIMIT 100
    )) ORDER BY p.scheduled_at=0 DESC,p.scheduled_at DESC,p.rowid DESC`)
  const byPeriod = db.prepare(`SELECT payload FROM funding_live_plans WHERE owner=? AND scheduled_at=?
    AND state NOT IN ('cancelled','skipped','failed')`)
  const income = db.prepare(`INSERT INTO funding_live_income (plan_id,checked_at,entries) VALUES (?,?,?)
    ON CONFLICT(plan_id) DO UPDATE SET checked_at=excluded.checked_at,entries=excluded.entries
    WHERE excluded.checked_at >= funding_live_income.checked_at AND
      (excluded.entries <> '[]' OR funding_live_income.entries = '[]')`)
  const one = db.prepare('SELECT payload FROM funding_live_plans WHERE id=? AND owner=?')
  const timingDue = db.prepare(`SELECT payload FROM funding_live_plans WHERE state='closed'
    AND scheduled_at BETWEEN ? AND ? AND json_extract(payload,'$.timingCheckAt') <= ?
    ORDER BY scheduled_at DESC LIMIT 1`)
  const planIncome = db.prepare('SELECT checked_at AS checkedAt, entries FROM funding_live_income WHERE plan_id=?')
  const unresolved = db.prepare("SELECT 1 FROM funding_live_plans WHERE owner=? AND state IN ('review','opening','closing','retrying','verifying') LIMIT 1")
  const occupied = db.prepare(`SELECT 1 FROM funding_live_plans WHERE owner=? AND id<>?
    AND state IN ('preparing','opening','open','closing','retrying','verifying','review') LIMIT 1`)
  const conflicts = db.prepare(`SELECT 1 FROM funding_live_plans WHERE owner=? AND state='waiting'
    AND (?=1 OR json_extract(payload,'$.continuous')=1) LIMIT 1`)
  const cancel = db.prepare(`UPDATE funding_live_plans SET state='cancelled', version=version+1,
    scheduled_at=json_extract(payload,'$.scheduledAt'),
    payload=json_set(payload,'$.state','cancelled','$.version',version+1)
    WHERE owner=? AND state='waiting' AND ((id=? AND json_extract(payload,'$.continuous') IS NOT 1)
      OR (?=1 AND json_extract(payload,'$.automatic')=1 AND json_extract(payload,'$.continuous') IS NOT 1)
      OR (json_extract(payload,'$.continuous')=1 AND json_extract(payload,'$.seriesId')=?))`)
  const insert = row => add.run(row.id, row.owner, row.scheduledAt, row.state, JSON.stringify(row))
  function transaction(write) {
    db.exec('BEGIN IMMEDIATE')
    try {
      write()
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      if (/UNIQUE constraint/.test(e.message)) throw new ApiError(409, 'DUPLICATE_WINDOW', '该账户同一结算时刻已有实盘计划，请先核对记录。')
      throw e
    }
  }
  return {
    pnl, limit, review: createReviewStore(db, pnl),
    detail(owner, id, cursor) {
      const row = JSON.parse(one.get(id, owner)?.payload ?? 'null')
      const bill = row && planIncome.get(id)
      if (bill) row.income = { checkedAt: bill.checkedAt, entries: JSON.parse(bill.entries) }
      return pnl.detail(row, cursor)
    },
    add(rows) {
      transaction(() => {
        for (const row of rows) {
          if (row.state === 'waiting' && conflicts.get(row.owner, row.continuous ? 1 : 0)) {
            throw new ApiError(409, 'PLAN_CONFLICT', '持续执行不能与其他待执行计划并存，请先停止或取消原计划。')
          }
          insert(row)
        }
      })
    },
    save(row, fields, execution) {
      const next = { ...row, ...fields, version: row.version + 1 }
      const update = () => {
        // While Binance has not announced the next settlement, the task owns
        // no settlement window. Zero reserves only the account's task slot.
        const at = next.awaitingNext ? 0 : next.scheduledAt
        if (!change.run(next.state, at, JSON.stringify(next), row.id, row.owner, row.version).changes) {
          throw new ApiError(409, 'PLAN_CHANGED', '实盘计划状态已变化。')
        }
      }
      // Release the task's window and journal that specific execution together.
      // A concurrent edit or stop invalidates the old task version.
      if (execution) transaction(() => { update(); insert(execution) })
      else update()
      Object.assign(row, next)
      if (row.maxLossUsdt && ['closed','resolved'].includes(row.state)) limit.invalidate(row)
    },
    cancel: (owner, id, automatic) => cancel.run(owner, id, automatic ? 1 : 0, null).changes,
    stopContinuous: (owner, seriesId) => cancel.run(owner, null, 0, seriesId).changes,
    read: (owner, id) => JSON.parse(one.get(id, owner)?.payload ?? 'null'),
    timingDue: at => JSON.parse(timingDue.get(at - 24 * 3600000, at, at)?.payload ?? 'null'),
    active() {
      const rows = active.all().map(row => JSON.parse(row.payload))
      limit.retain(rows)
      return rows
    },
    // Funding is posted per contract and account. Keep the exchange lines
    // separate from order state so reconciliation cannot race a timed close.
    recordIncome(owner, period, rows, checkedAt) {
      const plan = JSON.parse(byPeriod.get(owner, period)?.payload ?? 'null')
      if (!plan?.entrySentAt || !plan.symbol) return
      const entries = rows.filter(r => r?.incomeType === 'FUNDING_FEE' && r.symbol === plan.symbol
        && Number.isSafeInteger(r.time) && r.time >= period && r.time < period + 60000)
        .map(({ asset, income, time }) => {
          if (!isDecimal(income) || typeof asset !== 'string' || !asset) throw invalidData()
          return { asset, income, time }
        })
      if (income.run(plan.id, checkedAt, JSON.stringify(entries)).changes) limit.invalidate(plan)
    },
    history: owner => list.all(owner, owner).map(row => ({ ...JSON.parse(row.payload),
      ...(row.checkedAt && { income: { checkedAt: row.checkedAt, entries: JSON.parse(row.entries) } }) })),
    needsReview: owner => !!unresolved.get(owner),
    occupied: (owner, id) => !!occupied.get(owner, id),
  }
}
