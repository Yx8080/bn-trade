import type { FuturesPositionMode, OrderInput, Position } from './futures'

export type OpeningSize = { margin: number } | { quantity: number }
export type ManualDirection = 'LONG' | 'SHORT'

export function manualOpeningDirection(mode: FuturesPositionMode, direction: ManualDirection):
  Pick<OrderInput, 'side' | 'positionSide'> {
  return {
    side: direction === 'LONG' ? 'BUY' : 'SELL',
    positionSide: mode === 'hedge' ? direction : 'BOTH',
  }
}

export function oppositeOpeningQuantity(
  order: Pick<OrderInput, 'symbol' | 'side' | 'positionSide'>,
  positions: Position[],
) {
  const position = order.positionSide === 'BOTH'
    ? positions.find(row => row.symbol === order.symbol && row.positionSide === 'BOTH')
    : undefined
  const signedQuantity = Number(position?.quantity ?? 0)
  return Math.max(0, order.side === 'BUY' ? -signedQuantity : signedQuantity)
}

export function estimateOpeningMargin(
  size: OpeningSize,
  order: Pick<OrderInput, 'symbol' | 'side' | 'positionSide'>,
  positions: Position[],
  price: number,
  leverage: number | undefined,
): number | null {
  const offset = oppositeOpeningQuantity(order, positions)
  if ('margin' in size && offset === 0) return size.margin
  if ('quantity' in size && size.quantity <= offset) return 0
  if (!leverage || !Number.isFinite(price) || price <= 0) return null
  return 'margin' in size
    ? Math.max(0, size.margin - offset * price / leverage)
    : (size.quantity - offset) * price / leverage
}
