import Decimal from 'decimal.js'
import { ApiError } from '../worker/trading.js'
import { fundingBookFill, settlementReplayMs } from './funding-simulation-book.js'

const pageSize = 100
const key = row => (row.owner ? 'live:' : 'sim:') + row.id
const replayKey = row => 'replay:' + (row.owner ? key(row) : row.id)
const difference = (row, exit, cost) => new Decimal(exit).minus(cost).mul(row.side === 'LONG' ? 1 : -1)
const sum = (rows, field) => rows.reduce((total, r) => total.plus(r[field]), new Decimal(0))

// Use actual trade-level amounts only when the fills cover both sides. Order
// averages remain useful while the independent execution ledger catches up.
function settled(row, trades) {
  const size = row.entry.executedQty
  if (!['closed', 'resolved'].includes(row.state) ||
      !sum(trades.filter(t => t.event === 'entry'), 'quantity').eq(size) ||
      !sum(trades.filter(t => t.event === 'exit'), 'quantity').eq(size)) return null
  const lines = row.income?.entries ?? []
  const assets = new Set(['USDT', ...trades.flatMap(t => [t.realizedAsset, t.feeAsset]), ...lines.map(l => l.asset)])
  return [...assets].map(asset => {
    const gross = sum(trades.filter(t => t.realizedAsset === asset), 'realized')
    const fee = sum(trades.filter(t => t.feeAsset === asset), 'fee')
    const funding = sum(lines.filter(l => l.asset === asset), 'income')
    return { asset, gross: gross.toNumber(), fee: fee.toNumber(), funding: lines.length ? funding.toNumber() : null,
      net: gross.minus(fee).plus(funding).toNumber() }
  })
}

