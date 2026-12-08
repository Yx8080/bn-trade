import type { Trade } from './trades'
import { isAppLeverage } from '../shared/leverage.js'

type PositionSide = 'LONG' | 'SHORT'
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 })

export function formatReturnRate(rate: number | null | undefined) {
  return rate != null && Number.isFinite(rate) ? percent.format(rate) : '—'
}

export function marginReturn(pnl: number, margin: number): number | null {
  const rate = pnl / margin
  return margin > 0 && Number.isFinite(margin) && Number.isFinite(rate * 100) ? rate : null
}

/** Gross price PnL for a linear contract, using an unsigned quantity in base units. */
export function linearPnl(side: PositionSide, entryPrice: number, markPrice: number, quantity: number): number | null {
  if ((side !== 'LONG' && side !== 'SHORT')
    || ![entryPrice, markPrice, quantity].every(value => Number.isFinite(value) && value > 0)) return null
  const change = side === 'LONG' ? markPrice - entryPrice : entryPrice - markPrice
  const pnl = change * quantity
  return Number.isFinite(pnl) ? pnl : null
}

export function linearPnlFromMargin(side: PositionSide, entryPrice: number, exitPrice: number, margin: number, leverage: number) {
  if (!Number.isFinite(margin) || margin <= 0 || !isAppLeverage(leverage)) return null
  const quantity = margin * leverage / entryPrice
  const pnl = linearPnl(side, entryPrice, exitPrice, quantity)
  if (pnl === null) return null
  const roi = marginReturn(pnl, margin)
  return roi === null ? null : { pnl, roi }
}

export function reportedPnl(trade: Trade): number | null {
  const closing = (trade.positionSide === 'LONG' && trade.side === 'SELL')
    || (trade.positionSide === 'SHORT' && trade.side === 'BUY')
  if (!closing || !(trade.executedQty != null && trade.executedQty > 0)) return null
  return trade.totalPnl != null && Number.isFinite(trade.totalPnl) ? trade.totalPnl : null
}
