import { computed, ref, shallowRef, watch } from 'vue'
import { subscribeAccountUpdates } from './account-stream'
import { getAccount, getSpotAccount, type FuturesAccount, type FuturesSession } from './futures'
import { availableUsdt, type OpeningFunds } from './opening-funds'

export function useTradingAccount(market: () => 'spot' | 'futures', session: () => FuturesSession | null, token: () => string) {
  const account = shallowRef<FuturesAccount>()
  const spotAccount = shallowRef<Awaited<ReturnType<typeof getSpotAccount>>>()
  const fetchedAt = ref(0)
  const loading = ref(false)
  const error = ref('')
  const live = ref(false)
  const fundingRevision = ref(0)
  let attemptedAt = 0
  let pending: AbortController | undefined
  let queueRefresh: (() => void) | undefined

  function clearSnapshot() {
    account.value = undefined
    spotAccount.value = undefined
    fetchedAt.value = 0
  }
  async function refreshAccount(reconcileFunding = true) {
    const environment = session()?.environment
    if (!environment || !token()) return
    pending?.abort()
    const request = new AbortController()
    pending = request
    attemptedAt = Date.now()
    loading.value = true
    error.value = ''
    try {
      const result = market() === 'futures' ? await getAccount(token(), request.signal) : await getSpotAccount(token(), request.signal)
      if (request.signal.aborted) return
      if (result.environment !== environment) throw Error('返回账户的交易环境与当前选择不一致，请重新读取。')
      if ('positions' in result) account.value = result
      else spotAccount.value = result
      fetchedAt.value = Date.now()
      if (reconcileFunding) fundingRevision.value++
    } catch (cause) {
      if (request.signal.aborted) return
      clearSnapshot()
      error.value = cause instanceof Error ? cause.message : '账户查询失败。'
    } finally {
      if (pending === request) {
        pending = undefined
        if (!request.signal.aborted) loading.value = false
        queueRefresh?.()
      }
    }
  }
  watch([market, session, token], (_, __, cleanup) => {
    clearSnapshot()
    loading.value = false
    error.value = ''
    live.value = false
    if (!session() || !token()) return
    void refreshAccount()
    let queued = false
    let funding = false
    let delayed: number | undefined
    function schedule(delay: number, reconcileFunding = false) {
      funding ||= reconcileFunding
      if (delayed !== undefined) return
      delayed = window.setTimeout(() => {
        delayed = undefined
        if (loading.value) queued = true
        else {
          const reconcile = funding
          funding = false
          void refreshAccount(reconcile)
        }
      }, delay)
    }
    queueRefresh = () => { if (queued) { queued = false; schedule(150) } }
    const refreshIfDue = () => {
      const elapsed = Date.now() - attemptedAt
      if (!document.hidden && !loading.value && ((error.value && elapsed >= 15_000) || (!live.value && elapsed >= 60_000))) {
        void refreshAccount()
      }
    }
    let timer: number | undefined
    let unsubscribe: (() => void) | undefined
    if (market() === 'futures') {
      unsubscribe = subscribeAccountUpdates(token(), event => {
        const restarted = !live.value && event.state === 'live'
        live.value = event.state === 'live'
        if (event.update === 'funding') schedule(1000, true)
        else if (event.update === 'account' || restarted) schedule(150, restarted)
      })
      timer = window.setInterval(refreshIfDue, 15_000)
      document.addEventListener('visibilitychange', refreshIfDue)
    }
    cleanup(() => {
      window.clearInterval(timer)
      window.clearTimeout(delayed)
      unsubscribe?.()
      queueRefresh = undefined
      document.removeEventListener('visibilitychange', refreshIfDue)
      pending?.abort()
      pending = undefined
    })
  }, { immediate: true, flush: 'sync' })

  const funds = computed<OpeningFunds>(() => {
    const available = account.value ? availableUsdt(account.value.balances) : null
    const state = !session() ? 'disconnected'
      : loading.value ? 'loading' : available == null ? 'error' : 'ready'
    return { state, available, updatedAt: fetchedAt.value }
  })
  return { account, spotAccount, fetchedAt, loading, error, live, fundingRevision, funds, refreshAccount }
}
