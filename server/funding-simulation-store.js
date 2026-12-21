import Decimal from 'decimal.js'

// A public settlement gives the rate and mark. It cannot prove that a
// millisecond-long position was counted. Always preserve the zero-funding case.
function withOutcome({ payload, id, rate, mark, fundingAt }) {
  const run = { ...JSON.parse(payload), id }
  if (run.leverage == null && run.leverageMode !== 'max') {
    Object.assign(run, { sizingMode: 'notional', leverage: 1, amount: run.notional, margin: run.notional })
  }
  if (run.state !== 'closed') return run
  const { entry, exit, side } = run
  const signedSize = new Decimal(entry.quantity).mul(side === 'LONG' ? 1 : -1)
  const turnover = new Decimal(entry.value).plus(exit.value)
  const fees = turnover.mul(run.feePercent).div(100)
  const slippage = turnover.mul(run.slippagePercent).div(100)
  const trading = new Decimal(exit.value).minus(entry.value).mul(signedSize.isPositive() ? 1 : -1)
  const without = trading.minus(fees).minus(slippage)
  const entryMargin = new Decimal(entry.value).div(run.leverage)
  const settled = fundingAt != null && fundingAt >= run.scheduledAt && fundingAt < run.scheduledAt + 60_000
    && rate != null && Number.isFinite(Number(rate)) && Number(mark) > 0
  const funding = settled ? signedSize.negated().mul(mark).mul(rate) : null
  const result = { entryMargin: entryMargin.toNumber(), returnWithoutFunding: without.div(entryMargin).toNumber(),
    returnWithFunding: funding ? without.plus(funding).div(entryMargin).toNumber() : null,
    pricePnl: trading.toNumber(), fees: fees.toNumber(), slippage: slippage.toNumber(),
    withoutFunding: without.toNumber(), funding: funding?.toNumber() ?? null,
    withFunding: funding ? without.plus(funding).toNumber() : null,
    fundingAt: settled ? fundingAt : null, rate: settled ? Number(rate) : null, mark: settled ? mark : null }
  return { ...run, result }
}

export function createFundingSimulationStore(db, pnl) {
  const insert = db.prepare('INSERT INTO funding_simulations (symbol, scheduled_at, state, payload) VALUES (?, ?, ?, ?)')
  const change = db.prepare('UPDATE funding_simulations SET state=?, payload=? WHERE id=? AND state=?')
  const active = db.prepare("SELECT id, payload FROM funding_simulations WHERE state IN ('waiting','open') ORDER BY id DESC")
  const joined = `SELECT s.id, s.payload, m.funding_at AS fundingAt, m.funding_rate AS rate, m.funding_mark_price AS mark
    FROM funding_simulations s LEFT JOIN funding_market_settlements m
      ON m.scheduled_at=s.scheduled_at AND m.symbol=s.symbol`
  const history = db.prepare(joined + " WHERE s.state NOT IN ('waiting','open') ORDER BY s.id DESC LIMIT 100")
  const one = db.prepare(joined + ' WHERE s.id=?')
  const autoHistory = db.prepare(joined + " WHERE json_extract(s.payload,'$.automatic')=1 AND s.scheduled_at >= ? ORDER BY s.scheduled_at DESC")
  // Bound the replay to actual depth snapshots around settlement. The
  // (plan, sample) index also keeps long pre-settlement histories out.
  const books = db.prepare(`SELECT time, floating FROM funding_pnl_events
    WHERE plan IN (?,?) AND sample BETWEEN ? AND ? AND event IN ('book','depth') ORDER BY time`)
  const autoRead = db.prepare('SELECT payload FROM funding_auto_simulation WHERE id=1')
  const autoSet = db.prepare('INSERT INTO funding_auto_simulation VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
  const automaticAt = db.prepare("SELECT 1 FROM funding_simulations WHERE scheduled_at=? AND json_extract(payload,'$.automatic')=1")
  return {
    pnl,
    detail(id, cursor) {
      const row = one.get(id)
      return pnl.detail(row && withOutcome(row), cursor)
    },
    auto: () => JSON.parse(autoRead.get()?.payload ?? 'null'),
    setAuto: config => autoSet.run(JSON.stringify(config)),
    autoHistory(from, replay = false) {
      const runs = autoHistory.all(from).map(withOutcome)
      if (replay) for (const row of runs) {
        if (row.result?.withFunding == null) continue
        row.books = books.all('sim:' + row.id, 'replay:' + row.id, 'book:' + row.scheduledAt, 'book:' + (row.scheduledAt + 1200))
      }
      return runs
    },
    automaticAt: period => !!automaticAt.get(period),
    create(run) {
      const { lastInsertRowid } = insert.run(run.symbol, run.scheduledAt, run.state, JSON.stringify(run))
      return { ...run, id: Number(lastInsertRowid) }
    },
    update(before, run) {
      return change.run(run.state, JSON.stringify(run), run.id, before).changes === 1
    },
    active: () => active.all().map(withOutcome),
    recent: () => history.all().map(withOutcome),
  }
}
