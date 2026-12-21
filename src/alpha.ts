export const signalLabels = {
  base: '低位埋伏', breakout: '突破做多', extended: '追高观察', risk: '高位预警', short: '破位做空',
} as const
export type EventKind = keyof typeof signalLabels
export type SignalKind = Exclude<EventKind, 'extended'>
const reviewKinds = Object.keys(signalLabels) as EventKind[]
export const signalKinds = reviewKinds.filter((k): k is SignalKind => k !== 'extended')
export const priceOnly = (kind: EventKind) => kind === 'risk' || kind === 'extended'
export const reviewHours = [1, 4, 24, 72] as const
export type Horizon = (typeof reviewHours)[number]

export interface BreakoutProof {
  phase: 'waiting' | 'held' | 'failed' | 'expired'
  at: number
  level: number
  close: number
  elapsed: number
  retest: { at: number; low: number; close: number } | null
  lost: { at: number; close: number } | null
}

export interface AlphaRange {
  high: number
  highAt: number
  low: number
  lowAt: number
  rise: number
  fall: number
  through: number
  partial: boolean
}
export interface EntryScreen {
  level: number
  reference: number
  low: number
  cap: number
  distance: number
  toLevel: number
  contract4h: number | null
  alpha24h: number | null
  complete: boolean
  blocked: boolean
  reasons: string[]
}
export interface ActiveRound {
  id: number
  kind: EventKind
  entry?: EntryScreen
  heated?: { at: number; reason: string }
  at: number
  price: number
  detectedAt: number
  detectedPrice: number
  level: number | null
  weakAt?: number
  weakReason?: string
  recoveredAt?: number
  promotedAt?: number
  breakoutProof?: BreakoutProof
  range?: AlphaRange
}

export interface AlphaAnalysis {
  entry?: EntryScreen | null
  symbol: string
  fresh: boolean
  high24: number | null
  breakoutProof: BreakoutProof | null
  warning: { at: number; peak: number; invalid?: boolean; lowRate: number } | null
  price: number | null
  sampledAt: number | null
  barAt: number | null
  position: number | null
  high: number | null
  fromHigh: number | null
  change1h: number | null
  change4h: number | null
  change7d: number | null
  upDays: number | null
  streak: number | null
  series: number[]
  oi: number | null
  oiChange: number | null
  oiAt: number | null
  ratio: number | null
  volume4h: number | null
  buy4h: number | null
  buy1h: number | null
  spread: number | null
  rate: number | null
  trend: number | null
  interval: number | null
  nextAt: number | null
  checks: Record<SignalKind, { label: string; value: string; met: boolean | null }[]>
  active: ActiveRound | null
  candidate?: { at: number; price: number; kind: 'base' | 'breakout'; heated?: { at: number; reason: string } } | null
  cooling?: boolean
}

export interface AlphaOutcome {
  at: number
  price: number
  change: number
  net: number | null
  funding: number | null
  adverse: number
  favorable?: number
  drawdown: number
}

export interface AlphaEvent {
  id: number
  symbol: string
  token: string
  marketCap?: number | null
  breakoutProof?: BreakoutProof
  kind: EventKind
  entry?: EntryScreen
  originalDistance?: number | null
  at: number
  price: number
  members?: number
  range?: AlphaRange
  progress?: ActiveRound
  detectedAt?: number
  detectedPrice?: number
  latest?: number | null
  finished?: boolean
  rate: number | null
  reasons: string[]
  endedAt: number | null
  endReason: string | null
  delayed: number
  outcomes: Partial<Record<Horizon, AlphaOutcome>>
}

export interface AlphaReview {
  rows: AlphaEvent[]
  feePerSide: number
  failed: boolean
  scannedAt: number | null
}

const decimal = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 8 })
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const quote = (n?: number | null) => n == null ? '—' : decimal.format(n)
export const amount = (n?: number | null) => n == null ? '—' : compact.format(n)
export const pct = (n?: number | null, digits = 2) =>
  n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(digits) + '%'
