import { createHash } from 'node:crypto'
import { ApiError } from '../worker/trading.js'
import { exactAmount } from './observed-trades.js'

// The shortest decimal representation of any finite Number fits this scale.
const scale = 324
const validPortfolio = id => typeof id === 'string' && /^\d{1,30}$/.test(id)
const observedKey = /^[0-9a-f]{64}$/
const monitorStatuses = new Set(['open', 'closed', 'unmatched'])

function units(value) {
  if (value === 0) return 0n
  const [digits, exponent] = exactAmount(value).split('e')
  return BigInt(digits) * 10n ** BigInt(scale + Number(exponent))
}

function amount(value) {
  return Number(value.toString() + 'e-' + scale)
}

function sum(total, value) {
  return total == null || value == null ? null : total + value
}

function isOpening(trade) {
  return trade.positionSide === 'LONG' ? trade.side === 'BUY' : trade.side === 'SELL'
}

function newCycle() {
  return { opened: null, positionId: undefined, asset: '', remaining: 0n, volume: 0n, closedVolume: 0n,
    entryValue: 0, exitValue: 0, disclosedPnl: null, disclosedCloses: 0, missingPnl: false }
}

function addOpening(cycle, trade, quantity, notional) {
  cycle.opened ??= trade.orderUpdateTime
  cycle.asset ||= trade.quoteAsset?.trim() || ''
  cycle.remaining += quantity
  cycle.volume += quantity
  cycle.entryValue = sum(cycle.entryValue, notional)
}

function addClosing(cycle, trade, observedId, quantity, notional) {
  cycle.asset = trade.quoteAsset?.trim() || cycle.asset || trade.symbol.match(/(USDT|USDC)$/)?.[1] || ''
  cycle.closedVolume += quantity
  cycle.exitValue = sum(cycle.exitValue, notional)
  cycle.lastClose = trade
  cycle.lastCloseId = observedId
  if (trade.totalPnl == null) {
    cycle.missingPnl = true
  } else {
    cycle.disclosedPnl = (cycle.disclosedPnl ?? 0n) + units(trade.totalPnl)
    cycle.disclosedCloses++
  }
}

function scanPositions(trades, assignments, onClosed, observe) {
  const open = new Map()
  const manual = new Map()
  let unmatchedCloses = 0
  for (const { payload, observedId, observedAt } of trades) {
    const trade = JSON.parse(payload)
    const { symbol, positionSide, positionId, executedQty, avgPrice, quoteQuantity, totalPnl } = trade
    const key = symbol + ':' + positionSide
    const opening = isOpening(trade)
    const quantity = units(executedQty)
    const notional = avgPrice > 0 ? avgPrice * executedQty : quoteQuantity
    const manualId = assignments.get(observedId)
    if (manualId && onClosed) {
      const group = manual.get(manualId) ?? newCycle()
      addClosing(group, trade, observedId, quantity, notional)
      manual.set(manualId, group)
    }

    let cycle = open.get(key)
    if (cycle?.positionId && positionId && cycle.positionId !== positionId) {
      unmatchedCloses += cycle.disclosedCloses
      cycle.incomplete = true
      open.delete(key)
      cycle = undefined
    }
    if (opening) {
      cycle ??= newCycle()
      cycle.firstTradeId ??= observedId
      cycle.positionId ??= positionId
      addOpening(cycle, trade, quantity, notional)
      open.set(key, cycle)
      observe?.(trade, observedId, cycle, observedAt)
      continue
    }
    if (!cycle) {
      if (!manualId) {
        if (totalPnl != null) unmatchedCloses++
        observe?.(trade, observedId, null, observedAt)
      }
      continue
    }
    cycle.positionId ??= positionId
    cycle.remaining -= quantity
    // Assigned closes still reduce the observed balance. Their volume and P&L belong to the manual row.
    if (!manualId) {
      addClosing(cycle, trade, observedId, quantity, notional)
      observe?.(trade, observedId, cycle, observedAt)
    }
    if (cycle.remaining > 0n) continue
    open.delete(key)
    // An excess close indicates a missing entry in the local trade history.
    if (cycle.remaining < 0n) {
      unmatchedCloses += cycle.disclosedCloses
    } else if (cycle.lastClose) {
      onClosed?.(cycle, cycle.lastCloseId, false)
    }
  }
  for (const [id, cycle] of manual) {
    onClosed?.(cycle, id, true)
  }
  return { open, unmatchedCloses }
}

