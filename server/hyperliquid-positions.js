import { hyperliquidAddress } from '../shared/lead-portfolios.js'

const near = (a, b) => Math.abs(a - b) <= 1e-9
const sameSize = (a, b) => near(a, b) || Math.abs(a - b) <= Math.abs(b) * Number.EPSILON * 2

function positionSizeAfter(start, signed) {
  const after = start + signed
  return near(after, 0) ? 0 : after
}

function newerEvent(previous, next) {
  if (!previous || next?.time > previous.time) return next
  if (next?.time !== previous.time) return previous
  return { time: previous.time, sizes: [...new Set([...previous.sizes, ...next.sizes])] }
}

function mergeTradeTimes(previous, next) {
  return { last: newerEvent(previous?.last, next.last), boundary: newerEvent(previous?.boundary, next.boundary) }
}

export function collectHyperliquidTradeTimes(fills, previous = {}) {
  const times = new Map(Object.entries(previous))
  for (const { symbol, start, side, quantity, time } of fills) {
    const after = positionSizeAfter(start, side === 'B' ? quantity : -quantity)
    const boundary = !start || !after || Math.sign(start) !== Math.sign(after)
    times.set(symbol, mergeTradeTimes(times.get(symbol), {
      last: { time, sizes: [after] },
      boundary: boundary ? { time, sizes: [Math.sign(after)] } : undefined,
    }))
  }
  return Object.fromEntries(times)
}

export function mergeHyperliquidTradeTimes(current, history) {
  const times = new Map(Object.entries(current))
  for (const [symbol, recorded] of Object.entries(history)) {
    times.set(symbol, mergeTradeTimes(times.get(symbol), recorded))
  }
  return Object.fromEntries(times)
}

export function hyperliquidOpenedAt(position, times) {
  const { last, boundary } = times ?? {}
  if (!last || !boundary) return null
  const signed = position.side === 'LONG' ? position.size : -position.size
  const matches = last.sizes.some(size => sameSize(size, signed))
  // Fills in one block can share a timestamp. The position snapshot supplies the final signed size.
  return matches && boundary.sizes.includes(Math.sign(signed)) ? boundary.time : null
}

function cycle(start, at) {
  return { start, opened: start ? null : at, openingQuantity: 0, openingValue: 0,
    closedVolume: 0, closingValue: 0, pnl: 0, disclosedCloses: 0, missingPnl: false }
}

function completion(portfolioId, fill, side, position) {
  const { opened, openingQuantity, openingValue, closedVolume, closingValue, pnl, disclosedCloses, missingPnl } = position
  const complete = opened !== null && !missingPnl && disclosedCloses > 0
  return {
    source: 'hyperliquid', portfolioId, positionId: fill.id, symbol: fill.symbol, asset: fill.symbol.includes(':') ? '' : 'USDC',
    side: side > 0 ? 'Long' : 'Short', opened, closed: fill.time,
    ...(fill.observedAt != null && { observedAt: fill.observedAt }),
    avgCost: opened === null || !openingQuantity ? null : openingValue / openingQuantity,
    avgClosePrice: closingValue / closedVolume, closedVolume, closingPnl: complete ? pnl : null,
    ...(!complete && disclosedCloses && { disclosedPnl: pnl }), roi: null,
  }
}

function* orderedPositionFills(fills) {
  const tradeId = fill => String(fill.tradeId ?? fill.id)
  const sorted = fills.sort((a, b) =>
    a.time - b.time || a.symbol.localeCompare(b.symbol) ||
    tradeId(a).length - tradeId(b).length || tradeId(a).localeCompare(tradeId(b)))
  const afterFill = fill => positionSizeAfter(fill.start, fill.side === 'B' ? fill.quantity : -fill.quantity)
  const previousSizes = new Map()
  for (let start = 0; start < sorted.length;) {
    const { symbol, time } = sorted[start]
    let end = start + 1
    while (sorted[end]?.time === time && sorted[end].symbol === symbol) end++
    const pending = sorted.slice(start, end)
    let size = previousSizes.get(symbol)
    while (pending.length) {
      // Trade IDs can be out of order within a millisecond. Follow each fill's signed position balance.
      let index = pending.findIndex(fill => size !== undefined && sameSize(fill.start, size))
      if (index < 0 && pending.length > 1) {
        const ends = pending.map(afterFill)
        index = pending.findIndex((fill, i) => !ends.some((after, j) => i !== j && sameSize(after, fill.start)))
      }
      const [fill] = pending.splice(Math.max(0, index), 1)
      size = afterFill(fill)
      yield fill
    }
    previousSizes.set(symbol, size)
    start = end
  }
}

