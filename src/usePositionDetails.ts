import { computed, ref, shallowRef, watch } from 'vue'
import { getPositionDetails, type FuturesAccount, type FuturesSession, type PositionDetails, type PositionFunding } from './futures'
import { subscribeFundingSnapshots } from './trades'

export function usePositionDetails(account: () => FuturesAccount | undefined,
  session: () => FuturesSession | null, token: () => string) {
  const symbols = computed(() => [...new Set(account()?.positions.map(position => position.symbol))].sort().join(','))
  const settings = shallowRef(new Map<string, PositionDetails>())
  const quotes = shallowRef(new Map<string, { funding: PositionFunding; time: number }>())
  const now = ref(Date.now())
  const details = computed(() => {
    const result = new Map<string, PositionDetails & { liveMarkPrice?: string }>(settings.value)
    for (const [symbol, { funding, time }] of quotes.value) {
      if (now.value - time < 15_000) result.set(symbol, { ...result.get(symbol), symbol, funding, liveMarkPrice: funding.markPrice })
    }
    return result
  })

  watch([symbols, session, token], ([selected, activeSession, activeToken], _, cleanup) => {
    settings.value = new Map()
    quotes.value = new Map()
    if (!activeSession || !activeToken || !selected) return
    const controller = new AbortController()
    const wanted = selected.split(',')
    let refreshAt = 0
    let reading = false
    let live = false
    const unsubscribe = subscribeFundingSnapshots(snapshot => {
      live = !!snapshot?.rows.length
      if (!snapshot) return
      const updates = new Map(quotes.value)
      for (const row of snapshot.rows) {
        if ((row.platform && row.platform !== 'binance') || !row.markPrice) continue
        const time = row.time ?? snapshot.updatedAt
        if (Number.isSafeInteger(time) && time >= (updates.get(row.symbol)?.time ?? 0)) {
          updates.set(row.symbol, { time, funding: { rate: String(row.rate), markPrice: row.markPrice,
            nextFundingTime: row.nextFundingTime, intervalHours: row.intervalHours ?? undefined } })
        }
      }
      quotes.value = updates
    }, selected)

    async function load() {
      if (reading) return
      reading = true
      try {
        const result = await getPositionDetails(activeToken, wanted, controller.signal, !live)
        if (!controller.signal.aborted && result?.environment === activeSession?.environment && Array.isArray(result.rows)) {
          settings.value = new Map(result.rows.map(row => [row.symbol, row]))
        }
      } catch {
        // Keep the latest known settings while the server retries.
      } finally {
        reading = false
        refreshAt = Date.now() + 60_000
      }
    }

    function tick() {
      if (document.hidden) return
      now.value = Date.now()
      if (now.value >= refreshAt) void load()
    }

    const timer = window.setInterval(tick, 1_000)
    document.addEventListener('visibilitychange', tick)
    cleanup(() => {
      controller.abort()
      unsubscribe()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    })
    tick()
  }, { immediate: true })

  return { details, now }
}