function summarizeGroup(group, lastTrade, revision) {
  const { groupId, status, records, cycle } = group
  const first = records[0]
  const lastOpening = records.findLast(isOpening)
  const closes = newCycle()
  for (const trade of records) {
    if (!isOpening(trade)) addClosing(closes, trade, trade.observedId, units(trade.executedQty), 0)
  }
  const asset = closes.asset || cycle?.asset || first.symbol.match(/(USDT|USDC)$/)?.[1] || ''
  const openedVolume = cycle ? amount(cycle.volume) : null
  return { groupId, revision, symbol: first.symbol, positionSide: first.positionSide, status, asset,
    baseAsset: first.baseAsset || (asset && first.symbol.endsWith(asset) ? first.symbol.slice(0, -asset.length) : ''),
    openedAt: cycle?.opened ?? null, lastOpenedAt: lastOpening?.orderUpdateTime ?? null,
    updatedAt: lastTrade.orderUpdateTime, observedAt: lastTrade.observedAt, tradeCount: records.length,
    avgOpenPrice: cycle?.entryValue != null && openedVolume ? cycle.entryValue / openedVolume : null,
    openedVolume, closedVolume: amount(closes.closedVolume), remaining: status === 'unmatched' ? null : amount(cycle.remaining),
    closingPnl: closes.disclosedPnl == null ? null : amount(closes.disclosedPnl), missingPnl: closes.missingPnl }
}

function groupCursor(value, scope, latest) {
  if (value == null) return { revision: latest }
  let decoded
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)) {
    try { decoded = JSON.parse(Buffer.from(value, 'base64url').toString()) } catch { /* handled below */ }
  }
  if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== scope ||
    !Number.isSafeInteger(decoded[1]) || decoded[1] < 0 || decoded[1] > latest ||
    !Number.isSafeInteger(decoded[2]) || typeof decoded[3] !== 'string' || !observedKey.test(decoded[3])) {
    throw new ApiError(400, 'INVALID_POSITION_CURSOR', '仓位列表已失效，请重新查询。')
  }
  return { revision: decoded[1], time: decoded[2], groupId: decoded[3] }
}

