import { ApiError } from '../worker/trading.js'
import { createMonitorSamplerStore, validOkxLeadIds } from './monitor-watchlists.js'

export const okxLeadKinds = ['current', 'closed']
const mailEventWindow = 5 * 60_000

function paperCopyEvent(portfolioId, kind, position, previous, observedAt) {
  const { positionId, openedAt, closedAt, symbol, direction, quantity, openPrice, otherPrice } = position
  if (!symbol || !['long', 'short'].includes(direction)) return
  const base = { portfolioId, source: 'okx', positionKey: positionId, symbol, direction, observedAt }
  const price = value => value > 0 ? value : null
  if (kind === 'closed') {
    // The history endpoint confirms a close after a sub-position disappears from current positions.
    if (!Number.isSafeInteger(closedAt) || closedAt > observedAt) return
    return { ...base, id: 'close:' + positionId, action: 'close', time: closedAt, price: price(otherPrice),
      quantity: quantity > 0 ? quantity : 0, previousQuantity: null }
  }
  if (!(quantity > 0) || !Number.isSafeInteger(openedAt) || openedAt > observedAt) return
  if (!previous) {
    return { ...base, id: 'open:' + positionId, action: 'open', time: openedAt, price: price(openPrice),
      quantity, previousQuantity: 0 }
  }
  if (previous.symbol !== symbol || previous.direction !== direction || previous.openedAt !== openedAt ||
    !(previous.quantity > 0) || previous.quantity === quantity) return
  const change = quantity - previous.quantity
  return { ...base, id: `change:${positionId}:${observedAt}`, action: change > 0 ? 'add' : 'reduce',
    time: observedAt, price: price(otherPrice), quantity: Math.abs(change), previousQuantity: previous.quantity, estimated: true }
}

