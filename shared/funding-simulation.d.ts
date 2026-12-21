export interface SimulationSettings {
  sizingMode: 'margin' | 'notional'
  amount: number
  leverage: number
  openBeforeMs: number
  closeAfterMs: number
  minimumPercent: number
  feePercent: number
  slippagePercent: number
}
export const simulationMaxLeverage: number
export const simulationMaxNotional: number
export const automaticSimulationFloorPercent: number
export function meetsFundingMinimum(rate: number, minimumPercent: number): boolean
export function meetsAutomaticMinimum(rate: number, minimumPercent?: number): boolean
export function simulationSizing(s: SimulationSettings): { notional: number; margin: number }
export function settingsError(s: SimulationSettings): string
export function automaticSettingsError(s: Omit<SimulationSettings, 'leverage'>): string
