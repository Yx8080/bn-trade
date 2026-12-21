import type { BoundSession, Environment, OrderInput, OrderResult } from '../futures'

export interface PendingOrder {
  symbol: string
  clientOrderId: string
}

export interface PendingOpeningOrder extends PendingOrder {
  side?: OrderInput['side']
  type?: OrderInput['type']
  postOnly?: boolean
  price?: string
  leverage?: number
  oppositeQuantity?: number
  receipt?: OrderResult
}

type StoredOrders = PendingOrder | PendingOpeningOrder[]
const memory = new Map<string, StoredOrders>()

export const pendingOrderKey = (owner: string | undefined, environment: Environment, market: 'futures' | 'spot' | 'futures-close') =>
  'bn-trade:pending:' + JSON.stringify([owner, environment, market])

export function restorePreviousPending(session: BoundSession) {
  if (!session.previousWorkspaceId || session.environment !== 'live') return
  const scopes = [...session.markets, ...(session.markets.includes('futures') ? ['futures-close' as const] : [])]
  for (const market of scopes) {
    const key = pendingOrderKey(session.id, session.environment, market)
    const previousKey = pendingOrderKey(session.previousWorkspaceId, session.environment, market)
    const previous = market === 'spot' ? readPending(previousKey) : readPendingOpenings(previousKey)
    const current = market === 'spot' ? readPending(key) : readPendingOpenings(key).length
    if (!previous || (Array.isArray(previous) && !previous.length) || current) continue
    try {
      sessionStorage.setItem(key, JSON.stringify(previous))
      writePending(previousKey, null)
    } catch { /* Keep the original pending order if storage is full. */ }
    memory.set(key, previous)
  }
}

function readStored(key: string): unknown {
  const cached = memory.get(key)
  if (cached) return cached
  try {
    return JSON.parse(sessionStorage.getItem(key) || 'null')
  } catch {
    return null
  }
}

function isPending(value: unknown): value is PendingOrder {
  return !!value && typeof value === 'object' && 'symbol' in value && typeof value.symbol === 'string'
    && 'clientOrderId' in value && typeof value.clientOrderId === 'string'
}

export function readPending(key: string): PendingOrder | null {
  const value = readStored(key)
  return isPending(value) ? value : null
}

export function readPendingOpenings(key: string): PendingOpeningOrder[] {
  const value = readStored(key)
  if (Array.isArray(value)) return value.filter(isPending)
  return isPending(value) ? [value] : []
}

export function writePendingOpenings(key: string, orders: PendingOpeningOrder[]) {
  writeStored(key, orders.length ? orders : null)
}

export function writePending(key: string, value: PendingOrder | null) {
  writeStored(key, value)
}

function writeStored(key: string, value: StoredOrders | null) {
  if (value) memory.set(key, value)
  else memory.delete(key)
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value))
    else sessionStorage.removeItem(key)
  } catch {
    /* The in-memory copy survives view changes within this page. */
  }
}
