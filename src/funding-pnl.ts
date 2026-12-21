export interface FundingPnlPoint {
  seq: number
  time: number
  event: 'entry' | 'exit' | 'external' | 'book' | 'depth'
  price: string | null
  quantity: string | null
  remaining: string
  realized: number | null
  floating: number | null
}

export interface FundingPnl {
  high: number | null
  low: number | null
  highAt?: number
  lowAt?: number
  error: boolean
  externalExit?: { orderId: string; time: number; price: string; quantity: string }
  fillTimes?: Partial<Record<'entry' | 'exit', { first: number; last: number }>>
  last?: Pick<FundingPnlPoint, 'time' | 'remaining' | 'realized' | 'floating'>
  totals: { asset: string; gross: number; fee: number; funding: number | null; net: number }[] | null
}

export interface FundingPnlPage extends Partial<FundingPnl> {
  serverNow?: number
  settlement?: SettlementPnl
  total: number
  samples: number
  insufficient: number
  next: number | null
  points: FundingPnlPoint[]
  trades?: { event: 'entry' | 'exit'; time: number; quantity: string; price: number | string; realized: number;
    realizedAsset: string; fee: number; feeAsset: string }[]
}

export type SettlementBook = Pick<FundingPnlPoint, 'time' | 'price' | 'realized' | 'floating'>
export interface SettlementPnl {
  canEstimate?: boolean
  fundingAt: number | null
  incomeTimes: number[] | null
  books: SettlementBook[]
  continuation: SettlementBook[]
  exit?: { time: number; realized: number | null }
}

// Keep the actual exchange timestamp for every fill. The first second is
// expanded, subsequent seconds share an equal width. Break on a missing book.
export function settlementChart(at: number, data: SettlementPnl, width = 900) {
  const { books, continuation, exit } = data
  const before = Math.min(5, Math.max(1, Math.ceil((at - (books[0]?.time ?? at)) / 1000)))
  const compact = width < 650
  const left = compact ? 54 : 84, right = width - (compact ? 18 : 32)
  const start = left + (right - left) * .23, one = left + (right - left) * .67
  const x = (ms: number) => ms < 0 ? start + ms * (start - left) / (1000 * before)
    : ms <= 1000 ? start + ms * (one - start) / 1000 : one + (ms - 1000) * (right - one) / 4000
  const close = exit && exit.time >= at - before * 1000 && exit.time <= at + 5000 ? exit : undefined
  const value = (book: SettlementBook) => book.floating == null || book.realized == null ? null : book.realized + book.floating
  const values = [...books, ...continuation].map(value).filter(v => v != null)
  if (close?.realized != null) values.push(close.realized)
  if (!values.length && !close) return
  const high = Math.max(0, ...values), low = Math.min(0, ...values)
  const y = (v: number) => high === low ? 96 : 38 + 118 * (high - v) / (high - low)
  const marker = close && { x: x(close.time - at), y: close.realized == null ? undefined : y(close.realized) }
  // Display later bills in the legend without pinning them to the edge of the plot.
  const inWindow = (time: number) => time >= at && time <= at + 5000
  const fundingX = data.fundingAt != null && inWindow(data.fundingAt) ? x(data.fundingAt - at) : undefined
  const incomeXs = (data.incomeTimes ?? []).filter(inWindow).map(time => x(time - at))
  function series(rows: SettlementBook[], after: boolean) {
    let previous: number | undefined
    const samples = rows.flatMap(row => {
      const v = value(row)
      if (v == null) { previous = undefined; return [] }
      const move = previous == null || row.time - previous > 500
      previous = row.time
      return [{ x: x(row.time - at), y: y(v), move, ms: row.time - at, value: v, price: row.price }]
    })
    const path = samples.map(d => (d.move ? 'M' : 'L') + d.x + ',' + d.y).join(' ')
    // Keep the shape and gaps of the feed, but use a single marker and
    // range for each later second. Never assign a fabricated tick time.
    const seconds = new Map<number, { min: number; max: number; from: number; to: number }>()
    const dots = samples.map(d => {
      if (d.ms <= 1000) return { ...d, second: 0, range: undefined }
      const second = Math.ceil(d.ms / 1000)
      const range = seconds.get(second) ?? { min: d.value, max: d.value, from: x((second - 1) * 1000), to: x(second * 1000) }
      range.min = Math.min(range.min, d.value)
      range.max = Math.max(range.max, d.value)
      seconds.set(second, range)
      return { ...d, second, range }
    }).filter((d, index) => !d.second || samples[index + 1] == null || samples[index + 1]!.ms > d.second * 1000)
    return { after, path, dots }
  }
  const ticks = [-before * 1000, 0, 250, 500, 750, 1000, 2000, 3000, 4000, 5000]
    .filter(ms => !compact || ![250, 750, 2000, 4000].includes(ms))
    .map(ms => ({ x: x(ms), ms, label: ms === 0 ? (compact ? '0 ms' : '计划 0 ms') : ms < 1000 && ms > 0 ? ms + ' ms' : ms / 1000 + ' 秒' }))
  return { high, low, left, right, start, one, zero: y(0), marker, fundingX, incomeXs, ticks,
    lines: [series(books, false), series(continuation, true)] }
}

export function pnlQuery(id: string | number, before?: number) {
  const query = new URLSearchParams({ pnl: String(id) })
  if (before != null) query.set('before', String(before))
  return query.toString()
}