export function hyperliquidPaperCopyEvents(address, fills, observedAt) {
  const events = []
  const portfolioId = 'hyperliquid:' + address
  for (const { id, symbol, time, start, side, quantity, price } of orderedPositionFills(fills)) {
    if (time > observedAt || !Number.isFinite(start) || !(quantity > 0) || (side !== 'B' && side !== 'A')) continue
    const signed = side === 'B' ? quantity : -quantity
    const after = positionSizeAfter(start, signed)
    const base = { portfolioId, source: 'hyperliquid', symbol, positionKey: symbol, time, observedAt, price }
    const closed = start * signed < 0 ? Math.min(Math.abs(start), quantity) : 0
    if (closed > 0) {
      events.push({ ...base, id: id + ':out', direction: start > 0 ? 'long' : 'short',
        action: !after || Math.sign(after) !== Math.sign(start) ? 'close' : 'reduce',
        quantity: closed, previousQuantity: Math.abs(start) })
    }
    const added = quantity - closed
    if (after && added > 0) {
      events.push({ ...base, id: id + ':in', direction: after > 0 ? 'long' : 'short',
        action: closed || !start ? 'open' : 'add', quantity: added, previousQuantity: closed ? 0 : Math.abs(start) })
    }
  }
  return events
}

function replayPositionFills(fills, onIncrease, onReduction) {
  const open = new Map()
  const closed = []
  let unmatchedCloses = 0
  for (const fill of orderedPositionFills(fills)) {
    const { symbol, start, side, quantity, price, time, pnl } = fill
    const signed = side === 'B' ? quantity : -quantity
    const after = positionSizeAfter(start, signed)
    let position = open.get(symbol)
    if (!position || !sameSize(position.start, start)) {
      unmatchedCloses += position?.disclosedCloses ?? 0
      position = cycle(start, time)
    }
    const closeSize = start * signed < 0 ? Math.min(Math.abs(start), quantity) : 0
    if (closeSize) {
      onReduction?.(position, fill)
      position.closedVolume += closeSize
      position.closingValue += closeSize * price
      position.pnl += pnl ?? 0
      if (pnl == null) position.missingPnl = true
      else position.disclosedCloses++
      if (!after || start * after < 0) {
        closed.push({ fill, start, position })
        position = cycle(0, time)
      }
    }
    if (after) {
      const added = quantity - closeSize
      if (added > 0) onIncrease?.(position, fill, added, after)
      position.openingQuantity += added
      position.openingValue += added * price
      position.start = after
      position.updatedAt = time
      open.set(symbol, position)
    } else {
      open.delete(symbol)
    }
  }
  return { closed, open, unmatchedCloses }
}

function positionCycles(store, portfolioId, at) {
  return replayPositionFills(store.fills(hyperliquidAddress(portfolioId), at))
}

export function hyperliquidOpenings(fills, positions = [], sampledAt) {
  const events = new Map()
  const symbols = new Set()
  for (const { symbol, start, side, quantity } of fills) {
    if (!start || start * positionSizeAfter(start, side === 'B' ? quantity : -quantity) < 0) symbols.add(symbol)
  }
  if (!symbols.size) return []
  const relevant = fills.filter(fill => symbols.has(fill.symbol))
  const { open, closed } = replayPositionFills(relevant, (cycle, fill, quantity, signedSize) => {
    const { id, symbol, time, price, orderId } = fill
    if (!cycle.start) {
      events.set(cycle, { id, symbol, time, orderId, side: signedSize > 0 ? 'LONG' : 'SHORT', quantity, notional: price * quantity,
        reversal: fill.start !== 0, ...(fill.recovered && { recovered: 'signal' }) })
      return
    }
    const entry = events.get(cycle)
    if (entry && orderId != null && entry.orderId === orderId) {
      entry.quantity += quantity
      entry.notional += price * quantity
    }
  })
  for (const { position } of closed) {
    const entry = events.get(position)
    if (entry) entry.closed = true
  }
  for (const position of positions) {
    const cycle = open.get(position.symbol)
    const entry = events.get(cycle)
    if (entry && sampledAt >= cycle.updatedAt && sameSize(cycle.start, position.side === 'LONG' ? position.size : -position.size)) {
      entry.position = position
    }
  }
  return [...events.values()].reverse()
}

function adjustmentTotals(metric) {
  if (!metric) return null
  const { orders, ...totals } = metric
  return { ...totals, orderCount: orders.size }
}

