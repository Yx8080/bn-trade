import type { FundingPnl } from './funding-pnl'
import type { FundingMarket, FundingSnapshot } from './trades'
import { automaticSettingsError, meetsAutomaticMinimum, settingsError, simulationSizing, type SimulationSettings } from '../shared/funding-simulation.js'
export { settingsError, type SimulationSettings } from '../shared/funding-simulation.js'

export const defaultSimulation: SimulationSettings = {
  sizingMode: 'margin', amount: 1000, leverage: 1,
  openBeforeMs: 2000, closeAfterMs: 400, minimumPercent: 0.2, feePercent: 0.05, slippagePercent: 0.05,
}
export type SimulationPlan = SimulationSettings & { symbol: string; side: 'LONG' | 'SHORT'; scheduledAt: number }
export interface SimulatedFill {
  value: string
  time: number
  eventAt: number
  receivedAt: number
  delayMs: number
  price: string
  quantity: string
  levels: number
  best: string
}
export interface FundingSignal {
  action: 'skip' | 'watch' | 'candidate'
  reason: string
  count: number
  typical: number | null
  average: number | null
  margin: number | null
}
export interface SimulationRun extends Omit<SimulationPlan, 'leverage'> {
  leverageMode?: 'max'
  leverage: number | null
  signal?: FundingSignal
  books?: { time: number; floating: number | null }[]
  pnl?: FundingPnl
  id: number
  automatic?: boolean
  candidateCount?: number
  notional: number | null
  margin: number | null
  state: 'waiting' | 'open' | 'closed' | 'incomplete' | 'skipped' | 'cancelled'
  openAt: number
  closeAt: number
  createdAt: number
  rate: number
  entryRate?: number
  entry?: SimulatedFill
  exit?: SimulatedFill
  reason?: string
  result?: {
    entryMargin: number
    returnWithFunding: number | null
    returnWithoutFunding: number
    pricePnl: number
    fees: number
    slippage: number
    withoutFunding: number
    funding: number | null
    withFunding: number | null
    fundingAt: number | null
    rate: number | null
    mark: string | null
  }
}
export interface SimulationReport {
  rows: SimulationRun[]
  automatic: AutoSimulation
  backtest?: SimulationRun[]
  nextSignal?: Pick<FundingSignal, 'action' | 'reason'> & Partial<FundingSignal> &
    { symbol: string; scheduledAt: number; rate: number; leverage?: number; notional?: number; loadingLeverage?: boolean }
  clock: { at: number; offsetMs: number; rttMs: number } | null
  storageError: boolean
}
export type AutoSimulation = Omit<SimulationSettings, 'leverage'> & { enabled: boolean; leverageMode: 'max' }

export { fundingLeverageLimit, estimateFundingProfit, rankFundingProfits } from '../shared/funding-expectation.js'
export type ProfitSettings = Omit<SimulationSettings, 'leverage'> & { leverage: number | null; leverageMode?: 'fixed' | 'max' }
export type ProfitOrder = 'net' | 'hourly'

export function profitSettingsError(settings: ProfitSettings) {
  return settings.leverageMode === 'max' ? automaticSettingsError(settings)
    : settingsError({ ...settings, leverage: settings.leverage ?? 0 })
}

export function simulationHistory(report: SimulationReport | undefined, days: number, now: number) {
  const recent = report?.rows ?? []
  if (!days) return recent
  const byId = new Map(recent.map(row => [row.id, row]))
  const from = now - days * 86400000
  return (report?.backtest ?? []).filter(row => row.automatic && row.scheduledAt >= from &&
    (row.state === 'skipped' || meetsAutomaticMinimum(row.entryRate ?? row.rate)))
    .map(row => byId.has(row.id) ? { ...row, ...byId.get(row.id) } : row)
}

export function backtestSummary(rows: SimulationRun[]) {
  const completed = rows.flatMap(row => row.result?.withFunding != null ? [row.result] : [])
  const withFunding = completed.reduce((n, r) => n + r.withFunding!, 0)
  const withoutFunding = completed.reduce((n, r) => n + r.withoutFunding, 0)
  return { count: completed.length, withFunding, withoutFunding,
    wins: completed.filter(r => r.withFunding! > 0).length,
    incomplete: rows.filter(row => row.state === 'incomplete' || row.state === 'skipped').length }
}

export function simulationMarkets(snapshot: FundingSnapshot | undefined, now: number, includeZero = false) {
  const feed = snapshot?.feeds?.binance
  if (!snapshot || (feed?.stale ?? snapshot.stale) || Math.abs(now - (feed?.updatedAt ?? snapshot.updatedAt)) > 4000) return []
  return snapshot.rows.filter(row => (!row.platform || row.platform === 'binance') && row.symbol.endsWith('USDT')
    && row.nextFundingTime > now && (includeZero || row.rate !== 0) && Number.isFinite(row.rate))
    .sort((a, b) => Math.abs(b.rate) - Math.abs(a.rate) || a.symbol.localeCompare(b.symbol))
}

export function estimateSimulation(row: FundingMarket, settings: SimulationSettings) {
  const { feePercent, slippagePercent, openBeforeMs, closeAfterMs } = settings
  const { notional, margin } = simulationSizing(settings)
  const funding = notional * Math.abs(row.rate)
  const costs = notional * (feePercent + slippagePercent) * 2 / 100
  const plan: SimulationPlan = { ...settings, symbol: row.symbol, scheduledAt: row.nextFundingTime, side: row.rate < 0 ? 'LONG' : 'SHORT' }
  return { plan, funding, costs, notional, margin, net: funding - costs, marginReturn: (funding - costs) / margin,
    openAt: plan.scheduledAt - openBeforeMs, closeAt: plan.scheduledAt + closeAfterMs }
}
