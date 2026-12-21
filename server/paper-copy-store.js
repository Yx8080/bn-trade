import { defaultLeadPortfolios, leadSource } from '../shared/lead-portfolios.js'
import { copySignalDisclosureWindow } from './copy-signals.js'
import { createPaperCopyDetails } from './paper-copy-details.js'

export const paperCopySettings = { notional: 100, feeRate: 0.0006 }
const paperCopyQuoteWindow = 120_000
const day = 86_400_000
const sourceMaxAge = 5 * 60_000
const coverageMaxAge = 90_000
const defaults = Object.fromEntries(defaultLeadPortfolios.map(({ id, name }) => [id, name]))
const guest = 'guest'
const actions = new Set(['open', 'add', 'reduce', 'close', 'increase', 'decrease'])
const missingOpening = '未跟到该仓位的开仓'
const removedPortfolio = '已移除监控'
const positive = value => Number.isFinite(value) && value > 0
const closeEnough = (a, b) => Math.abs(a - b) <= 1e-8 * Math.max(Math.abs(a), Math.abs(b))
const snapPnl = value => Math.abs(value) < 1e-8 ? 0 : value

export function paperCopySignalFreshness({ time, observedAt }, at) {
  if (observedAt - time > copySignalDisclosureWindow) return '公开成交披露较晚，已跳过补录'
  if (at - observedAt > paperCopyQuoteWindow) return '收到信号时的盘口已不可用'
  return null
}

function positionChange(event, position) {
  const { action, previousQuantity, sourceQuantity } = event
  if (action === 'open' || (!position && action === 'increase' && !previousQuantity)) {
    return { action: 'open', sourceQuantity }
  }
  if (!position) return { reason: missingOpening }
  const before = previousQuantity ?? position.sourceQuantity
  if (!closeEnough(position.sourceQuantity, before)) return { reason: '来源仓位数量不连续', interrupt: true }
  if (action === 'add' || action === 'increase') {
    return { action: 'add', sourceQuantity: before + sourceQuantity, quantity: position.quantity * (sourceQuantity / before) }
  }
  if (action === 'close' || closeEnough(sourceQuantity, before)) {
    return { action: 'close', sourceQuantity: 0, quantity: position.quantity }
  }
  if (sourceQuantity > before) return { reason: '来源减仓量超过已跟踪仓位', interrupt: true }
  return { action: 'reduce', sourceQuantity: before - sourceQuantity, quantity: position.quantity * (sourceQuantity / before) }
}

function sourceCoverage({ portfolioId, payload, checkedAt }, at) {
  const state = JSON.parse(payload ?? '{}')
  let lastSample
  switch (leadSource(portfolioId)) {
    case 'okx':
      if (state.current?.error || state.closed?.error) return 'incomplete'
      lastSample = Math.min(state.current?.lastSuccessAt ?? 0, state.closed?.lastSuccessAt ?? 0)
      break
    case 'hyperliquid':
      if (state.fillError || state.fillsResumeAt != null || (state.cappedAt != null && state.cappedAt >= (checkedAt ?? 0))) return 'incomplete'
      lastSample = Object.hasOwn(state, 'fillsThrough') ? state.fillsThrough : state.fillsAt
      break
    default:
      if (state.error) return 'incomplete'
      lastSample = state.sampledThrough
  }
  if (!Number.isSafeInteger(lastSample) || lastSample <= 0 || lastSample > at) return 'waiting'
  return at - lastSample > sourceMaxAge ? 'stale' : 'ready'
}

