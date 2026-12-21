import { computed, ref, shallowRef, watch } from 'vue'
import { getFundingProfitLimits, type FundingProfitLimit } from './futures'
import type { FundingProfiles } from '../shared/funding-expectation.js'

export function useFundingProfit(tokenForPreview: () => string, now: () => number) {
  const snapshot = shallowRef<{ checkedAt: number; limits: Map<string, FundingProfitLimit>; held: Set<string>; profiles: FundingProfiles }>()
  const refresh = ref(0)
  const error = ref('')
  const loading = ref(false)
  watch([tokenForPreview, refresh], async ([token], _, cleanup) => {
    snapshot.value = undefined
    error.value = ''
    loading.value = !!token
    if (!token) return
    const request = new AbortController()
    cleanup(() => request.abort())
    try {
      const data = await getFundingProfitLimits(token, request.signal)
      if (request.signal.aborted) return
      if (!Array.isArray(data.limits) || !Array.isArray(data.held) || !data.profiles || !Number.isSafeInteger(data.checkedAt)) {
        throw new Error('未取得账户档位，请刷新重试。')
      }
      snapshot.value = { checkedAt: data.checkedAt, limits: new Map(data.limits.map(row => [row.symbol, row])), held: new Set(data.held), profiles: data.profiles }
    } catch (cause) {
      if (!request.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取账户档位失败。'
    } finally {
      if (!request.signal.aborted) loading.value = false
    }
  }, { immediate: true })
  const expired = computed(() => snapshot.value && now() - snapshot.value.checkedAt > 300000)
  return { snapshot, loading, refresh, expired, error }
}
