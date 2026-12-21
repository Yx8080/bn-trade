import { defaultLeadMailMode, defaultLeadPortfolios, hyperliquidAddress, isBinancePortfolioId, isLeadMailMode,
  leadSource, okxLeadCode } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'

const guest = 'guest'
const defaults = defaultLeadPortfolios.map(({ id }) => id)
const maxPortfolios = 2_000
export const maxHyperliquidWallets = 10

export function validMonitorIds(ids, limit = maxPortfolios) {
  return Array.isArray(ids) && ids.length <= limit && ids.every(isBinancePortfolioId)
}

export function validOkxLeadIds(ids, limit = maxPortfolios) {
  return Array.isArray(ids) && ids.length <= limit && ids.every(okxLeadCode)
}

export function validLeadIds(ids, limit = maxPortfolios) {
  return Array.isArray(ids) && ids.length <= limit && ids.every(leadSource)
}

export function validPortfolioNames(names, ids) {
  if (!names || typeof names !== 'object' || Array.isArray(names)) return false
  const entries = Object.entries(names)
  const allowed = ids && new Set(ids)
  return entries.length <= maxPortfolios && entries.every(([id, name]) =>
    leadSource(id) && (!allowed || allowed.has(id)) && typeof name === 'string' && name.trim().length <= 80)
}

export function validPortfolioMailModes(modes, ids) {
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) return false
  const entries = Object.entries(modes)
  const allowed = new Set(ids)
  return entries.length <= maxPortfolios && entries.every(([id, mode]) => allowed.has(id) && isLeadMailMode(mode))
}