export function createPaperCopyStore(db, now = Date.now) {
  const readWatchlist = db.prepare('SELECT portfolio_ids AS ids, portfolio_names AS names FROM monitor_watchlists WHERE owner_id = ?')
  const watchlistOwners = db.prepare('SELECT owner_id AS owner FROM monitor_watchlists')
  const savePortfolio = db.prepare(`INSERT INTO paper_copy_portfolios (owner_id, portfolio_id, name, active, since)
    VALUES (?, ?, ?, 1, ?) ON CONFLICT(owner_id, portfolio_id) DO UPDATE SET
      name=excluded.name, active=1, since=CASE WHEN active=1 THEN since ELSE excluded.since END
    WHERE active=0 OR name!=excluded.name`)
  const ownerExists = db.prepare('SELECT 1 FROM paper_copy_portfolios WHERE owner_id=? LIMIT 1')
  const archived = db.prepare(`UPDATE paper_copy_portfolios SET active=0 WHERE owner_id=? AND active=1
    AND portfolio_id NOT IN (SELECT value FROM json_each(?)) RETURNING portfolio_id AS portfolioId`)
  const interruptArchive = db.prepare(`UPDATE paper_copy_positions SET state='interrupted'
    WHERE owner_id=? AND portfolio_id=? AND state='open'`)
  const archivePending = db.prepare(`UPDATE paper_copy_events SET settled_at=?, reason=?
    WHERE owner_id=? AND portfolio_id=? AND settled_at IS NULL`)
  const append = db.prepare(`INSERT INTO paper_copy_events
    (owner_id,portfolio_id,signal_id,position_key,symbol,direction,action,time,observed_at,previous_quantity,source_quantity,source_price)
    SELECT owner_id,portfolio_id,?,?,?,?,?,?,?,?,?,? FROM paper_copy_portfolios
    WHERE portfolio_id=? AND active=1 AND since<=? ON CONFLICT(owner_id,portfolio_id,signal_id) DO NOTHING`)
  const queue = db.prepare(`SELECT id, portfolio_id AS portfolioId, symbol, time, observed_at AS observedAt
    FROM paper_copy_events WHERE settled_at IS NULL ORDER BY id LIMIT 48`)
  const pendingEvent = db.prepare(`SELECT owner_id AS owner, portfolio_id AS portfolioId, position_key AS positionKey, symbol,
    direction, action, time, observed_at AS observedAt, previous_quantity AS previousQuantity, source_quantity AS sourceQuantity
    FROM paper_copy_events WHERE id=? AND settled_at IS NULL`)
  const livePosition = db.prepare(`SELECT id, last_signal_time AS lastSignalTime, source_quantity AS sourceQuantity,
    quantity, entry_price AS entryPrice, net FROM paper_copy_positions
    WHERE owner_id=? AND portfolio_id=? AND position_key=? AND state='open'`)
  const previousSignal = db.prepare(`SELECT max(last_signal_time) AS time FROM paper_copy_positions
    WHERE owner_id=? AND portfolio_id=? AND position_key=?`)
  const interrupted = db.prepare("UPDATE paper_copy_positions SET state='interrupted' WHERE id=?")
  const startPosition = db.prepare(`INSERT INTO paper_copy_positions (owner_id, portfolio_id, position_key, symbol, direction,
    opened_at, state, last_signal_time, source_quantity, quantity, entry_price, net)
    VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`)
  const updatePosition = db.prepare(`UPDATE paper_copy_positions SET state=?, last_signal_time=?, source_quantity=?,
    quantity=?,entry_price=?,net=? WHERE id=?`)
  const skip = db.prepare('UPDATE paper_copy_events SET settled_at=?, reason=? WHERE id=?')
  const filled = db.prepare(`UPDATE paper_copy_events SET settled_at=?, executed_at=?, action=?, price=?, quantity=?, net=?
    WHERE id=?`)
  const coverageSources = db.prepare(`SELECT p.portfolio_id AS portfolioId,
      coalesce(b.payload, o.payload, h.payload) AS payload,
      c.checked_at AS checkedAt,c.continuous_since AS continuousSince,c.last_gap_at AS lastGapAt
    FROM (SELECT DISTINCT portfolio_id FROM paper_copy_portfolios WHERE active=1) p
    LEFT JOIN portfolio_monitor_status b USING (portfolio_id)
    LEFT JOIN okx_lead_monitor_status o USING (portfolio_id)
    LEFT JOIN hyperliquid_monitor_status h ON p.portfolio_id GLOB 'hyperliquid:*'
      AND h.address=substr(p.portfolio_id, length('hyperliquid:') + 1)
    LEFT JOIN paper_copy_source_coverage c USING (portfolio_id)`)
  const saveCoverage = db.prepare(`INSERT INTO paper_copy_source_coverage
    (portfolio_id,checked_at,continuous_since,last_gap_at,state) VALUES (?,?,?,?,?)
    ON CONFLICT (portfolio_id) DO UPDATE SET checked_at=excluded.checked_at,
      continuous_since=excluded.continuous_since,last_gap_at=excluded.last_gap_at,state=excluded.state`)
  const portfolios = db.prepare(`SELECT p.portfolio_id AS portfolioId,p.name,p.active,p.since,
      c.checked_at AS checkedAt,c.continuous_since AS continuousSince,c.last_gap_at AS lastGapAt,c.state AS sourceState,
      sum(case when x.state='open' then 1 else 0 end) AS openCount,
      sum(case when x.state='closed' then 1 else 0 end) AS closedCount,
      sum(case when x.state='interrupted' then 1 else 0 end) AS interruptedCount,
      sum(case when x.state='closed' and x.net>0 then 1 else 0 end) AS wins,
      sum(case when x.state='closed' and x.net<0 then 1 else 0 end) AS losses,
      sum(case when x.state='closed' and x.net=0 then 1 else 0 end) AS breakevens,
      avg(case when x.state='closed' and x.net>0 then x.net end) AS avgWin,
      avg(case when x.state='closed' and x.net<0 then -x.net end) AS avgLoss,
      sum(case when x.state='closed' then x.net else 0 end) AS net
    FROM paper_copy_portfolios p
    LEFT JOIN paper_copy_positions x ON x.owner_id=p.owner_id AND x.portfolio_id=p.portfolio_id
      AND x.opened_at BETWEEN :start AND :end
    LEFT JOIN paper_copy_source_coverage c ON c.portfolio_id=p.portfolio_id
    WHERE p.owner_id=:owner GROUP BY p.portfolio_id ORDER BY p.active DESC, p.portfolio_id`)
  const signalCounts = db.prepare(`SELECT portfolio_id AS portfolioId, count(*) AS candidateCount,
      sum(executed_at IS NOT NULL) AS filledCount, sum(settled_at IS NULL) AS pendingCount,
      sum(settled_at IS NOT NULL AND executed_at IS NULL) AS skippedCount
    FROM paper_copy_events WHERE owner_id=:owner AND time BETWEEN :start AND :end GROUP BY portfolio_id`)
  const skipReasons = db.prepare(`SELECT portfolio_id AS portfolioId,reason,count(*) AS count
    FROM paper_copy_events WHERE owner_id=:owner AND time BETWEEN :start AND :end AND reason IS NOT NULL
    GROUP BY portfolio_id,reason ORDER BY count DESC,reason`)
  const details = createPaperCopyDetails(db)
  const selectEvents = `SELECT id,portfolio_id AS portfolioId,symbol,direction,action,time,observed_at AS observedAt,
      executed_at AS executedAt, price, source_price AS sourcePrice, quantity, net, reason,
      CASE WHEN settled_at IS NULL THEN 'pending' WHEN executed_at IS NULL THEN 'skipped' ELSE 'filled' END AS status
    FROM paper_copy_events WHERE owner_id=:owner`
  const events = db.prepare(`${selectEvents} AND (:portfolioId='' OR portfolio_id=:portfolioId)
    AND time BETWEEN :start AND :end ORDER BY time DESC,id DESC LIMIT 200`)
  const focusEvents = db.prepare(`${selectEvents} AND portfolio_id=:portfolioId AND
    (signal_id=:id OR (:binance AND signal_id>=:id || ':' AND signal_id<:id || ';'))
    ORDER BY time DESC,id DESC LIMIT 200`)

  function transaction(work, lock = true) {
    db.exec(lock ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  // Called inside the same transaction that changes the monitored portfolio list.
  function updateWatchlist(owner, ids, names, at) {
    for (const { portfolioId } of archived.all(owner, JSON.stringify(ids))) {
      interruptArchive.run(owner, portfolioId)
      archivePending.run(at, removedPortfolio, owner, portfolioId)
    }
    for (const id of ids) savePortfolio.run(owner, id, names[id] || defaults[id] || id, at)
  }

  function syncOwner(owner, at) {
    const watchlist = readWatchlist.get(owner)
    updateWatchlist(owner, watchlist ? JSON.parse(watchlist.ids) : Object.keys(defaults),
      watchlist ? JSON.parse(watchlist.names) : {}, at)
  }

  transaction(() => {
    const at = now()
    const owners = new Set([guest, ...watchlistOwners.all().map(row => row.owner)])
    for (const owner of owners) syncOwner(owner, at)
  })

  function checkCoverage(at) {
    transaction(() => {
      for (const row of coverageSources.all()) {
        if (row.checkedAt != null && row.checkedAt >= at) continue
        const state = sourceCoverage(row, at)
        const missedChecks = row.checkedAt != null && at - row.checkedAt > coverageMaxAge
        const gap = missedChecks || (state !== 'ready' && row.continuousSince != null)
        const since = state === 'ready' ? gap ? at : row.continuousSince ?? at : null
        saveCoverage.run(row.portfolioId, at, since, gap ? at : row.lastGapAt, state)
      }
    })
  }

  function findFocus(owner, portfolioId, eventId) {
    if (!eventId) return []
    const source = leadSource(portfolioId)
    const id = source === 'okx' ? 'open:' + eventId : source === 'hyperliquid' ? eventId + ':in' : eventId
    return focusEvents.all({ owner, portfolioId, id, binance: Number(source === 'binance') })
  }

  // Part of each source archive transaction, so a committed observation also commits its simulation signal.
  function record(signals) {
    for (const signal of signals) {
      const { id, portfolioId, positionKey, symbol, direction, action, time, observedAt, price, quantity, previousQuantity } = signal
      if (!leadSource(portfolioId) || !id || !positionKey || !symbol || !['long', 'short'].includes(direction)
        || !actions.has(action) || !Number.isSafeInteger(time) || !Number.isSafeInteger(observedAt)
        || (action !== 'close' && !positive(quantity))) continue
      append.run(String(id), String(positionKey), symbol, direction, action, time, observedAt,
        positive(previousQuantity) || previousQuantity === 0 ? previousQuantity : null, positive(quantity) ? quantity : 0,
        positive(price) ? price : null, portfolioId, time)
    }
  }

  function execute(id, quote, at) {
    const event = pendingEvent.get(id)
    if (!event) return
    const { owner, portfolioId, positionKey, symbol, time, direction } = event
    const position = livePosition.get(owner, portfolioId, positionKey)
    if (time < (position?.lastSignalTime ?? previousSignal.get(owner, portfolioId, positionKey).time)) {
      if (position) interrupted.run(position.id)
      skip.run(at, '补到较早的信号，仓位顺序无法核对', id)
      return
    }
    const change = positionChange(event, position)
    const reason = change.reason ?? paperCopySignalFreshness(event, at) ?? (quote ? null : '未取得有效盘口报价')
    if (reason) {
      if (position && (change.interrupt || !change.reason)) interrupted.run(position.id)
      skip.run(at, reason, id)
      return
    }
    const increasing = change.action === 'open' || change.action === 'add'
    const price = (direction === 'long') === increasing ? quote.ask : quote.bid
    const quantity = change.action === 'open' ? paperCopySettings.notional / price : change.quantity
    const fee = quantity * price * paperCopySettings.feeRate
    const realized = increasing ? 0 : quantity * (price - position.entryPrice) * (direction === 'long' ? 1 : -1)
    const net = realized - fee
    if (!positive(quantity) || !Number.isFinite(net) || !Number.isFinite(change.sourceQuantity)) {
      if (position) interrupted.run(position.id)
      skip.run(at, '信号数量无法换算', id)
      return
    }
    if (change.action === 'open') {
      if (position) interrupted.run(position.id)
      startPosition.run(owner, portfolioId, positionKey, symbol, direction, quote.at, time, change.sourceQuantity, quantity, price, net)
    } else {
      const after = change.action === 'close' ? 0 : position.quantity + (increasing ? quantity : -quantity)
      const entry = increasing ? position.entryPrice + (price - position.entryPrice) * (quantity / after) : position.entryPrice
      updatePosition.run(after ? 'open' : 'closed', time, change.sourceQuantity, after, entry,
        after ? position.net + net : snapPnl(position.net + net), position.id)
    }
    filled.run(at, quote.at, change.action, price, quantity, net, id)
  }

  return {
    record, updateWatchlist, checkCoverage,
    pending: () => queue.all(),
    settle(results) {
      const at = now()
      transaction(() => { for (const { id, quote } of results) execute(id, quote, at) })
    },
    positionDetail(owner, portfolioId, id) {
      return transaction(() => details.detail({ owner: owner ?? guest, portfolioId, id }), false)
    },
    dashboard(owner, { days = 1, portfolioId = '', eventId } = {}) {
      const key = owner ?? guest
      const end = now()
      const start = Math.max(0, end - days * day)
      if (!ownerExists.get(key)) transaction(() => syncOwner(key, end))
      return transaction(() => {
        const query = { owner: key, start, end }
        const counts = new Map(signalCounts.all(query).map(({ portfolioId, ...row }) => [portfolioId, row]))
        const reasons = new Map()
        for (const { portfolioId, ...row } of skipReasons.all(query)) {
          if (!reasons.has(portfolioId)) reasons.set(portfolioId, [])
          reasons.get(portfolioId).push(row)
        }
        return {
          settings: paperCopySettings,
          window: { days, start, end },
          detailPortfolioId: portfolioId,
          portfolios: portfolios.all(query).map(({ avgWin, avgLoss, active, checkedAt, continuousSince, lastGapAt, sourceState, ...row }) => {
            const skips = reasons.get(row.portfolioId) ?? []
            const state = checkedAt == null ? 'waiting' : end - checkedAt > coverageMaxAge ? 'stale' : sourceState
            return {
              ...row, active: Boolean(active), source: leadSource(row.portfolioId),
              ...(counts.get(row.portfolioId) ?? { candidateCount: 0, filledCount: 0, pendingCount: 0, skippedCount: 0 }),
              skipReasons: skips,
              gapCount: skips.reduce((total, { reason, count }) =>
                reason !== missingOpening && reason !== removedPortfolio ? total + count : total, 0),
              coverage: { state, since: continuousSince, lastGapAt },
              winRate: row.closedCount ? row.wins / row.closedCount : null,
              payoffRatio: avgWin !== null && avgLoss !== null ? avgWin / avgLoss : null,
            }
          }),
          positions: details.positions({ ...query, portfolioId }), events: events.all({ ...query, portfolioId }),
          focusedEvents: findFocus(key, portfolioId, eventId),
        }
      }, false)
    },
  }
}
