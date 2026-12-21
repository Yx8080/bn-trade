import type { OrderChannel } from './funding-live'

export interface TimingStats {
  count: number
  p50: number | null
  p95: number | null
}
interface OrderTiming { count: number; sent: number; filled: number }
export interface TimingWindow extends TimingStats {
  periods: number
  arrival: TimingStats
  orders: Partial<Record<OrderChannel, { entry?: OrderTiming; exit?: OrderTiming }>>
  ledger: TimingStats & { periods: number }
  bills: { count: number; received: number; earliestPaid: number | null; latestEmpty: number | null }
}
interface TimingGroups { all: TimingWindow; fourHour: TimingWindow; other: TimingWindow }
export interface FundingTiming extends TimingGroups {
  ws: TimingStats
  rest: TimingStats
  symbols: Record<string, TimingGroups>
}

export const timingGroups = [
  { key: 'fourHour', label: '0、4、8、12、16、20 点' },
  { key: 'other', label: '其他整点' },
] as const
export const timingGroup = (at: number) => timingGroups[at % 14400000 === 0 ? 0 : 1]
export const ms = (value?: number | null) => value == null ? '—' : value + ' ms'
export const relativeMs = (value: number) => (value > 0 ? '+' : '') + ms(value)

export function medianPosition(value: number, reference: number) {
  if (value === reference) return '与中位数相同'
  return (value < reference ? '早 ' : '晚 ') + ms(Math.abs(value - reference))
}

// Always show the selected contract's actual samples. The broader fallback
// below is only for the separate account-level reference.
export function coinTiming(sample: TimingWindow | undefined, channel: OrderChannel, delay: number) {
  const orders = sample?.orders?.[channel]
  const ledger = sample?.ledger.p50
  const median = ledger ?? sample?.p50
  const label = ledger != null ? '资金费流水' : '账户事件 T'
  const exit = orders?.exit
  const estimated = exit && exit.count >= 3 ? delay + exit.filled : null
  const points = [
    { name: '平仓发单设置', value: delay, kind: 'setting' },
    { name: '预计末笔成交', value: estimated, kind: 'fill' },
    { name: '资金费流水', value: ledger, kind: 'ledger' },
    { name: '账户事件 T', value: sample?.p50, kind: 'event' },
    { name: '收到私有推送', value: sample?.arrival?.p50, kind: 'push' },
  ].flatMap(p => p.value == null ? [] : [{ ...p, value: p.value }])
  const max = Math.max(1, ...points.map(p => p.value))
  return { orders, label, median, estimated, points, max }
}

export function openingReference(timing: FundingTiming, key: 'fourHour' | 'other', channel: OrderChannel, symbol?: string) {
  const local = symbol ? timing.symbols[symbol]?.[key]?.orders?.[channel]?.entry : undefined
  const entry = local && local.count >= 3 ? local : timing[key].orders?.[channel]?.entry
  if (!entry || entry.count < 3) return null
  // The measured lag includes scheduling. Aim strictly before settlement at the median lag.
  return Math.floor(entry.filled) + 1
}

// Keep the median visible even with a single observation. Derive a ticket
// reference only after several distinct rounds and same-channel fills.
export function timingReference(timing: FundingTiming, key: 'fourHour' | 'other', symbol?: string) {
  const contract = symbol ? timing.symbols[symbol]?.[key] : undefined
  const ledger = timing[key].ledger.periods >= 3
  const local = !!contract && (ledger ? contract.ledger.periods : contract.periods) >= 3
  const sample = local ? contract : timing[key]
  const basis = ledger ? sample.ledger : sample
  const source = ledger ? '资金费流水' : '账户事件 T'
  const contractPeriods = (ledger ? contract?.ledger.periods : contract?.periods) ?? 0
  const target = basis.periods >= 3 ? basis.p50 : null
  function send(channel: OrderChannel) {
    const route = timing[channel]
    if (target == null || route.count < 3 || route.p50 == null || route.p50 > target) return null
    return Math.ceil(target - route.p50)
  }
  return { sample, basis, source, contractPeriods, local, target, ws: send('ws'), rest: send('rest') }
}
