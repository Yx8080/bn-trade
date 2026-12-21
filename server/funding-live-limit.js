import Decimal from 'decimal.js'

// A checkpoint is only a cache. The confirmed plan and its actual fills and
// bills remain the source of truth, including after a restart or a late bill.
export function createFundingLossLimit(db, pnl) {
  const completed = db.prepare(`SELECT p.payload, i.entries FROM funding_live_plans p
    LEFT JOIN funding_live_income i ON i.plan_id=p.id
    WHERE p.owner=? AND json_extract(p.payload,'$.seriesId')=? AND p.scheduled_at>?
      AND p.state IN ('closed','resolved') ORDER BY p.scheduled_at`)
  const stop = db.prepare(`UPDATE funding_live_plans SET state='cancelled', version=version+1,
    scheduled_at=json_extract(payload,'$.scheduledAt'),
    payload=json_set(payload,'$.state','cancelled','$.version',version+1,'$.reason',?,
      '$.stoppedByLoss',json('true'),'$.netUsdt',?)
    WHERE owner=? AND state='waiting' AND json_extract(payload,'$.seriesId')=?`)
  const checkpoints = new Map()

  function status(plan) {
    const { owner, seriesId, maxLossUsdt } = plan
    if (!seriesId || !Number.isFinite(maxLossUsdt) || maxLossUsdt <= 0) throw Error('Invalid loss limit')
    const key = owner + '/' + seriesId
    const point = checkpoints.get(key) ?? { at: 0, count: 0, net: new Decimal(0) }
    checkpoints.set(key, point)
    let pending, missingIncomeId
    for (const result of completed.iterate(owner, seriesId, point.at)) {
      const row = JSON.parse(result.payload)
      if (result.entries == null) {
        pending = '等待核对资金费账单'
        missingIncomeId = row.id
        break
      }
      row.income = { entries: JSON.parse(result.entries) }
      const totals = pnl.settledTotals(row)
      if (!totals) {
        pending = '等待核对开平仓成交和手续费'
        break
      }
      if (totals.some(t => t.asset !== 'USDT' && t.net !== 0)) {
        pending = '有非 USDT 收支，无法准确核算净盈亏'
        break
      }
      const net = totals.find(t => t.asset === 'USDT')?.net
      if (!Number.isFinite(net)) throw Error('Invalid settled P&L')
      point.net = point.net.plus(net)
      point.at = row.scheduledAt
      point.count++
    }
    return { netUsdt: point.net.toNumber(), settledRounds: point.count, pending, missingIncomeId,
      reached: point.net.lte(-maxLossUsdt) }
  }

  return {
    status(plan) {
      try { return status(plan) }
      catch {
        // Keep the stop control available when the accounting data is unreadable.
        return { netUsdt: null, settledRounds: null, reached: false, pending: '无法核算计划盈亏，请核对实盘记录' }
      }
    },
    stop(plan, result) {
      const reason = '本计划累计净亏损 ' + Math.abs(result.netUsdt) + ' USDT，已达到 ' + plan.maxLossUsdt + ' USDT 上限，停止后续开仓。'
      stop.run(reason, result.netUsdt, plan.owner, plan.seriesId)
      return reason
    },
    invalidate(row) {
      const key = row.owner + '/' + row.seriesId
      if (checkpoints.get(key)?.at >= row.scheduledAt) checkpoints.delete(key)
    },
    retain(active) {
      if (!checkpoints.size) return
      const keys = new Set(active.map(r => r.owner + '/' + r.seriesId))
      for (const key of checkpoints.keys()) if (!keys.has(key)) checkpoints.delete(key)
    },
  }
}
