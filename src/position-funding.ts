import type { Position, PositionFunding } from './futures'

type PositionDirection = Pick<Position, 'positionSide' | 'quantity'>

export function isLongPosition(position: PositionDirection) {
  return position.positionSide === 'LONG' || (position.positionSide === 'BOTH' && Number(position.quantity) > 0)
}

export function estimateFunding(position: PositionDirection, funding: PositionFunding) {
  const notional = Math.abs(Number(position.quantity)) * Number(funding.markPrice)
  const payment = notional * Number(funding.rate) * (isLongPosition(position) ? -1 : 1)
  return Number.isFinite(payment) ? payment || 0 : null
}

export function markPosition(position: Position, markPrice?: string) {
  const positionMargin = Number(position.positionInitialMargin)
  const unrealizedPnl = Number(position.unrealizedPnl)
  const fallback = { markPrice: position.markPrice, unrealizedPnl, positionMargin }
  if (!markPrice || !/(?:USDT|USDC|FDUSD|BUSD)(?:_[A-Z0-9]+)?$/u.test(position.symbol)) return fallback
  const mark = Number(markPrice), previous = Number(position.markPrice), entry = Number(position.entryPrice)
  const value = (mark - entry) * Number(position.quantity)
  if (!(mark > 0 && previous > 0 && entry > 0) || !Number.isFinite(value)) return fallback
  return { markPrice, unrealizedPnl: value, positionMargin: positionMargin * mark / previous }
}

export function formatFundingCountdown(nextFundingTime: number, now: number) {
  const seconds = Math.max(0, Math.ceil((nextFundingTime - now) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':')
}