export function createObservedPositions(db) {
  const trades = db.prepare(`
    SELECT trade_key AS observedId, payload, observed_at AS observedAt FROM observed_trades
    WHERE portfolio_id=? AND superseded_at_revision IS NULL
    ORDER BY updated_at, coalesce(payload ->> '$.orderTime', updated_at), revision
  `)
  const archive = db.prepare(`SELECT trade_key AS observedId, payload, observed_at AS observedAt FROM observed_trades
    WHERE portfolio_id=? AND revision<=? AND (superseded_at_revision IS NULL OR superseded_at_revision>?)
    ORDER BY updated_at, coalesce(payload ->> '$.orderTime', updated_at), revision`)
  const latest = db.prepare('SELECT coalesce(max(revision), 0) AS revision FROM observed_trades')
  const assigned = db.prepare(`SELECT trade_key AS tradeId, position_id AS positionId
    FROM observed_position_trades WHERE portfolio_id=?`)
  const selected = db.prepare(`SELECT o.payload, a.position_id AS positionId
    FROM observed_trades o LEFT JOIN observed_position_trades a
      ON a.portfolio_id=o.portfolio_id AND a.trade_key=o.trade_key
    WHERE o.portfolio_id=? AND o.superseded_at_revision IS NULL
      AND o.trade_key IN (SELECT value FROM json_each(?))`)
  const assign = db.prepare(`INSERT INTO observed_position_trades (portfolio_id, trade_key, position_id)
    VALUES (?,?,?) ON CONFLICT (portfolio_id, trade_key) DO NOTHING`)
  const unassign = db.prepare(`DELETE FROM observed_position_trades
    WHERE portfolio_id=? AND position_id=?`)

  function scan(portfolioId, onClosed, observe, revision) {
    const assignments = new Map(assigned.all(portfolioId).map(row => [row.tradeId, row.positionId]))
    const records = revision == null ? trades.iterate(portfolioId) : archive.iterate(portfolioId, revision, revision)
    return scanPositions(records, assignments, onClosed, observe)
  }

  function monitorGroups(portfolioId, revision) {
    const groups = new Map()
    const orphanIds = new Map()
    scan(portfolioId, undefined, (trade, observedId, cycle, observedAt) => {
      const key = trade.symbol + ':' + trade.positionSide
      const sourceId = cycle?.positionId ?? trade.positionId ?? ''
      const opening = isOpening(trade)
      if (opening) orphanIds.delete(key)
      const knownOrphans = orphanIds.get(key)
      const groupId = cycle?.firstTradeId ?? knownOrphans?.get(sourceId) ?? observedId
      if (!cycle || cycle.remaining < 0n) {
        const ids = knownOrphans ?? new Map()
        ids.set(sourceId, groupId)
        orphanIds.set(key, ids)
      }
      const group = groups.get(groupId) ?? { groupId, records: [], cycle, hasClose: false }
      group.records.push({ ...trade, observedId, observedAt })
      group.hasClose ||= !opening
      groups.set(groupId, group)
    }, revision)
    return [...groups.values()].flatMap(group => {
      const { cycle } = group
      let status = 'open'
      if (!cycle || cycle.incomplete || cycle.remaining < 0n) status = 'unmatched'
      else if (cycle.remaining === 0n) status = 'closed'
      if (status !== 'open' && !group.hasClose) return []
      return [{ ...group, status }]
    })
  }

  return {
    page(selection, pageNumber, pageSize) {
      const combined = Array.isArray(selection)
      const ids = combined ? selection : [selection]
      if (!ids.length || !ids.every(validPortfolio)
        || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || !Number.isSafeInteger(pageSize)
        || pageSize < 1 || pageSize > 50 || !Number.isSafeInteger((pageNumber - 1) * pageSize)) {
        throw new ApiError(400, 'INVALID_POSITION_QUERY', '组合或分页参数无效。')
      }
      const positions = []
      db.exec('BEGIN')
      try {
        for (const portfolioId of new Set(ids)) {
          scan(portfolioId, (cycle, positionId, manual) => {
            const trade = cycle.lastClose
            const closedVolume = amount(cycle.closedVolume)
            const disclosedPnl = cycle.disclosedPnl == null ? null : amount(cycle.disclosedPnl)
            positions.push({
              positionId,
              ...(combined ? { portfolioId } : {}),
              symbol: trade.symbol,
              side: trade.positionSide === 'LONG' ? 'Long' : 'Short',
              asset: cycle.asset,
              opened: cycle.opened,
              closed: trade.orderUpdateTime,
              avgCost: manual || cycle.entryValue == null ? null : cycle.entryValue / amount(cycle.volume),
              avgClosePrice: cycle.exitValue == null ? null : cycle.exitValue / closedVolume,
              closedVolume,
              closingPnl: cycle.missingPnl ? null : disclosedPnl,
              ...(cycle.missingPnl && disclosedPnl != null ? { disclosedPnl } : {}),
              ...(manual ? { manual: true } : {}),
              roi: null,
            })
          })
        }
      } finally {
        db.exec('COMMIT')
      }
      positions.reverse().sort((a, b) => b.closed - a.closed)
      const offset = (pageNumber - 1) * pageSize
      return { rows: positions.slice(offset, offset + pageSize), total: positions.length, pageSize }
    },

    monitorPage({ portfolioId, startTime, endTime, symbol = '', status = '', cursor, pageSize }) {
      if (!validPortfolio(portfolioId) || !Number.isSafeInteger(startTime) || startTime < 0 ||
        !Number.isSafeInteger(endTime) || endTime < startTime || typeof symbol !== 'string' ||
        (status !== '' && !monitorStatuses.has(status)) ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) {
        throw new ApiError(400, 'INVALID_POSITION_QUERY', '仓位查询参数无效。')
      }
      const filter = symbol.trim().toUpperCase()
      const scopeParts = [portfolioId, startTime, endTime, filter]
      if (status) scopeParts.push(status)
      const scope = createHash('sha256').update(JSON.stringify(scopeParts)).digest('hex')
      const boundary = groupCursor(cursor, scope, latest.get().revision)
      const matches = monitorGroups(portfolioId, boundary.revision).flatMap(group => {
        if ((status && group.status !== status) || !group.records[0].symbol.toUpperCase().includes(filter)) return []
        const trade = group.records.findLast(row => row.orderUpdateTime >= startTime && row.orderUpdateTime <= endTime)
        return trade ? [{ group, trade, time: trade.orderUpdateTime }] : []
      })
      matches.sort((a, b) => b.time - a.time || a.group.groupId.localeCompare(b.group.groupId))
      const remaining = boundary.groupId == null ? matches : matches.filter(({ group, time }) =>
        time < boundary.time || (time === boundary.time && group.groupId > boundary.groupId))
      const page = remaining.slice(0, pageSize)
      const list = page.map(({ group, trade }) => summarizeGroup(group, trade, boundary.revision))
      if (remaining.length <= pageSize) return { list, total: matches.length }
      const { group, time } = page.at(-1)
      const next = Buffer.from(JSON.stringify([scope, boundary.revision, time, group.groupId])).toString('base64url')
      return { list, total: matches.length, cursor: next }
    },

    monitorDetails(portfolioId, groupId, revision, pageNumber, pageSize) {
      const offset = (pageNumber - 1) * pageSize
      if (!validPortfolio(portfolioId) || typeof groupId !== 'string' || !observedKey.test(groupId) ||
        !Number.isSafeInteger(revision) || revision < 0 || revision > latest.get().revision ||
        !Number.isSafeInteger(pageNumber) || pageNumber < 1 || !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
        throw new ApiError(400, 'INVALID_POSITION_QUERY', '成交明细查询参数无效。')
      }
      const group = monitorGroups(portfolioId, revision).find(candidate => candidate.groupId === groupId)
      const rows = group?.records ?? []
      return { rows: rows.slice(offset, offset + pageSize), total: rows.length, pageSize }
    },

    createManual(portfolioId, tradeIds) {
      if (!validPortfolio(portfolioId) || !Array.isArray(tradeIds) || !tradeIds.length ||
        tradeIds.some(id => typeof id !== 'string' || !observedKey.test(id))) {
        throw new ApiError(400, 'INVALID_POSITION_TRADES', '请选择有效的本地成交。')
      }
      const ids = [...new Set(tradeIds)].sort()
      const positionId = 'manual-' + createHash('sha256').update(JSON.stringify([portfolioId, ids])).digest('hex')
      db.exec('BEGIN IMMEDIATE')
      try {
        const rows = selected.all(portfolioId, JSON.stringify(ids))
        if (rows.length !== ids.length) throw new ApiError(400, 'INVALID_POSITION_TRADES', '所选成交不在该组合中，请重新查询。')
        if (rows.some(row => row.positionId && row.positionId !== positionId)) {
          throw new ApiError(409, 'POSITION_TRADES_ASSIGNED', '有成交已手动归集，请刷新后重新选择。')
        }
        if (!rows.every(row => row.positionId === positionId)) {
          const records = rows.map(row => JSON.parse(row.payload))
          const first = records[0]
          if (records.some(trade => trade.symbol !== first.symbol || trade.positionSide !== first.positionSide || isOpening(trade))) {
            throw new ApiError(400, 'INVALID_POSITION_TRADES', '请选择同一组合、同一交易对及持仓方向的平仓成交。')
          }
          const unmatched = new Set(monitorGroups(portfolioId).filter(group => group.status === 'unmatched')
            .flatMap(group => group.records.map(row => row.observedId)))
          if (ids.some(id => !unmatched.has(id))) {
            throw new ApiError(409, 'POSITION_ALREADY_MATCHED', '所选成交的仓位已匹配，请刷新后查看。')
          }
          for (const id of ids) assign.run(portfolioId, id, positionId)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return { positionId }
    },

    removeManual(portfolioId, positionId) {
      if (!validPortfolio(portfolioId) || typeof positionId !== 'string' ||
        !positionId.startsWith('manual-') || !observedKey.test(positionId.slice(7))) {
        throw new ApiError(400, 'INVALID_MANUAL_POSITION', '请选择有效的手动归集仓位。')
      }
      unassign.run(portfolioId, positionId)
      return { positionId }
    },

    summary(portfolioIds) {
      const totals = new Map()
      const closedPositions = []
      let excludedCloses = 0
      function add(cycle, kind) {
        if (cycle.disclosedPnl == null) return
        if (!cycle.asset) {
          excludedCloses += cycle.disclosedCloses
          return
        }
        const entry = totals.get(cycle.asset) ?? { closed: null, partial: null }
        entry[kind] = (entry[kind] ?? 0n) + cycle.disclosedPnl
        totals.set(cycle.asset, entry)
      }
      db.exec('BEGIN')
      try {
        for (const id of new Set(portfolioIds)) {
          const positions = { portfolioId: id, wins: 0, withPnl: 0, total: 0 }
          const { open, unmatchedCloses } = scan(id, cycle => {
            add(cycle, 'closed')
            positions.total++
            if (cycle.missingPnl || cycle.disclosedPnl == null) return
            positions.withPnl++
            if (cycle.disclosedPnl > 0n) positions.wins++
          })
          closedPositions.push(positions)
          excludedCloses += unmatchedCloses
          for (const cycle of open.values()) add(cycle, 'partial')
        }
      } finally {
        db.exec('COMMIT')
      }
      const assets = [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([asset, { closed, partial }]) => ({
        asset,
        total: amount((closed ?? 0n) + (partial ?? 0n)),
        closed: closed == null ? null : amount(closed),
        partial: partial == null ? null : amount(partial),
      }))
      return { assets, excludedCloses, closedPositions }
    },
  }
}
