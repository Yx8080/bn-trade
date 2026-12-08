import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, ref } from 'vue'
import { usePagedRows } from '../src/usePagedRows.ts'

const settle = () => new Promise(resolve => setImmediate(resolve))
const page = (ids, total = 5) => ({ rows: ids.map(id => ({ id })), total, pageSize: 2 })

test('offset pagination appends unique rows, retries the failed page, and discards an old scope response', async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const tableScope = ref('A')
  const revision = ref(0)
  const older = Promise.withResolvers()
  let rejectSecondPage = true
  let aborted
  const list = scope.run(() => usePagedRows(() => tableScope.value, revision, async (key, number, signal) => {
    if (key === 'B') return page(['5'], 1)
    if (number === 1) return page(['1', '2'])
    if (number === 2) {
      if (rejectSecondPage) throw new Error('temporary failure')
      return page(['2', '3'])
    }
    aborted = signal
    return older.promise
  }, row => row.id))

  await settle()
  list.loadMore()
  await settle()
  assert.deepEqual(list.rows.value, page(['1', '2']).rows)
  assert.equal(list.moreError.value, 'temporary failure')

  rejectSecondPage = false
  list.loadMore()
  await settle()
  assert.deepEqual(list.rows.value, page(['1', '2', '3']).rows)
  assert.equal(list.moreError.value, '')
  list.loadMore()
  tableScope.value = 'B'
  await settle()
  assert.equal(aborted?.aborted, true)
  older.resolve(page(['4']))
  await settle()
  assert.deepEqual(list.rows.value, page(['5']).rows)
  assert.equal(list.hasMore.value, false)
})
