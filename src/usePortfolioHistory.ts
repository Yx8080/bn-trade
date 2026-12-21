import { computed, ref, watch } from 'vue'
import { hyperliquidAddress, isBinancePortfolioId } from '../shared/lead-portfolios.js'
import type { LeadPortfolio } from './portfolios'
import { fetchObservationStatus, fetchObservedPositionGroups, fetchPositionPnl, subscribeHyperliquidUpdates,
  type ObservedPositionGroup, type ObservationStatus, type PositionNotionalSummary,
  type PositionPnlSummary } from './trades'

interface PortfolioResult {
  id: string
  records: ObservedPositionGroup[]
  loading: boolean
  loaded: boolean
  error: string
  observation?: ObservationStatus
  refreshedAt: number
  notional?: PositionNotionalSummary
  valuedAt?: number
}

export interface MonitoredPosition extends ObservedPositionGroup {
  portfolioId: string
  key: string
}

const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : '暂时无法连接本地服务。'

export function usePortfolioHistory(entries: LeadPortfolio[], heldAssets?: () => string | undefined) {
  const symbolInput = ref('')
  const symbolFilter = ref('')
  const portfolios = ref<PortfolioResult[]>(entries.map(({ id }) => ({
    id, records: [], loading: false, loaded: false, error: '', refreshedAt: 0,
  })))
  const statusError = ref('')
  const positionPnl = ref<PositionPnlSummary>()
  const positionPnlError = ref('')
  const loading = computed(() => portfolios.value.some(p => p.loading))
  const updatedAtById = computed(() => {
    const updated: Record<string, number> = {}
    for (const portfolio of portfolios.value) {
      const at = portfolio.observation?.lastPositionChangeAt
      if (typeof at === 'number' && at > 0) updated[portfolio.id] = at
    }
    return updated
  })
  const positionGroups = computed<MonitoredPosition[]>(() => portfolios.value.flatMap(portfolio => portfolio.records
    .map(record => ({ ...record, portfolioId: portfolio.id, key: portfolio.id + ':' + record.groupId })))
    .sort((a, b) => b.updatedAt - a.updatedAt))

  let reads = new AbortController()
  let visit: AbortController | undefined
  let stopHyperliquidUpdates: (() => void) | undefined
  let timer: number | undefined
  let manualRevision = 0
  let reloadPositionPnl: (() => Promise<void>) | undefined

  function updateManualPosition(portfolioId: string) {
    const refresh = portfolios.value.filter(portfolio => portfolio.id === portfolioId || portfolio.loading)
    cancelReads()
    for (const portfolio of refresh) void read(portfolio)
    manualRevision++
    void reloadPositionPnl?.()
  }

  async function read(portfolio: PortfolioResult) {
    const assets = heldAssets?.()
    if (assets === '' || portfolio.loading) return
    const signal = reads.signal
    const sampledAt = portfolio.observation?.lastSuccessAt ?? 0
    portfolio.loading = true
    try {
      const data = await fetchObservedPositionGroups({ portfolioId: portfolio.id, startTime: 0, endTime: Date.now(),
        symbol: symbolFilter.value, status: 'open', notional: true, heldAssets: assets }, signal)
      if (signal.aborted) return
      portfolio.records = data.list
      portfolio.refreshedAt = sampledAt
      portfolio.notional = data.notional
      portfolio.valuedAt = data.notional ? Date.now() : undefined
      portfolio.error = ''
      portfolio.loaded = true
    } catch (cause) {
      if (!signal.aborted) portfolio.error = errorMessage(cause)
    } finally {
      if (!signal.aborted) {
        portfolio.loading = false
        const newest = portfolio.observation?.lastSuccessAt ?? 0
        if (!portfolio.error && newest > sampledAt && hyperliquidAddress(portfolio.id)) void read(portfolio)
      }
    }
  }

  function cancelReads() {
    reads.abort()
    reads = new AbortController()
    for (const portfolio of portfolios.value) {
      portfolio.loading = false
    }
  }

  function resetQuery() {
    cancelReads()
    for (const portfolio of portfolios.value) {
      portfolio.records = []
      portfolio.loaded = false
      portfolio.error = ''
      portfolio.refreshedAt = 0
      portfolio.notional = undefined
      portfolio.valuedAt = undefined
      if (visit) void read(portfolio)
    }
  }

  function search() {
    symbolFilter.value = symbolInput.value.trim()
    resetQuery()
  }

  function applyObservation(portfolio: PortfolioResult, status: ObservationStatus | undefined) {
    portfolio.observation = status
    const amounts = portfolio.notional
    const valuationDue = amounts && amounts.valued + amounts.missing > 0 && Date.now() - (portfolio.valuedAt ?? 0) >= 15_000
    if ((status?.lastSuccessAt && status.lastSuccessAt !== portfolio.refreshedAt) || valuationDue) void read(portfolio)
  }

  if (heldAssets) watch(heldAssets, resetQuery)

  function start() {
    if (visit || !entries.length) return
    const controller = new AbortController()
    visit = controller
    for (const portfolio of portfolios.value) void read(portfolio)
    const groups: PortfolioResult[][] = []
    for (let i = 0; i < portfolios.value.length; i += 100) {
      groups.push(portfolios.value.slice(i, i + 100))
    }
    const ids = entries.map(({ id }) => id)
    const wallets = ids.filter(hyperliquidAddress)
    const allSources = ids.some(id => !isBinancePortfolioId(id))
    let lastPnlVersion: string | undefined
    let readingPnl = false

    async function refreshPositionPnl() {
      const revision = manualRevision
      const version = [revision, ...portfolios.value.map(p => p.observation?.lastPositionChangeAt ?? 0),
        wallets.length ? Math.floor(Date.now() / 60_000) : 0].join(',')
      if (readingPnl || version === lastPnlVersion) return
      readingPnl = true
      try {
        const summary = await fetchPositionPnl(ids, controller.signal)
        if (controller.signal.aborted || revision !== manualRevision) return
        positionPnl.value = summary
        positionPnlError.value = ''
        lastPnlVersion = version
      } catch (cause) {
        if (!controller.signal.aborted) positionPnlError.value = errorMessage(cause)
      } finally {
        readingPnl = false
        if (!controller.signal.aborted && revision !== manualRevision) void refreshPositionPnl()
      }
    }
    reloadPositionPnl = refreshPositionPnl

    let sequence = 0
    const applied = new Map<string, number>()
    async function refreshGroup(group: PortfolioResult[]) {
      const request = ++sequence
      const statuses = await fetchObservationStatus(group.map(p => p.id), controller.signal, allSources)
      if (controller.signal.aborted) return
      const byId = new Map(statuses.map(status => [status.portfolioId, status]))
      for (const portfolio of group) {
        if ((applied.get(portfolio.id) ?? 0) > request) continue
        applied.set(portfolio.id, request)
        applyObservation(portfolio, byId.get(portfolio.id))
      }
    }

    const liveChanges = new Set<string>()
    let refreshingLive = false
    async function refreshLive() {
      if (controller.signal.aborted || refreshingLive || !liveChanges.size) return
      refreshingLive = true
      const group = portfolios.value.filter(portfolio => liveChanges.has(portfolio.id))
      liveChanges.clear()
      try { await refreshGroup(group) } catch { /* The periodic refresh can retry this read. */ }
      finally {
        refreshingLive = false
        if (liveChanges.size) void refreshLive()
      }
    }
    if (wallets.length && typeof EventSource !== 'undefined') {
      stopHyperliquidUpdates = subscribeHyperliquidUpdates(wallets, changed => {
        for (const id of changed) liveChanges.add(id)
        void refreshLive()
      })
    }

    async function refreshStatus() {
      if (controller.signal.aborted) return
      const results = await Promise.allSettled(groups.map(refreshGroup))
      if (!controller.signal.aborted) {
        const failed = results.find(result => result.status === 'rejected')
        statusError.value = failed ? errorMessage(failed.reason) : ''
        void refreshPositionPnl()
        timer = window.setTimeout(refreshStatus, 8_000)
      }
    }
    void refreshStatus()
  }

  function stop() {
    visit?.abort()
    visit = undefined
    stopHyperliquidUpdates?.()
    stopHyperliquidUpdates = undefined
    reloadPositionPnl = undefined
    window.clearTimeout(timer)
    cancelReads()
    statusError.value = ''
    for (const portfolio of portfolios.value) portfolio.observation = undefined
  }

  return { symbolInput, symbolFilter, portfolios, statusError, positionPnl, positionPnlError,
    loading, positionGroups, updatedAtById, search, start, stop, updateManualPosition }
}
