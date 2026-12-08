import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'

interface TablePage {
  rows: unknown[]
  total: number
  pageSize: number
}

export function usePagedRows<T extends TablePage>(scope: () => string, revision: Ref<number>,
  fetchPage: (scope: string, page: number, signal: AbortSignal) => Promise<T>, getKey: (row: T['rows'][number]) => string) {
  const snapshot = shallowRef<{ data: T; at: number }>()
  const rows = shallowRef<T['rows'][number][]>([])
  const page = ref(0)
  const loading = ref(false)
  const loadingMore = ref(false)
  const error = ref('')
  const moreError = ref('')
  const scrollRevision = ref(0)
  const hasMore = computed(() => {
    const data = snapshot.value?.data
    return !!data?.rows.length && page.value * data.pageSize < data.total
  })
  let pending: AbortController | undefined

  async function read(key: string, number: number) {
    if (!key) return
    const controller = new AbortController()
    pending = controller
    loading.value = true
    loadingMore.value = number > 1
    const issue = number === 1 ? error : moreError
    issue.value = ''
    try {
      const data = await fetchPage(key, number, controller.signal)
      if (controller.signal.aborted) return
      if (number === 1) {
        rows.value = data.rows
        moreError.value = ''
        scrollRevision.value++
      } else {
        const merged = new Map(rows.value.map(row => [getKey(row), row]))
        for (const row of data.rows) merged.set(getKey(row), row)
        rows.value = [...merged.values()]
      }
      page.value = number
      snapshot.value = { data, at: Date.now() }
    } catch (cause) {
      if (!controller.signal.aborted) issue.value = cause instanceof Error ? cause.message : '暂时无法读取本地记录。'
    } finally {
      if (pending === controller) {
        pending = undefined
        loading.value = false
        loadingMore.value = false
      }
    }
  }

  watch([scope, revision], ([key], [previous]) => {
    pending?.abort()
    if (key !== previous) {
      rows.value = []
      snapshot.value = undefined
      page.value = 0
      loading.value = loadingMore.value = false
      error.value = moreError.value = ''
    }
    void read(key, 1)
  }, { immediate: true })
  onScopeDispose(() => pending?.abort())

  function loadMore() {
    if (!pending && hasMore.value) void read(scope(), page.value + 1)
  }

  return { snapshot, rows, page, loading, loadingMore, error, moreError, hasMore, scrollRevision, loadMore }
}
