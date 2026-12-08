import { ApiError } from '../worker/trading.js'
import { createMonitorSamplerStore, validOkxLeadIds } from './monitor-watchlists.js'

export const okxLeadKinds = ['current', 'closed']

export function createOkxLeadStore(db) {
  const sampler = createMonitorSamplerStore(db, 'okx')
  const upsert = db.prepare(`INSERT INTO okx_lead_positions (portfolio_id, kind, position_id, event_at, observed_at, payload)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (portfolio_id, kind, position_id) DO UPDATE SET
    event_at = excluded.event_at, payload = excluded.payload
    WHERE payload <> excluded.payload`)
  const removeMissing = db.prepare(`DELETE FROM okx_lead_positions WHERE portfolio_id = ? AND kind = 'current'
    AND position_id NOT IN (SELECT value FROM json_each(?))`)
  const condition = `FROM okx_lead_positions WHERE portfolio_id IN (SELECT value FROM json_each(:ids)) AND kind = :kind
    AND (:symbol = '' OR instr(replace(json_extract(payload, '$.symbol'), '-', ''), :symbol) > 0)`
  const count = db.prepare('SELECT count(*) AS total ' + condition)
  const read = db.prepare(`SELECT portfolio_id AS portfolioId, payload, observed_at AS observedAt ${condition}
    ORDER BY coalesce(event_at, observed_at) DESC, portfolio_id, position_id DESC LIMIT :limit OFFSET :offset`)

  function record(status, kind, positions) {
    const id = status.portfolioId
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const { observedAt, ...position } of positions.values()) {
        const time = kind === 'current' ? position.openedAt : position.closedAt
        upsert.run(id, kind, position.positionId, time, observedAt, JSON.stringify(position))
      }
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
    const query = { ids: JSON.stringify(portfolioIds), kind, symbol: symbol.trim().toUpperCase().replaceAll('-', '') }
    // A single read transaction keeps the row count consistent with the page when another instance samples.
    db.exec('BEGIN')
    try {
      const { total } = count.get(query)
      const rows = read.all({ ...query, limit: pageSize, offset: (pageNumber - 1) * pageSize })
        .map(({ portfolioId, payload, observedAt }) => ({ ...JSON.parse(payload), portfolioId, observedAt }))
      db.exec('COMMIT')
      return { rows, total, pageSize }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return { ...sampler, record, page }
}
