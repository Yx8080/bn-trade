import { computed, ref } from 'vue'
import type { LeadPortfolio } from './portfolios'
import { fetchObservationStatus, fetchObservedPositionGroups, fetchPositionPnl,
  type ObservedPositionGroup, type ObservedPositionStatus, type ObservationStatus, type PositionPnlSummary } from './trades'

interface PortfolioResult {
  id: string
  records: ObservedPositionGroup[]
  nextPage?: { cursor: string; endTime: number }
  loading: boolean
  paging: boolean
  loaded: boolean
  error: string
  pagingError: string
  observation?: ObservationStatus
  refreshedAt: number
}

const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : '暂时无法连接本地服务。'

export function usePortfolioHistory(entries: LeadPortfolio[]) {
  const symbolInput = ref('')
  const symbolFilter = ref('')
  const positionStatus = ref<ObservedPositionStatus | ''>('open')
  const portfolios = ref<PortfolioResult[]>(entries.map(({ id }) => ({
    id, records: [], loading: false, paging: false, loaded: false, error: '', pagingError: '', refreshedAt: 0,
  })))
  const names = new Map(entries.filter(entry => entry.name).map(entry => [entry.id, entry.name]))
  const portfolioName = (id: string) => names.get(id) ?? id
  const statusError = ref('')
  const positionPnl = ref<PositionPnlSummary>()
  const positionPnlError = ref('')
  const pinnedAt = ref<number>()
  const pinned = computed(() => pinnedAt.value !== undefined)
  const loading = computed(() => portfolios.value.some(p => p.loading))
  const paging = computed(() => portfolios.value.some(p => p.paging))
  const updatedAtById = computed(() => {
    const updated: Record<string, number> = {}
    for (const portfolio of portfolios.value) {
      const at = portfolio.observation?.lastPositionChangeAt
      if (typeof at === 'number' && at > 0) updated[portfolio.id] = at
    }
    return updated
  })
  const positionGroups = computed(() => portfolios.value.flatMap(portfolio => portfolio.records
    .map(record => ({ ...record, portfolioId: portfolio.id }))).sort((a, b) => b.updatedAt - a.updatedAt))

  let reads = new AbortController()
  let visit: AbortController | undefined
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

  async function read(portfolio: PortfolioResult, more = false) {
    const next = more ? portfolio.nextPage : undefined
    if (portfolio.loading || (more && !next)) return
    const signal = reads.signal
    const endTime = next?.endTime ?? pinnedAt.value ?? Date.now()
    const sampledAt = portfolio.observation?.lastSuccessAt ?? 0
    portfolio.loading = true
    portfolio.paging = more
    try {
      const page = await fetchObservedPositionGroups({ portfolioId: portfolio.id, startTime: 0, endTime,
        symbol: symbolFilter.value, status: positionStatus.value || undefined }, next?.cursor, signal)
      if (signal.aborted) return
      if (next) {
        const existing = new Set(portfolio.records.map(row => row.groupId))
        portfolio.records.push(...page.list.filter(row => !existing.has(row.groupId)))
      } else {
        portfolio.records = page.list
        portfolio.refreshedAt = sampledAt
        portfolio.error = ''
      }
      portfolio.nextPage = page.cursor ? { cursor: page.cursor, endTime } : undefined
      portfolio.loaded = true
      portfolio.pagingError = ''
    } catch (cause) {
      if (!signal.aborted) portfolio[next ? 'pagingError' : 'error'] = errorMessage(cause)
    } finally {
      if (!signal.aborted) {
        portfolio.loading = false
        portfolio.paging = false
      }
    }
  }

  function cancelReads() {
    reads.abort()
    reads = new AbortController()
    for (const portfolio of portfolios.value) {
      portfolio.loading = false
      portfolio.paging = false
    }
  }

  function search() {
    cancelReads()
    symbolFilter.value = symbolInput.value.trim()
    pinnedAt.value = undefined
    for (const portfolio of portfolios.value) {
      portfolio.records = []
      portfolio.nextPage = undefined
      portfolio.loaded = false
      portfolio.error = ''
      portfolio.pagingError = ''
      portfolio.refreshedAt = 0
      void read(portfolio)
    }
  }

  function selectStatus(status: ObservedPositionStatus | '') {
    if (positionStatus.value === status) return
    positionStatus.value = status
    search()
  }

  function loadMore(selected = '', scrolled = true) {
    const next = portfolios.value.filter(p => p.nextPage && (!selected || p.id === selected))
    if (!visit || loading.value || !next.length) return
    // Keep the snapshot in place once the user scrolls through it.
    if (scrolled) pinnedAt.value ??= Date.now()
    const failed = next.filter(portfolio => portfolio.pagingError)
    for (const portfolio of failed.length ? failed : next) void read(portfolio, true)
  }

  function start() {
    if (visit || !entries.length) return
    const controller = new AbortController()
    visit = controller
    const groups: PortfolioResult[][] = []
    for (let i = 0; i < portfolios.value.length; i += 100) {
      groups.push(portfolios.value.slice(i, i + 100))
    }
    if (!pinned.value) for (const portfolio of portfolios.value) void read(portfolio)
    const ids = entries.map(({ id }) => id)
    let lastPnlVersion: string | undefined
    let readingPnl = false

    async function refreshPositionPnl() {
      const revision = manualRevision
      const version = [revision, ...portfolios.value.map(p => p.observation?.lastPositionChangeAt ?? 0)].join(',')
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

    async function refreshStatus() {
      if (controller.signal.aborted) return
      const results = await Promise.allSettled(groups.map(async group => {
        const statuses = await fetchObservationStatus(group.map(p => p.id), controller.signal)
        if (controller.signal.aborted) return
        const byId = new Map(statuses.map(status => [status.portfolioId, status]))
        for (const portfolio of group) {
          const status = byId.get(portfolio.id)
          portfolio.observation = status
          if (!pinned.value && status?.lastSuccessAt && status.lastSuccessAt !== portfolio.refreshedAt) void read(portfolio)
        }
      }))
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
    reloadPositionPnl = undefined
    window.clearTimeout(timer)
    cancelReads()
    statusError.value = ''
    for (const portfolio of portfolios.value) portfolio.observation = undefined
  }

  return { symbolInput, symbolFilter, positionStatus, portfolios, statusError, positionPnl, positionPnlError, paging, loading,
    pinned, positionGroups, updatedAtById, search, selectStatus, loadMore, start, stop, updateManualPosition, portfolioName }
}