export const share = (n?: number | null) => n == null ? '—' : n.toFixed(1) + '%'
export const color = (n?: number | null) => !n ? '' : n > 0 ? 'gain' : 'loss'
export const ratio = (n?: number | null) => n == null ? '—' : n.toFixed(2) + '×'
export const priceChange = (price: number | null | undefined, first: number) =>
  price && first > 0 ? (price / first - 1) * 100 : null
export function roundStatus(e: AlphaEvent) {
  if (e.endReason === '72 小时跟踪期结束' || e.endReason === '48 小时预警期结束') return '已到期'
  if (e.endedAt) return '已失效'
  if (e.kind === 'risk') return '风险提示'
  if (e.kind === 'extended') return '仅观察'
  return e.progress?.weakReason ? '信号转弱' : '跟踪中'
}
export function remainingCheck(m: AlphaAnalysis | null, key: SignalKind) {
  if (!m?.barAt || !m.price || m.fresh === false) return
  const prerequisites = { base: 3, breakout: 1, risk: 2, short: 1 }
  if (!m.checks[key].slice(0, prerequisites[key]).every(check => check.met)) return
  const missing = m.checks[key].filter(check => !check.met)
  if (missing.length === 1 && missing[0].met === false) return missing[0].label
}

export type SignalStatus = 'triggered' | 'pending' | 'warning' | 'weak' | 'syncing' | 'extended'
export const statusText = { triggered: '跟踪中', pending: '待确认', warning: '风险提示', weak: '信号转弱', syncing: '待更新', extended: '仅观察' }
export interface Opportunity {
  kind: SignalKind
  status: SignalStatus
  reason: string
  value: string
  when?: string
}

function watchBreakout(m: AlphaAnalysis): Opportunity {
  const first = m.active?.entry
  const reason = first?.reasons[0] ?? m.active?.heated?.reason ?? m.candidate?.heated?.reason ?? m.entry?.reasons[0] ?? '本轮仅观察'
  const when = first?.blocked ? '首次记录时' : m.active?.heated ? '跟踪期间' : m.candidate?.heated ? '本小时内' : '当前'
  const value = !m.fresh || !m.entry ? '行情更新中' : m.entry.toLevel <= 0
    ? '回到前高 ' + pct(m.entry.toLevel) : '已跌破前高'
  return { kind: 'breakout', status: 'extended', reason, value, when }
}

// Each asset has one primary row. A valid risk watch takes precedence over
// unconfirmed long setups. Only the server can promote a setup to triggered.
export function opportunity(m: AlphaAnalysis | null): Opportunity | undefined {
  if (!m) return
  const a = m.active
  const kind = a?.kind
  if (kind === 'extended' || ((kind === 'breakout' || a?.promotedAt) && (a?.entry?.blocked || a?.heated || m.entry?.blocked))) {
    return watchBreakout(m)
  }
  if (a && (!m.price || m.fresh === false || !m.barAt)) {
    return { kind: kind!, status: 'syncing', reason: '等待最新行情', value: '保留本轮记录' }
  }
  if (kind && kind !== 'risk') {
    const lane = a.promotedAt ? 'breakout' : kind
    const missing = m.oiChange == null && lane !== 'short' || m.ratio == null ||
      (lane === 'base' && m.buy4h == null) || (lane === 'short' && (m.rate == null || m.buy1h == null || m.buy4h == null))
    const reason = a.weakReason || (a.promotedAt ? '低位埋伏后已确认突破' : a.recoveredAt ? '条件恢复，继续跟踪'
      : lane === 'base' ? '低位放量，持仓与买盘达标' : lane === 'breakout' ? '已确认突破，跟踪支撑' : '破位确认，跟踪压力位')
    return { kind: lane, status: missing ? 'syncing' : a.weakReason ? 'weak' : 'triggered',
      reason: missing ? '指标更新中，保留本轮' : reason,
      value: a.level ? (kind === 'short' ? '压力 ' : '支撑 ') + quote(a.level) : '触发价 ' + quote(a.price) }
  }
  if (!m.price || m.fresh === false) return
  const pending = (key: SignalKind): Opportunity | undefined => {
    const label = remainingCheck(m, key)
    if (!label) return
    const check = m.checks[key].find(c => c.met === false)!
    return { kind: key, status: 'pending', reason: label, value: '当前 ' + check.value }
  }
  if (kind === 'risk' || m.checks.short[0].met) {
    if (kind !== 'risk') {
      const short = pending('short')
      if (short) return short
    }
    const reason = m.warning?.invalid ? '已突破预警高点，原观察失效'
      : (m.rate ?? 0) <= -2 ? '极端负费率，留意挤空风险'
      : !m.checks.short[3].met ? '等待破位及反抽确认' : '继续观察买盘与费率'
    return { kind: 'risk', status: 'warning', reason, value: kind === 'risk' ? '仅提示风险' : '预警后 48h 跟踪中' }
  }
  if (m.cooling) return
  if (m.candidate?.heated || (m.entry?.blocked && (m.candidate?.kind === 'breakout' || remainingCheck(m, 'breakout')))) return watchBreakout(m)
  if (m.candidate) {
    const kind = m.candidate.kind
    return pending(kind) ?? { kind, status: 'pending', reason: m.barAt ? '条件有变化，等小时收盘' : '小时线更新中',
      value: '保留观察，尚未触发' }
  }
  return pending('breakout') ?? pending('base')
}

