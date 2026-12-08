import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Node's TypeScript loader needs the extension that Vite resolves for the Vue client.
const composable = new URL('../src/usePortfolioHistory.ts', import.meta.url).href
const hook = registerHooks({ resolve(specifier, context, next) {
  return next(context.parentURL === composable && specifier === './trades' ? './trades.ts' : specifier, context)
} })
const { usePortfolioHistory } = await import(composable)
hook.deregister()

const settle = () => new Promise(resolve => setImmediate(resolve))

function fixture(t, onRequest, onPnl = () => ({ assets: [], excludedCloses: 0, closedPositions: [] })) {
  const timers = new Map()
  let sequence = 0
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    setTimeout(callback, delay) { assert.equal(delay, 8_000); timers.set(++sequence, callback); return sequence },
    clearTimeout(id) { timers.delete(id) },
  } })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    const url = new URL(target, 'http://localhost')
    const body = init.body && JSON.parse(init.body)
    calls.push({ path: url.pathname, params: url.searchParams, body })
    if (url.pathname === '/api/monitor/position-pnl') return Response.json(onPnl(body))
    return onRequest(url.pathname, url.searchParams, body)
  })
  const history = usePortfolioHistory([{ id: '123', name: '组合' }])
  t.after(() => {
    history.stop()
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete globalThis.window
  })
  return { history, calls, async tick() {
    assert.equal(timers.size, 1)
    const [id, callback] = timers.entries().next().value
    timers.delete(id)
    await callback()
    await settle()
  } }
}

const row = groupId => ({ groupId, symbol: 'BTCUSDT', positionSide: 'LONG', status: 'open', revision: 1, updatedAt: 1 })
const status = (lastSuccessAt, lastPositionChangeAt = null) => Response.json({ portfolios: [{
  portfolioId: '123', startedAt: Date.now(), lastSuccessAt, lastPositionChangeAt, error: '',
}] })

test('首屏自动续读保持实时刷新，滚动后保留当前查询结果', async t => {
  const now = Date.now()
  let observedAt = 1
  const { history, tick } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(observedAt)
    const cursor = params.get('cursor')
    const trade = cursor ? `older-${cursor}` : `latest-${observedAt}`
    return Response.json({ list: [{ ...row(trade), updatedAt: now }], total: 3,
      cursor: cursor === 'second' ? undefined : cursor === 'first' ? 'second' : 'first' })
  })

  history.start()
  await settle()
  history.loadMore('', false)
  await settle()
  assert.equal(history.pinned.value, false)
  assert.equal(history.positionGroups.value.length, 2)

  observedAt = 2
  await tick()
  assert.deepEqual(history.positionGroups.value.map(row => row.groupId), ['latest-2'])
  history.loadMore('', true)
  await settle()
  observedAt = 3
  await tick()
  assert.equal(history.pinned.value, true)
  assert.deepEqual(history.positionGroups.value.map(row => row.groupId), ['latest-2', 'older-first'])
})

test('默认只分页读取未平仓且不限日期，切换仓位状态后从第一页查询', async t => {
  let now = Date.parse('2026-12-03T15:00:00+08:00')
  const initial = now
  const archivedOpen = { ...row('older-open'), updatedAt: now - 7 * 86_400_000 }
  const closed = { ...row('closed'), status: 'closed', updatedAt: now }
  const unmatched = { ...row('unmatched'), status: 'unmatched', updatedAt: now }
  t.mock.method(Date, 'now', () => now)
  const { history, calls } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(null)
    if (params.get('status') === 'open') {
      return params.has('cursor') ? Response.json({ list: [archivedOpen], total: 2 })
        : Response.json({ list: [{ ...row('newer-open'), updatedAt: initial }], total: 2, cursor: 'sqlite-snapshot' })
    }
    const list = params.has('status') ? [params.get('status') === 'closed' ? closed : unmatched] : [closed, unmatched, archivedOpen]
    return Response.json({ list, total: list.length })
  })
  const currentQuery = () => {
    const { params } = calls.findLast(call => call.path.endsWith('/position-groups'))
    return [params.get('status'), Number(params.get('startTime')), Number(params.get('endTime')), params.get('cursor')]
  }
  const loaded = () => history.positionGroups.value.map(row => row.groupId)
  history.start()
  await settle()
  assert.equal(history.positionStatus.value, 'open')
  assert.deepEqual(currentQuery(), ['open', 0, initial, null])
  assert.deepEqual(loaded(), ['newer-open'])
  now += 1
  history.loadMore()
  await settle()
  assert.deepEqual(currentQuery(), ['open', 0, initial, 'sqlite-snapshot'])
  assert.deepEqual(loaded(), ['newer-open', 'older-open'])
  assert.equal(history.pinned.value, true)
  history.selectStatus('closed')
  await settle()
  assert.deepEqual(currentQuery(), ['closed', 0, now, null])
  assert.deepEqual(loaded(), ['closed'])
  assert.equal(history.pinned.value, false)
  history.selectStatus('unmatched')
  await settle()
  assert.deepEqual(loaded(), ['unmatched'])
  history.symbolInput.value = ' BTC '
  history.selectStatus('')
  await settle()
  assert.deepEqual(currentQuery(), [null, 0, now, null])
  assert.deepEqual(loaded(), ['closed', 'unmatched', 'older-open'])
  assert.equal(calls.at(-1).params.get('symbol'), 'BTC')
})

