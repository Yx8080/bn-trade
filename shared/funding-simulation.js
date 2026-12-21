import Decimal from 'decimal.js'
import { isAppLeverage } from './leverage.js'

// The manual input limit is independent of the automatic strategy's public brackets.
export const simulationMaxLeverage = 150
export const simulationMaxNotional = 10_000_000
export const automaticSimulationFloorPercent = 0.5

export function meetsFundingMinimum(rate, minimumPercent) {
  // A binary float division such as 0.55 / 100 can exclude the exact boundary.
  return Number.isFinite(rate) && rate !== 0 && Number.isFinite(minimumPercent)
    && new Decimal(rate).abs().mul(100).gte(minimumPercent)
}

export function meetsAutomaticMinimum(rate, minimumPercent = automaticSimulationFloorPercent) {
  return meetsFundingMinimum(rate, Math.max(automaticSimulationFloorPercent, minimumPercent))
}

export function simulationSizing({ amount, sizingMode, leverage }) {
  const notional = sizingMode === 'margin' ? Number((amount * leverage).toFixed(8)) : amount
  return { notional, margin: sizingMode === 'margin' ? amount : notional / leverage }
}

export function settingsError(s) {
  return validateSettings(s, false)
}

export function automaticSettingsError(s) {
  return validateSettings(s, true)
}

function validateSettings(s, automatic) {
  const bounded = (v, min, max) => Number.isFinite(v) && v >= min && v <= max
  if (!Number.isInteger(s.openBeforeMs) || !bounded(s.openBeforeMs, 1, 3599999)) return '开仓提前量须为 1 至 3599999 毫秒的整数。'
  if (!Number.isInteger(s.closeAfterMs) || !bounded(s.closeAfterMs, 0, 3599999)) return '平仓延后量须为 0 至 3599999 毫秒的整数。'
  if (!automatic && !isAppLeverage(s.leverage, simulationMaxLeverage)) return '杠杆倍数须为 1 至 150 的整数。'
  if (!['margin', 'notional'].includes(s.sizingMode) || !bounded(s.amount, 0.00000001, simulationMaxNotional)) return '请输入有效的保证金或名义仓位。'
  // Automatic margin sizing can only be checked once a contract is selected.
  const notional = s.sizingMode === 'notional' ? s.amount : automatic ? null : simulationSizing(s).notional
  if (notional != null && !bounded(notional, 1, simulationMaxNotional)) return '名义仓位须为 1 至 1000 万 U。'
  if (!bounded(s.minimumPercent, 0, 100)) return '最低绝对费率须为 0 至 100%。'
  if (!bounded(s.feePercent, 0, 5) || !bounded(s.slippagePercent, 0, 5)) return '单边手续费、额外滑点均须为 0 至 5%。'
  return ''
}