export function createMonitorWatchlists(db, applyMailModes, updatePaperCopy, copyLeaders = () => []) {
  const all = db.prepare('SELECT owner_id AS owner, portfolio_ids AS ids FROM monitor_watchlists')
  const read = db.prepare('SELECT portfolio_ids AS ids, portfolio_names AS names FROM monitor_watchlists WHERE owner_id = ?')
  const readName = db.prepare(`SELECT names.value AS name FROM monitor_watchlists w, json_each(w.portfolio_names) names
    WHERE names.key = ? AND trim(names.value) <> '' ORDER BY (w.owner_id = ?) DESC, w.owner_id LIMIT 1`)
  const save = db.prepare(`INSERT INTO monitor_watchlists (owner_id, portfolio_ids, portfolio_names) VALUES (?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET portfolio_ids = excluded.portfolio_ids, portfolio_names = excluded.portfolio_names`)
  const updateNames = db.prepare('UPDATE monitor_watchlists SET portfolio_names = ? WHERE owner_id = ?')
  const mailMode = db.prepare('SELECT mode FROM monitor_portfolio_mail_modes WHERE portfolio_id=?')
  const saveMailMode = db.prepare(`INSERT INTO monitor_portfolio_mail_modes (portfolio_id,mode,changed_at) VALUES (?,?,?)
    ON CONFLICT (portfolio_id) DO UPDATE SET mode=excluded.mode,changed_at=excluded.changed_at WHERE mode <> excluded.mode`)
  const mailModes = ids => Object.fromEntries((ids ?? []).map(id => [id, mailMode.get(id)?.mode ?? defaultLeadMailMode(leadSource(id))]))

  function ids() {
    const lists = all.all()
    const portfolios = new Set(lists.some(list => list.owner === guest) ? [] : defaults)
    for (const list of lists) for (const id of JSON.parse(list.ids)) portfolios.add(id)
    return [...portfolios]
  }

  function getRecord(owner) {
    const row = read.get(owner ?? guest)
    const portfolioIds = JSON.parse(row?.ids ?? 'null')
    return { portfolioIds, portfolioNames: JSON.parse(row?.names ?? '{}'), portfolioMailModes: mailModes(portfolioIds) }
  }

  function transaction(change) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = change()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function write(owner, portfolioIds, exchange = 'binance', names = {}, modes = {}) {
    const key = owner ?? guest
    return transaction(() => {
      const existing = getRecord(owner)
      const current = existing.portfolioIds ?? defaults
      const combined = exchange === 'all' ? portfolioIds : exchange === 'okx'
        ? [...current.filter(id => !okxLeadCode(id)), ...portfolioIds]
        : [...portfolioIds, ...current.filter(id => !isBinancePortfolioId(id))]
      const updated = [...new Set(combined)]
      const portfolioNames = Object.fromEntries(updated.flatMap(id => {
        if (Object.hasOwn(names, id)) return [[id, names[id].trim()]]
        return Object.hasOwn(existing.portfolioNames, id) ? [[id, existing.portfolioNames[id]]] : []
      }))
      save.run(key, JSON.stringify(updated), JSON.stringify(portfolioNames))
      const monitored = ids()
      if (monitored.length > maxPortfolios) throw new ApiError(409, 'MONITOR_LIMIT', '服务端监控组合已达到上限，请先移除不再关注的组合。')
      if (new Set([...monitored.filter(hyperliquidAddress), ...copyLeaders()]).size > maxHyperliquidWallets) {
        throw new ApiError(409, 'HYPERLIQUID_WALLET_LIMIT', `最多同时订阅 ${maxHyperliquidWallets} 个 Hyperliquid 钱包，含正在跟单的带单员。`)
      }
      const changedAt = Date.now()
      updatePaperCopy?.(key, updated, portfolioNames, changedAt)
      for (const [id, mode] of Object.entries(modes)) saveMailMode.run(id, mode, changedAt)
      if (Object.keys(modes).some(hyperliquidAddress)) applyMailModes?.(changedAt)
      return { portfolioIds: updated, portfolioNames, portfolioMailModes: mailModes(updated) }
    })
  }

  function importNames(owner, names) {
    return transaction(() => {
      const record = getRecord(owner)
      const missing = (record.portfolioIds ?? []).filter(id => !Object.hasOwn(record.portfolioNames, id)
        && Object.hasOwn(names, id) && names[id].trim())
      if (missing.length) {
        for (const id of missing) record.portfolioNames[id] = names[id].trim()
        updateNames.run(JSON.stringify(record.portfolioNames), owner ?? guest)
        updatePaperCopy?.(owner ?? guest, record.portfolioIds, record.portfolioNames, Date.now())
      }
      return record
    })
  }

  return {
    ids, getRecord, importNames,
    name: id => readName.get(id, guest)?.name,
    get: owner => getRecord(owner).portfolioIds,
    save: (owner, portfolioIds, exchange) => write(owner, portfolioIds, exchange).portfolioIds,
    replace: (owner, portfolioIds, names, modes) => write(owner, portfolioIds, 'all', names, modes),
  }
}

export function createMonitorSamplerStore(db, exchange = 'binance') {
  const table = exchange === 'okx' ? 'okx_lead_monitor' : 'portfolio_monitor'
  const lease = db.prepare(`INSERT INTO ${table}_lease (id, owner, expires_at) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE owner = excluded.owner OR expires_at <= ? RETURNING next_at AS nextAt`)
  const schedule = db.prepare(`UPDATE ${table}_lease SET next_at = ? WHERE id = 1 AND owner = ?`)
  const release = db.prepare(`UPDATE ${table}_lease SET expires_at = 0 WHERE id = 1 AND owner = ?`)
  const status = db.prepare(`SELECT payload FROM ${table}_status WHERE portfolio_id = ?`)
  const save = db.prepare(`INSERT INTO ${table}_status (portfolio_id, payload) VALUES (?, ?)
    ON CONFLICT(portfolio_id) DO UPDATE SET payload = excluded.payload`)
  const remove = db.prepare(`DELETE FROM ${table}_status WHERE portfolio_id = ?`)
  return {
    claim: (owner, now, expires) => lease.get(owner, expires, now),
    schedule: (owner, nextAt) => schedule.run(nextAt, owner),
    release: owner => release.run(owner),
    status: id => JSON.parse(status.get(id)?.payload ?? 'null'),
    save: value => save.run(value.portfolioId, JSON.stringify(value)),
    remove: id => remove.run(id),
  }
}
