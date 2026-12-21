import type { FundingMarket } from '../src/trades'
import type { FundingProfitLimit, SymbolLeverage } from '../src/futures'
import type { SimulationSettings } from './funding-simulation.js'
import type { ProfitSettings, ProfitOrder } from '../src/funding-arbitrage'

export interface FundingProfile {
  samples: number
  hits: number
  peerSamples: number
  probability: number
  lossRate: number
}
export type FundingProfiles = Partial<Record<'LONG' | 'SHORT', { pool: FundingProfile; symbols: Record<string, FundingProfile> }>>
export interface ExpectedProfit extends FundingProfile {
  funding: number
  priceLoss: number
  fees: number
  slippage: number
  net: number
}
export type FundingEstimate = { reason: string } | (Partial<ExpectedProfit> & {
  notional: number; leverage: number; quantity: string; funding: number; costs: number; net: number; hourly: number | null
})
export const profitHistoryMs: number
export function fundingProfiles(rounds: Array<{
  scheduledAt: number; checkedAt: number; exitMs: number; notional: number; gross: number; funding: number
  slippagePercent: number; symbol: string; side: 'LONG' | 'SHORT'
}>, at: number): FundingProfiles
export function expectedFundingProfit(profiles: FundingProfiles, quote: Pick<FundingMarket, 'symbol' | 'rate'>,
  notional: number, settings: Pick<SimulationSettings, 'feePercent' | 'slippagePercent'>): ExpectedProfit | null
export function fundingLeverageLimit(info: Pick<SymbolLeverage, 'maxLeverage' | 'symbolMaxLeverage' | 'exposure' | 'brackets'>,
  settings: SimulationSettings, dynamic?: boolean): number | null
export function estimateFundingProfit(row: FundingMarket, settings: ProfitSettings,
  limit?: FundingProfitLimit, profiles?: FundingProfiles): FundingEstimate
export function rankFundingProfits(markets: FundingMarket[], settings: ProfitSettings, limits: Map<string, FundingProfitLimit>,
  held: Set<string>, order: ProfitOrder, profiles?: FundingProfiles): { row: FundingMarket; estimate: FundingEstimate }[]
