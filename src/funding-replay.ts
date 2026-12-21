import Decimal from 'decimal.js'
import type { SimulationRun } from './funding-arbitrage'

export function strategyResults(rows: SimulationRun[]) {
  const settled = rows.filter(r => r.result?.withFunding != null)
  const candidates = settled.filter(r => r.signal?.action === 'candidate')
  const skipped = settled.filter(r => r.signal?.action === 'skip')
  const watch = settled.filter(r => r.signal?.action === 'watch')
  const net = (list: SimulationRun[]) => list.reduce((n, r) => n + r.result!.withFunding!, 0)
  return {
    count: settled.length,
    price: settled.reduce((n, r) => n + r.result!.pricePnl, 0),
    funding: settled.reduce((n, r) => n + r.result!.funding!, 0),
    costs: settled.reduce((n, r) => n + r.result!.fees + r.result!.slippage, 0),
    net: net(settled),
    candidates: candidates.length, candidateNet: net(candidates),
    skipped: skipped.length, skippedNet: net(skipped), watch: watch.length,
  }
}

// Use the first book at or after a hypothetical exit. Do not jump over an
// insufficient book to find a more favourable price or extend a stale quote.
function atTarget(row: SimulationRun, target: number | null, reference: number | null) {
  if (target == null || !row.entry || row.result?.funding == null) return
  const book = row.books?.find(b => b.time >= row.scheduledAt + target)
  if (book?.floating == null || book.time - row.scheduledAt - target > 200) return
  const pnl = new Decimal(book.floating)
  const entry = new Decimal(row.entry.value)
  const exit = row.side === 'LONG' ? entry.plus(pnl) : entry.minus(pnl)
  if (exit.lte(0)) return
  const cost = entry.plus(exit).mul(new Decimal(row.feePercent).plus(row.slippagePercent)).div(100)
  const without = pnl.minus(cost)
  return { actual: book.time - row.scheduledAt, early: reference != null && book.time - row.scheduledAt < reference,
    without: without.toNumber(),
    withFunding: without.plus(row.result.funding).toNumber() }
}

export function compareExits(rows: SimulationRun[], targetFor: (row: SimulationRun) => number | null) {
  const settled = rows.filter(row => row.result?.withFunding != null)
  const fixed = [200, 250, 300, 350, 400]
  const hasTarget = settled.some(row => targetFor(row) != null)
  const labels = fixed.map(ms => '+' + ms + ' ms')
  if (hasTarget) labels.push('同时段中位数')
  const paired = settled.flatMap(row => {
    const reference = targetFor(row)
    const targets: (number | null)[] = hasTarget ? [...fixed, reference] : fixed
    const points = targets.map(target => atTarget(row, target, reference))
    return points.every(p => p != null) ? [points] : []
  })
  const results = !paired.length ? [] : labels.map((label, index) => {
    const points = paired.map(row => row[index]!)
    const actual = points.map(p => p.actual).sort((a, b) => a - b)
    const withFunding = points.reduce((n, p) => n + p.withFunding, 0)
    const without = points.reduce((n, p) => n + p.without, 0)
    const total = withFunding - without
    return { label, withFunding, without, early: hasTarget ? points.filter(p => p.early).length : null,
      median: (actual[Math.floor((actual.length - 1) / 2)] + actual[Math.floor(actual.length / 2)]) / 2,
      wins: points.filter(p => p.withFunding > 0).length,
      breakEven: total > 0 ? Math.max(0, -without / total) : null }
  })
  return { results, count: paired.length, excluded: settled.length - paired.length,
    atMedian: hasTarget ? results.at(-1) : undefined }
}
