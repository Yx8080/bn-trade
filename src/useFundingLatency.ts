import { ref, shallowRef, watch } from 'vue'
import { getFundingLatency, type FundingLatencyReport } from './futures'

export function useFundingLatency(getToken: () => string, interval: number) {
  const data = shallowRef<FundingLatencyReport>()
  const error = ref('')
  watch(getToken, (token, _, onCleanup) => {
    data.value = undefined
    error.value = ''
    if (!token) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    async function refresh() {
      try {
        const report = await getFundingLatency(token, signal)
        if (signal.aborted) return
        data.value = report
        error.value = ''
      } catch (cause) {
        if (!signal.aborted) error.value = cause instanceof Error ? cause.message : '暂时无法读取账户结算记录。'
      }
      if (!signal.aborted) timer = window.setTimeout(refresh, interval)
    }
    void refresh()
    onCleanup(() => { controller.abort(); window.clearTimeout(timer) })
  }, { immediate: true })
  return { data, error }
}
