// Open fills and positions are inserted together, in queue order. A single
// quote can fill several reversals at the same millisecond. Match their order
// within that millisecond and use event IDs, not timestamps, as cycle bounds.
const cycles = `WITH positions AS (
    SELECT id, portfolio_id AS portfolioId, position_key AS positionKey, symbol, direction,
      opened_at AS openedAt, quantity, entry_price AS entryPrice, net, state,
      row_number() OVER (PARTITION BY portfolio_id,position_key,opened_at ORDER BY id) AS ordinal
    FROM paper_copy_positions WHERE owner_id=:owner AND (:portfolioId='' OR portfolio_id=:portfolioId)
  ), openings AS (
    SELECT id, portfolio_id AS portfolioId, position_key AS positionKey, executed_at AS openedAt,
      price AS firstPrice, quantity AS firstQuantity,
      row_number() OVER (PARTITION BY portfolio_id,position_key,executed_at ORDER BY id) AS ordinal,
      lead(id) OVER (PARTITION BY portfolio_id,position_key ORDER BY id) AS nextId
    FROM paper_copy_events WHERE owner_id=:owner AND (:portfolioId='' OR portfolio_id=:portfolioId)
      AND executed_at IS NOT NULL AND action='open'
  ), cycles AS (
    SELECT p.*, o.firstPrice, o.firstQuantity, o.id AS firstId, o.nextId
    FROM positions p LEFT JOIN openings o USING (portfolioId,positionKey,openedAt,ordinal)
  )`
const fields = `c.id, c.portfolioId, c.symbol, c.direction, c.openedAt, c.quantity, c.entryPrice,
  c.net, c.state, c.firstPrice, c.firstQuantity`

export function createPaperCopyDetails(db) {
  const positions = db.prepare(`${cycles}, visible AS (
      SELECT * FROM cycles WHERE openedAt<=:end AND (openedAt>=:start OR state='open')
      ORDER BY (state='open') DESC,openedAt DESC,id DESC LIMIT CASE WHEN :portfolioId='' THEN 200 ELSE -1 END
    )
    SELECT ${fields}, count(e.id) AS fillCount, count(*) FILTER (WHERE e.action='add') AS addCount,
      count(*) FILTER (WHERE e.action='reduce') AS reduceCount,
      max(e.executed_at) FILTER (WHERE e.action='close') AS closedAt,
      max(e.price) FILTER (WHERE e.action='close') AS closePrice
    FROM visible c LEFT JOIN paper_copy_events e ON e.owner_id=:owner AND e.portfolio_id=c.portfolioId
      AND e.position_key=c.positionKey AND e.executed_at IS NOT NULL
      AND e.id>=c.firstId AND e.id<coalesce(c.nextId,9223372036854775807)
    GROUP BY c.id
    ORDER BY (c.state='open') DESC,c.openedAt DESC,c.id DESC`)
  const position = db.prepare(`${cycles} SELECT ${fields}, c.positionKey, c.firstId, c.nextId
    FROM cycles c WHERE c.id=:id AND c.portfolioId=:portfolioId`)
  const fills = db.prepare(`SELECT id, action, time, executed_at AS executedAt,
      source_price AS sourcePrice, source_quantity AS sourceQuantity, price, quantity, net
    FROM paper_copy_events WHERE owner_id=? AND portfolio_id=? AND position_key=? AND executed_at IS NOT NULL
      AND id>=? AND id<coalesce(?,9223372036854775807) ORDER BY id`)

  return {
    positions: query => positions.all(query),
    detail(query) {
      const match = position.get(query)
      if (!match) return null
      const { positionKey, firstId, nextId, ...row } = match
      const trades = fills.all(query.owner, row.portfolioId, positionKey, firstId, nextId)
      return { position: row, ...summarize(row, trades), fills: trades }
    },
  }
}

function summarize(position, fills) {
  let remaining = 0
  let entry = 0
  let peakCost = 0
  let gross = 0
  let fees = 0
  let exited = 0
  let exitValue = 0
  let cumulativeNet = 0
  const sign = position.direction === 'long' ? 1 : -1
  for (const fill of fills) {
    const { action, price, quantity, net } = fill
    const increasing = action === 'open' || action === 'add'
    const realized = increasing ? 0 : quantity * (price - entry) * sign
    if (increasing) {
      remaining += quantity
      entry = action === 'open' ? price : entry + (price - entry) * (quantity / remaining)
      peakCost = Math.max(peakCost, remaining * entry)
    } else {
      remaining = action === 'close' ? 0 : remaining - quantity
      exited += quantity
      exitValue += quantity * price
    }
    // Stored net already includes the fee charged on this leg. Recover it
    // from the original prices, independent of today's simulation settings.
    fill.fee = realized - net
    fill.remaining = remaining
    fill.entryPrice = entry
    cumulativeNet += net
    fill.cumulativeNet = cumulativeNet
    fees += fill.fee
    gross += realized
  }
  return { peakCost, gross, fees, exitPrice: exited ? exitValue / exited : null }
}