export function breakoutState(m: AlphaAnalysis) {
  const proof = m.active?.breakoutProof ?? m.breakoutProof
  if (!m.barAt || !m.price || m.series.length < 24) return '等待完整行情'
  if (m.active?.kind === 'extended' || m.active?.entry?.blocked || m.active?.heated) return '本轮仅观察'
  if (m.candidate?.heated) return '本小时先观察'
  if (m.entry?.blocked && proof?.phase === 'held') return '追高风险'
  if (!proof) return m.price > (m.high24 ?? Infinity) ? '盘中越过，待收盘' : '等待收盘突破'
  if (proof.phase === 'failed') return '收盘跌回前高下方'
  if (proof.phase === 'expired') return '回踩窗口已过'
  if (m.price < proof.level) return '现价低于前高'
  if (proof.phase === 'waiting') return '已突破，待回踩'
  return m.active?.kind === 'breakout' || m.active?.promotedAt ? (m.active.weakReason ? '信号转弱' : '本轮已确认') : '回踩已守住'
}

export function trendLine(values: number[]) {
  if (values.length < 2) return ''
  const low = Math.min(...values), high = Math.max(...values)
  return values.map((v, i) => (100 * i / (values.length - 1)).toFixed(1) + ',' +
    (high === low ? 15 : 28 - 26 * (v - low) / (high - low)).toFixed(1)).join(' ')
}

export function reviewStats(events: AlphaEvent[], horizon: Horizon) {
  return reviewKinds.map(kind => {
    const entries = events.filter(event => event.kind === kind)
    const settled = entries.flatMap(event => event.outcomes[horizon] ?? [])
    const net = priceOnly(kind) ? [] : settled.flatMap(result => result.net ?? [])
    const favorable = settled.flatMap(result => result.favorable ?? [])
    return {
      kind, total: entries.length, settled: settled.length,
      win: net.length ? 100 * net.filter(value => value > 0).length / net.length : null,
      average: net.length ? net.reduce((sum, value) => sum + value, 0) / net.length : null,
      drawdown: settled.length ? Math.max(...settled.map(result => result.drawdown)) : null,
      adverse: settled.length ? Math.max(...settled.map(result => result.adverse)) : null,
      favorable: favorable.length ? Math.max(...favorable) : null,
    }
  })
}

export function capBucket(cap: number | null | undefined) {
  if (cap == null) return 'unknown'
  return cap < 10_000_000 ? 'micro' : cap < 50_000_000 ? 'small' : cap < 100_000_000 ? 'mid' : 'large'
}