export function hyperliquidAdjustments(fills, startTime, detailId) {
  const states = new Map()
  const groups = new Map()
  const gaps = []
  const detailSymbol = detailId?.slice(0, detailId.lastIndexOf(':'))
  const relevant = detailId ? fills.filter(fill => fill.symbol === detailSymbol) : fills
  const uniqueFills = [...new Map(relevant.map(fill => [fill.id, fill])).values()]
  for (const { id, symbol, time, start, side, quantity, price, orderId } of orderedPositionFills(uniqueFills)) {
    const signed = side === 'B' ? quantity : -quantity
    const after = positionSizeAfter(start, signed)
    const prior = states.get(symbol)
    const continuous = prior && sameSize(prior.size, start)
    if (prior && !continuous && time >= startTime) {
      // A balance break identifies an interval, not the number of missing trades.
      gaps.push({ symbol, previousAt: prior.time, nextAt: time })
    }
    let openingOrder = continuous ? prior.openingOrder : undefined
    const reversed = start * after < 0
    if (!start || reversed) openingOrder = orderId
    states.set(symbol, { size: after, openingOrder: after ? openingOrder : undefined, time })

    const reducing = start * signed < 0
    const openingSibling = !reducing && orderId != null && orderId === openingOrder
    if (time < startTime || !start || openingSibling) continue

    const positionSide = start > 0 ? 'LONG' : 'SHORT'
    const key = `${symbol}:${positionSide}`
    let group = groups.get(key)
    if (!group) {
      group = { id: key, symbol, side: positionSide, startedAt: time, added: null, reduced: null,
        ...(key === detailId && { fills: [] }) }
      groups.set(key, group)
    }
    group.endedAt = time
    const metricKey = reducing ? 'reduced' : 'added'
    const metric = group[metricKey] ??= { quantity: 0, notional: 0, fillCount: 0, orders: new Set(), fillsWithoutOrderId: 0 }
    const changed = reducing ? Math.min(Math.abs(start), quantity) : quantity
    const notional = changed * price
    metric.endedAt = time
    metric.fillCount++
    metric.quantity += changed
    metric.notional += notional
    if (orderId != null) metric.orders.add(String(orderId))
    else metric.fillsWithoutOrderId++
    if (group.fills) {
      const action = reducing ? (!after || reversed ? 'close' : 'reduce') : 'add'
      group.fills.push({ id, time, orderId: orderId == null ? null : String(orderId), action, quantity: changed, price, notional })
    }
  }
  const events = [...groups.values()].map(group => ({ ...group, latestFillAt: states.get(group.symbol).time,
    added: adjustmentTotals(group.added), reduced: adjustmentTotals(group.reduced) }))
  return { events, gaps }
}

export function hyperliquidClosedPositions(store, portfolioId, at) {
  return positionCycles(store, portfolioId, at).closed
    .map(({ fill, start, position }) => completion(portfolioId, fill, start, position))
}

function currentCycle(open, { symbol, side, size }) {
  const cycle = open.get(symbol)
  const signedSize = side === 'LONG' ? size : -size
  if (!cycle || cycle.start * signedSize <= 0) return
  return { cycle, linked: sameSize(cycle.start, signedSize) }
}

function reductionTotals(cycle) {
  return { closedVolume: cycle.closedVolume, closingPnl: cycle.disclosedCloses ? cycle.pnl : null, missingPnl: cycle.missingPnl }
}

export function hyperliquidOpenPositionStats(store, portfolioId, at, positions) {
  if (!positions.length) return new Map()
  const { open } = positionCycles(store, portfolioId, at)
  const stats = new Map()
  for (const snapshot of positions) {
    const match = currentCycle(open, snapshot)
    if (!match) continue
    const { cycle: position, linked } = match
    const totals = reductionTotals(position)
    if (!linked) {
      if (totals.closedVolume > 0) stats.set(snapshot.symbol, { unlinkedReductions: totals })
      continue
    }
    const complete = position.opened !== null
    stats.set(snapshot.symbol, {
      ...totals,
      openedVolume: complete ? position.openingQuantity : null,
      closedVolume: complete || position.closedVolume > 0 ? position.closedVolume : null,
      closedVolumePartial: !complete,
    })
  }
  return stats
}

export function hyperliquidOpenPositionReductions(store, portfolioId, at, snapshot) {
  const recorded = new Map()
  const fills = store.fills(hyperliquidAddress(portfolioId), at, snapshot.symbol)
  const { open } = replayPositionFills(fills, undefined, (cycle, fill) => {
    if (!recorded.has(cycle)) recorded.set(cycle, [])
    recorded.get(cycle).push(fill)
  })
  const match = currentCycle(open, snapshot)
  const rows = match ? recorded.get(match.cycle) ?? [] : []
  return { rows: rows.reverse(), positionReductions: match ? { ...reductionTotals(match.cycle),
    linked: match.linked, partial: match.cycle.opened === null } : null }
}

export function hyperliquidPositionPnl(store, portfolioId, at) {
  const { closed, open, unmatchedCloses } = positionCycles(store, portfolioId, at)
  const realized = (symbol, { pnl, disclosedCloses }, kind) => disclosedCloses ? [{ symbol, pnl, disclosedCloses, kind }] : []
  return {
    rows: [...closed.flatMap(({ fill, position }) => realized(fill.symbol, position, 'closed')),
      ...[...open].flatMap(([symbol, position]) => realized(symbol, position, 'partial'))],
    unmatchedCloses,
  }
}