test('页面只读取状态和成交，换仓位状态后丢弃旧的请求结果', async t => {
  const late = Promise.withResolvers()
  const { history, calls, tick } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(Date.now(), 123456789)
    assert.equal(path, '/api/monitor/position-groups')
    if (params.get('status') !== 'closed') return late.promise
    return params.get('cursor') ? Response.json({ list: [{ ...row('older'), status: 'closed' }], total: 2 })
      : Response.json({ list: [{ ...row('newer'), status: 'closed' }], total: 2, cursor: 'sqlite-snapshot' })
  })
  assert.equal(calls.length, 0)
  history.start()
  await settle()
  const statusRead = calls.find(c => c.path.endsWith('/status'))
  assert.deepEqual(history.updatedAtById.value, { '123': 123456789 })
  assert.deepEqual([...statusRead.params], [['portfolioId', '123']])
  assert.equal(statusRead.body, undefined)
  history.symbolInput.value = ' btc '
  history.selectStatus('closed')
  await settle()
  assert.equal(calls.at(-1).params.get('symbol'), 'btc')
  history.symbolInput.value = 'ETH'
  history.loadMore()
  await settle()
  assert.equal(calls.at(-1).params.get('cursor'), 'sqlite-snapshot')
  assert.equal(calls.at(-1).params.get('symbol'), 'btc')
  assert.equal(calls.filter(c => c.path.endsWith('/status')).length, 1)
  late.resolve(Response.json({ list: [row('discarded')], total: 1 }))
  await settle()
  assert.deepEqual(history.portfolios.value[0].records.map(r => r.groupId), ['newer', 'older'])
  const localReads = calls.filter(c => c.path.endsWith('/position-groups')).length
  await tick()
  assert.equal(calls.filter(c => c.path.endsWith('/position-groups')).length, localReads)
  const beforeStop = calls.length
  history.stop()
  assert.deepEqual(history.updatedAtById.value, {})
  assert.equal(calls.length, beforeStop)
  history.start()
  assert.equal(calls.at(-1).path, '/api/monitor/status')
  history.symbolInput.value = ''
  history.search()
  assert.equal(calls.at(-1).params.has('symbol'), false)
})

test('状态读取失败后重试，期间仍显示 SQLite 历史', async t => {
  let available = false
  const { history, calls, tick } = fixture(t, path => {
    if (path === '/api/monitor/position-groups') return Response.json({ list: [row('cached')], total: 1 })
    assert.equal(path, '/api/monitor/status')
    if (!available) throw Error('断线')
    return status(null)
  })
  history.start()
  await settle()
  assert.equal(calls.filter(call => call.path === '/api/monitor/status').length, 1)
  assert.equal(history.statusError.value, '断线')
  assert.deepEqual(history.portfolios.value[0].records.map(record => record.groupId), ['cached'])
  available = true
  await tick()
  assert.equal(calls.filter(call => call.path === '/api/monitor/status').length, 2)
  assert.equal(history.statusError.value, '')
})

test('盈亏和胜率样本随本地仓位归集更新，翻页和状态筛选只影响明细', async t => {
  let changedAt = 123456789
  let assets = [{ asset: 'USDT', total: 10, closed: 6, partial: 4 }]
  let closedPositions = [{ portfolioId: '123', wins: 1, withPnl: 1, total: 1 }]
  const { history, calls, tick } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(Date.now(), changedAt)
    assert.equal(path, '/api/monitor/position-groups')
    return params.has('cursor') ? Response.json({ list: [], total: 1 })
      : Response.json({ list: [row('recent')], total: 1, cursor: 'older' })
  }, body => {
    assert.deepEqual(body, { portfolioIds: ['123'] })
    return { assets, excludedCloses: 0, closedPositions }
  })
  const pnlReads = () => calls.filter(call => call.path === '/api/monitor/position-pnl').length

  history.start()
  await settle()
  assert.deepEqual(history.positionPnl.value.assets, assets)
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)
  history.loadMore()
  await settle()
  assert.equal(history.pinned.value, true)
  assert.equal(pnlReads(), 1)

  changedAt++
  assets = [{ asset: 'USDT', total: 11, closed: 11, partial: null }]
  closedPositions = [{ portfolioId: '123', wins: 2, withPnl: 2, total: 2 }]
  await tick()
  assert.deepEqual(history.positionPnl.value.assets, assets)
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)
  assert.equal(pnlReads(), 2)

  history.symbolInput.value = 'BTC'
  history.search()
  await settle()
  history.selectStatus('')
  await settle()
  assert.equal(pnlReads(), 2)
  assert.deepEqual(history.positionPnl.value.assets, assets)
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)

  closedPositions = [{ portfolioId: '123', wins: 2, withPnl: 3, total: 3 }]
  history.updateManualPosition('123')
  await settle()
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)
  assert.equal(pnlReads(), 3)
})
