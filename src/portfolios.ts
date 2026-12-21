import { defaultLeadPortfolios, hyperliquidAddress, isLeadMailMode, leadSource, okxLeadCode,
  type LeadMailMode, type LeadSource } from '../shared/lead-portfolios.js'

export const leadSourceNames: Record<LeadSource, string> = { binance: '币安', okx: '欧易', hyperliquid: 'Hyperliquid' }

export interface LeadPortfolio {
  id: string
  name: string
  mailMode?: LeadMailMode
}

export interface MonitorPortfolio extends LeadPortfolio {
  source: LeadSource
}

export function monitorPortfolios(entries: LeadPortfolio[]): MonitorPortfolio[] {
  return entries.flatMap(entry => {
    const source = leadSource(entry.id)
    return source ? [{ ...entry, source }] : []
  })
}

export function portfolioDisplayId(id: string) {
  return hyperliquidAddress(id) ?? okxLeadCode(id) ?? id
}

export function portfolioDisplayName(entry: LeadPortfolio) {
  const address = hyperliquidAddress(entry.id)
  return entry.name || (address ? address.slice(0, 8) + '…' + address.slice(-6) : portfolioDisplayId(entry.id))
}

function storageKey(userId: string) {
  return `bn-trade:watchlist:v1:${encodeURIComponent(userId)}`
}

function normalize(value: unknown[]) {
  const seen = new Set<string>()
  const entries: LeadPortfolio[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || !('id' in item)) continue
    const { id } = item
    if (typeof id !== 'string' || !leadSource(id) || seen.has(id)) continue
    const name = 'name' in item && typeof item.name === 'string' ? item.name.trim() : ''
    const mailMode = 'mailMode' in item && isLeadMailMode(item.mailMode) ? item.mailMode : undefined
    entries.push({ id, name, ...(mailMode && { mailMode }) })
    seen.add(id)
  }
  return entries
}

export function readStoredWatchlist(userId: string, previousLiveId?: string): LeadPortfolio[] | null {
  try {
    const current = localStorage.getItem(storageKey(userId))
    const canRestore = userId.startsWith('live:owner:') && previousLiveId && /^bound-[a-f0-9]{64}$/.test(previousLiveId)
    const saved = current ?? (canRestore ? localStorage.getItem(storageKey('live:user:' + previousLiveId)) : null)
    if (saved !== null) {
      const entries: unknown = JSON.parse(saved)
      if (Array.isArray(entries)) {
        const normalized = normalize(entries)
        if (current === null) saveWatchlist(userId, normalized)
        return normalized
      }
    }
  } catch {
    // Browsers can deny storage access, including when a saved preference is read.
  }
  return null
}

export function loadWatchlist(userId: string, previousLiveId?: string): LeadPortfolio[] {
  return readStoredWatchlist(userId, previousLiveId) ?? defaultLeadPortfolios.map(portfolio => ({ ...portfolio }))
}

export function saveWatchlist(userId: string, entries: LeadPortfolio[]): boolean {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(normalize(entries)))
    return true
  } catch {
    return false
  }
}