export function createOkxLeadStore(db, recordPaperCopy) {
  const sampler = createMonitorSamplerStore(db, 'okx')
  const upsert = db.prepare(`INSERT INTO okx_lead_positions (portfolio_id, kind, position_id, event_at, observed_at, payload)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (portfolio_id, kind, position_id) DO UPDATE SET
    event_at = excluded.event_at, payload = excluded.payload
    WHERE payload <> excluded.payload`)
  const removeMissing = db.prepare(`DELETE FROM okx_lead_positions WHERE portfolio_id = ? AND kind = 'current'
    AND position_id NOT IN (SELECT value FROM json_each(?))`)
  const currentPosition = db.prepare(`SELECT payload FROM okx_lead_positions
    WHERE portfolio_id=? AND kind='current' AND position_id=?`)
  const insertMailEvent = db.prepare(`INSERT INTO okx_lead_mail_events (portfolio_id,event_id,event_at,action,payload)
    VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
  const expireMailEvents = db.prepare('DELETE FROM okx_lead_mail_events WHERE event_at<?')
  const condition = `FROM okx_lead_positions WHERE portfolio_id IN (SELECT value FROM json_each(:ids)) AND kind = :kind
    AND (:symbol = '' OR instr(replace(json_extract(payload, '$.symbol'), '-', ''), :symbol) > 0)`
  const count = db.prepare('SELECT count(*) AS total ' + condition)
  const read = db.prepare(`SELECT portfolio_id AS portfolioId, payload, observed_at AS observedAt ${condition}
    ORDER BY coalesce(event_at, observed_at) DESC, portfolio_id, position_id DESC LIMIT :limit OFFSET :offset`)
  const queryFor = (ids, kind, symbol) => ({
    ids: JSON.stringify(ids), kind, symbol: symbol.trim().toUpperCase().replaceAll('-', ''),
  })
  const readPositions = (query, limit, offset = 0) => read.all({ ...query, limit, offset })
    .map(({ portfolioId, payload, observedAt }) => ({ ...JSON.parse(payload), source: 'okx', portfolioId, observedAt }))
  const readOpenings = db.prepare(`SELECT position_id AS id, kind, payload ->> '$.symbol' AS symbol,
    upper(payload ->> '$.direction') AS side, payload ->> '$.openedAt' AS time,
    CASE WHEN kind = 'closed' AND (payload ->> '$.closedAt') <= :end THEN 1 ELSE 0 END AS closed,
    payload ->> '$.quantity' AS size, payload ->> '$.openPrice' AS entryPrice,
    payload ->> '$.pnl' AS pnl, payload ->> '$.asset' AS asset
    FROM okx_lead_positions WHERE portfolio_id = :id AND (payload ->> '$.openedAt') BETWEEN :start AND :end
    AND (payload ->> '$.symbol') <> '' AND (payload ->> '$.direction') IN ('long', 'short')
    ORDER BY closed DESC, kind DESC`)

  function recordMailEvents(id, kind, at, position, before) {
    const { positionId, openedAt, closedAt, symbol, direction, quantity } = position
    if (openedAt >= at - mailEventWindow && openedAt > 0) {
      insertMailEvent.run(id, 'open:' + positionId, openedAt, 'open',
        JSON.stringify({ ...position, action: 'open', orderUpdateTime: openedAt }))
    }
    if (kind === 'closed' && closedAt >= at - mailEventWindow && closedAt > 0) {
      insertMailEvent.run(id, 'close:' + positionId, closedAt, 'close',
        JSON.stringify({ ...position, action: 'close', orderUpdateTime: closedAt }))
    }
    if (kind !== 'current' || !symbol || !direction || !(quantity > 0)) return
    if (!before) return
    if (before.symbol !== symbol || before.direction !== direction || before.openedAt !== openedAt ||
      !(before.quantity > 0) || before.quantity === quantity) return
    const action = quantity > before.quantity ? 'add' : 'reduce'
    insertMailEvent.run(id, `change:${positionId}:${at}`, at, action, JSON.stringify({ symbol, direction,
      before: before.quantity, after: quantity, action, orderUpdateTime: at }))
  }

  function record(status, kind, positions) {
    const id = status.portfolioId
    db.exec('BEGIN IMMEDIATE')
    try {
      const sampleTime = status[kind]?.lastSuccessAt
      const paperEvents = []
      for (const { observedAt, ...position } of positions.values()) {
        const time = kind === 'current' ? position.openedAt : position.closedAt
        const previous = kind === 'current' ? currentPosition.get(id, position.positionId) : undefined
        const before = previous ? JSON.parse(previous.payload) : undefined
        if (Number.isSafeInteger(sampleTime)) recordMailEvents(id, kind, sampleTime, position, before)
        const changed = upsert.run(id, kind, position.positionId, time, observedAt, JSON.stringify(position)).changes
        if (recordPaperCopy && changed && Number.isSafeInteger(sampleTime)) {
          const event = paperCopyEvent(id, kind, position, before, sampleTime)
          if (event) paperEvents.push(event)
        }
      }
      if (paperEvents.length) recordPaperCopy(paperEvents.sort((a, b) => a.time - b.time))
      if (Number.isSafeInteger(sampleTime)) expireMailEvents.run(sampleTime - mailEventWindow)
      if (kind === 'current') removeMissing.run(id, JSON.stringify([...positions.keys()]))
      sampler.save(status)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function page({ portfolioIds, kind, symbol = '', pageNumber = 1, pageSize = 25 }) {
    if (!validOkxLeadIds(portfolioIds) || !okxLeadKinds.includes(kind) || typeof symbol !== 'string' || symbol.length > 64
      || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100
      || !Number.isSafeInteger((pageNumber - 1) * pageSize)) {
      throw new ApiError(400, 'INVALID_OKX_LEAD_QUERY', '欧易带单仓位查询参数无效。')
    }
    const query = queryFor(portfolioIds, kind, symbol)
    // A single read transaction keeps the row count consistent with the page when another instance samples.
    db.exec('BEGIN')
    try {
      const { total } = count.get(query)
      const rows = readPositions(query, pageSize, (pageNumber - 1) * pageSize)
      db.exec('COMMIT')
      return { rows, total, pageSize }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return {
    ...sampler, record, page, positions: (ids, kind, symbol = '') => readPositions(queryFor(ids, kind, symbol), -1),
    openings(id, start, end) {
      const rows = new Map()
      for (const { kind, closed, size, entryPrice, pnl, asset, ...row } of readOpenings.iterate({ id, start, end })) {
        if (rows.has(row.id)) continue
        rows.set(row.id, { ...row, closed: Boolean(closed),
          position: kind === 'current' && size > 0 ? { size, entryPrice, pnl, asset } : null })
      }
      return [...rows.values()]
    },
  }
}
