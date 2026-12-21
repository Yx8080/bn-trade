export interface EntryWindow {
  prices: Partial<Record<number, number>>
  low: number | null
  high: number | null
}

export interface ReviewRound {
  id: string
  symbol: string
  side: 'LONG' | 'SHORT'
  scheduledAt: number
  openBeforeMs: number
  closeAfterMs: number
  channel?: 'rest' | 'ws'
  entryLag: number
  exitMs: number
  entryPrice: number
  notional: number
  gross: number
  fee: number
  funding: number
  net: number
  archive?: EntryWindow
}

export interface ReviewReport {
  rows: ReviewRound[]
  excluded: number
}

const leads = [5000, 4000, 3000, 2000, 1000, 500]
const minimum = 3

export function pricePosition(row: ReviewRound) {
  const { low, high } = row.archive ?? {}
  const ms = row.openBeforeMs - row.entryLag
  if (low == null || high == null || high <= low || ms <= 0 || ms > 5000 ||
      row.entryPrice < low || row.entryPrice > high) return null
  return (row.entryPrice - low) / (high - low)
}

export function entrySummary(rows: ReviewRound[]) {
  // Never rank two offsets from different sets of rounds. Positive is a
  // cheaper buy or a more expensive sale relative to the actual fill.
  const paired = rows.filter(r => leads.every(ms => (r.archive?.prices[ms] ?? 0) > 0))
  const count = paired.length
  const comparisons = count ? leads.map(ms => {
    const deltas = paired.map(r => (r.archive!.prices[ms]! - r.entryPrice) / r.entryPrice * (r.side === 'LONG' ? -100 : 100))
    return { ms, better: deltas.filter(v => v > 0).length, delta: deltas.reduce((s, d) => s + d, 0) / count }
  }) : []
  const [first, second] = [...comparisons].sort((a, b) => b.delta - a.delta)
  const best = count >= minimum && first && second && first.delta > 0 && first.delta - second.delta > 1e-8 ? first : undefined
  const located = rows.flatMap(row => {
    const level = pricePosition(row)
    return level == null ? [] : [{ side: row.side, level }]
  })
  const highBuys = located.filter(r => r.side === 'LONG' && r.level >= .75).length
  const lowSells = located.filter(r => r.side === 'SHORT' && r.level <= .25).length
  return { count, comparisons, best, located: located.length, highBuys, lowSells }
}

export function roundTotals(rows: ReviewRound[]) {
  const sum = (key: 'gross' | 'funding' | 'fee' | 'net' | 'notional') => rows.reduce((s, r) => s + r[key], 0)
  const net = sum('net'), notional = sum('notional')
  return { net, gross: sum('gross'), funding: sum('funding'), fee: sum('fee'), count: rows.length,
    wins: rows.filter(r => r.net > 0).length, losses: rows.filter(r => r.net < 0).length,
    paid: rows.filter(r => r.funding > 0).length, netPercent: notional > 0 ? 100 * net / notional : 0 }
}

export function exitSummary(rows: ReviewRound[]) {
  const groups = new Map<string, ReviewRound[]>()
  for (const row of rows) {
    const key = row.closeAfterMs + '/' + (row.channel ?? '')
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  const comparisons = Array.from(groups, ([key, batch]) => {
    const times = batch.map(r => r.exitMs).sort((a, b) => a - b)
    const mid = Math.floor(times.length / 2)
    return { key, ms: batch[0]!.closeAfterMs, channel: batch[0]!.channel,
      median: (times[mid]! + times[Math.floor((times.length - 1) / 2)]!) / 2,
      symbols: [...new Set(batch.map(r => r.symbol))], ...roundTotals(batch) }
  }).sort((a, b) => a.ms - b.ms)
  // Different leverage and margin sizes change the amount at risk. Rank
  // against aggregate entry notional, not margin ROI or bill frequency.
  const ranked = comparisons.filter(r => r.count >= minimum && r.channel).sort((a, b) => b.netPercent - a.netPercent)
  const [first, second] = ranked
  const best = first && second && first.netPercent - second.netPercent > 1e-8 ? first : undefined
  return { comparisons, best, eligible: ranked.length }
}