export function createFundingPnlStore(db) {
  const insert = db.prepare(`INSERT INTO funding_pnl_events
    (plan, sample, time, event, price, quantity, remaining, realized, floating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(plan, sample) DO NOTHING`)
  const lastExit = db.prepare("SELECT realized, remaining FROM funding_pnl_events WHERE plan=? AND event='exit' ORDER BY seq DESC LIMIT 1")
  const latest = db.prepare('SELECT time, remaining, realized, floating FROM funding_pnl_events WHERE plan=? ORDER BY seq DESC LIMIT 1')
  const matched = db.prepare('SELECT payload FROM funding_matched_exits WHERE plan_id=?')
  const saveMatch = db.prepare('INSERT INTO funding_matched_exits VALUES (?,?) ON CONFLICT(plan_id) DO NOTHING')
  const peak = db.prepare(`SELECT floating AS high, time AS highAt FROM funding_pnl_events
    WHERE plan=? AND time<=? AND floating IS NOT NULL ORDER BY floating DESC LIMIT 1`)
  const trough = db.prepare(`SELECT floating AS low, time AS lowAt FROM funding_pnl_events
    WHERE plan=? AND time<=? AND floating IS NOT NULL ORDER BY floating LIMIT 1`)
  const count = db.prepare(`SELECT count(*) AS total, count(floating) AS samples,
    count(*) FILTER (WHERE event='depth') AS insufficient FROM funding_pnl_events WHERE plan=? AND time<=?`)
  const events = db.prepare(`SELECT seq,time,event,price,quantity,remaining,realized,floating
    FROM funding_pnl_events WHERE plan=? AND time<=? AND seq<? ORDER BY seq DESC LIMIT ?`)
  const windowBooks = db.prepare(`SELECT time,price,realized,floating FROM funding_pnl_events
    WHERE plan=? AND sample BETWEEN ? AND ? AND event IN ('book','depth') ORDER BY time`)
  const marketFunding = db.prepare(`SELECT funding_at AS fundingAt FROM funding_market_settlements
    WHERE scheduled_at=? AND symbol=? AND funding_at>=scheduled_at AND funding_at<scheduled_at+60000`)
  const finalExit = db.prepare(`SELECT time,realized FROM funding_pnl_events WHERE plan=?
    AND event IN ('exit','external') AND remaining='0' ORDER BY seq DESC LIMIT 1`)
  const fills = db.prepare(`SELECT e.event, f.time, f.quantity, f.price, f.realized, f.realized_asset AS realizedAsset,
    f.fee, f.fee_asset AS feeAsset FROM funding_pnl_events e
    JOIN platform_orders o ON o.client_id=e.sample AND o.environment='live' AND o.market='futures'
      AND o.user_id=? AND o.symbol=?
    JOIN platform_fills f ON f.environment=o.environment AND f.market=o.market AND f.user_id=o.user_id AND f.client_id=o.client_id
    WHERE e.plan=? AND e.event IN ('entry','exit') ORDER BY f.time, e.seq, f.trade_id`)
  const errors = new Set()
  const pending = []
  let scheduled

  function write(row, event, book) {
    // Reprice the original size in an isolated series. Never write a
    // hypothetical exit into the actual holdings, extremes or loss limit.
    const plan = event === 'replay' ? replayKey(row) : key(row)
    const live = !!row.owner
    const entry = row.entry
    const size = live ? entry.executedQty : entry.quantity
    const price = live ? entry.avgPrice : entry.price
    const remaining = event === 'replay' ? size : live ? row.remainingQty ?? size : event === 'exit' ? '0' : size
    if (event === 'entry') {
      insert.run(plan, live ? row.openId : event, live ? entry.exchangeAt ?? row.entryAckAt : entry.time, event, price, size, size, 0, null)
      return
    }
    const previous = live && remaining !== size ? lastExit.get(plan) : null
    const before = previous?.remaining ?? size
    const prior = previous ? previous.realized : 0
    if (event === 'exit') {
      const exit = row.exit
      const quantity = live ? exit.executedQty : exit.quantity
      if (Number(quantity) <= 0) return
      const at = live ? exit.exchangeAt ?? row.exitAckAt : exit.time
      const avg = live ? exit.avgPrice : exit.price
      // A missing partial receipt or price must not silently turn into zero.
      const realized = live
        ? prior != null && new Decimal(remaining).plus(quantity).eq(before) && Number(price) > 0 && Number(avg) > 0
          ? difference(row, avg, price).mul(quantity).plus(prior).toNumber() : null
        : difference(row, exit.value, entry.value).toNumber()
      insert.run(plan, live ? row.closeId : event, at, event, avg, quantity, remaining, realized, null)
      return
    }
    const realized = new Decimal(before).eq(remaining) ? prior : null
    const sample = 'book:' + book.time
    let fill
    try {
      fill = fundingBookFill(book, { ...row, state: 'open', entry: { quantity: remaining } })
    } catch {
      insert.run(plan, sample, book.time, 'depth', null, null, remaining, realized, null)
      return
    }
    const cost = live ? new Decimal(price).mul(remaining) : entry.value
    const floating = Number(price) > 0 ? difference(row, fill.value, cost).toNumber() : null
    insert.run(plan, sample, book.time, event === 'replay' ? 'book' : event, fill.price, null, remaining, realized, floating)
  }

  // Keep writes and order-book arithmetic out of the order submission stack.
  // Snapshot the mutable plan so back-to-back exits retain their own IDs.
  function flush() {
    clearImmediate(scheduled)
    scheduled = undefined
    if (!pending.length) return
    // Several simulations can consume the same tick. Commit the batch once.
    const batch = pending.splice(0)
    try {
      db.exec('SAVEPOINT funding_samples')
      for (const { row, event, book } of batch) {
        try { write(row, event, book) } catch { errors.add(key(row)) }
      }
      db.exec('RELEASE funding_samples')
    } catch {
      try { db.exec('ROLLBACK TO funding_samples; RELEASE funding_samples') } catch { /* Already rolled back. */ }
      for (const { row } of batch) errors.add(key(row))
    }
  }
  function record(row, event, book) {
    pending.push({ row: { ...row }, event, book })
    scheduled ??= setImmediate(flush)
  }

  function recordMatchedExit(row, match) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (saveMatch.run(row.id, JSON.stringify(match)).changes) {
        insert.run(key(row), 'external:' + match.orderId, match.time, 'external', match.price, match.quantity, '0',
          sum(match.trades, 'realized').toNumber(), null)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  // The loss limit needs only matched fills, never charts or price estimates.
  function settledTotals(row) {
    if (!row.entry) return null
    const match = !row.exitSentAt && matched.get(row.id)
    const trades = match ? JSON.parse(match.payload).trades : fills.all(row.owner, row.symbol, key(row))
    return settled(row, trades)
  }

  function summary(row, detail = false) {
    const plan = key(row)
    const last = latest.get(plan)
    if (!last && !errors.has(plan)) return
    const match = row.owner && row.state === 'closed' && !row.exitSentAt ? matched.get(row.id) : undefined
    const { trades: matchedTrades, ...externalExit } = match ? JSON.parse(match.payload) : {}
    const until = externalExit.time ?? Number.MAX_SAFE_INTEGER
    const trades = matchedTrades ?? (row.owner && (detail || row.state === 'closed' || row.state === 'resolved')
      ? fills.all(row.owner, row.symbol, plan) : [])
    const totals = row.owner && row.entry ? settled(row, trades) : null
    // Both trade sources are ordered by fill time. Wait for quantity coverage
    // on both legs and keep independently matched exits out of plan timing.
    const fillTimes = {}
    if (totals) for (const { event, time } of trades) {
      if (event !== 'entry' && (event !== 'exit' || match)) continue
      fillTimes[event] ??= { first: time }
      fillTimes[event].last = time
    }
    const result = { high: null, low: null, ...peak.get(plan, until), ...trough.get(plan, until), last, totals,
      ...(totals && { fillTimes }),
      ...(match && { externalExit }), error: errors.has(plan) }
    return detail ? { ...result, trades } : result
  }

  // A read error here must not turn a successful confirmation into an
  // ambiguous response or prevent the user seeing the execution journal.
  function report(row) {
    try { return summary(row) }
    catch { return { error: true, high: null, low: null, totals: null } }
  }

  function detail(row, cursor) {
    if (!row) throw new ApiError(404, 'PLAN_NOT_FOUND', '未找到该计划。')
    const before = cursor == null ? Number.MAX_SAFE_INTEGER : Number(cursor)
    if (!Number.isSafeInteger(before) || before < 1) throw new ApiError(400, 'INVALID_CURSOR', '无效的盈亏记录页。')
    const plan = key(row)
    const report = summary(row, true)
    const until = report?.externalExit?.time ?? Number.MAX_SAFE_INTEGER
    const points = events.all(plan, until, before, pageSize + 1)
    const more = points.length > pageSize
    if (more) points.pop()
    // Keep the settlement chart stable when paging the execution journal.
    const exit = finalExit.get(plan)
    if (exit) {
      exit.time = report?.fillTimes?.exit?.last ?? exit.time
      exit.realized = report?.totals?.find(t => t.asset === 'USDT')?.gross ?? exit.realized
    }
    const end = row.scheduledAt + settlementReplayMs
    const books = windowBooks.all(plan, 'book:' + (row.scheduledAt - 5000), 'book:' + Math.min(exit?.time ?? end, end))
    const continuation = exit && exit.time < end
      ? windowBooks.all(replayKey(row), 'book:' + Math.max(row.scheduledAt, exit.time + 1), 'book:' + end) : []
    // Public fundingTime and account income times are independent exchange records.
    // An unchecked bill is distinct from a checked bill with no matching entries.
    const fundingAt = marketFunding.get(row.scheduledAt, row.symbol ?? null)?.fundingAt ?? null
    const incomeTimes = row.owner && row.income
      ? [...new Set(row.income.entries.map(line => line.time))].sort((a, b) => a - b) : null
    return { ...report, ...count.get(plan, until), points, next: more ? points.at(-1).seq : null,
      settlement: { books, continuation, exit, fundingAt, incomeTimes } }
  }

  return { record, recordMatchedExit, flush, detail, report, settledTotals, markError: row => errors.add(key(row)) }
}
