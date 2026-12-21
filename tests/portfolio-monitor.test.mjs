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

test('一次读取所有未平仓位，并继续刷新整张表', async t => {
  const now = Date.now()
  let observedAt = 1
  const { history, tick } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(observedAt)
    assert.equal(params.get('all'), '1')
    assert.equal(params.get('cursor'), null)
    const list = Array.from({ length: 65 }, (_, index) => ({ ...row(`${observedAt}-${index}`), updatedAt: now - index }))
    return Response.json({ list, total: list.length })
  })

  history.start()
  await settle()
  assert.equal(history.positionGroups.value.length, 65)
  assert.equal(history.positionGroups.value.at(-1).groupId, '1-64')

  observedAt = 2
  await tick()
  assert.equal(history.positionGroups.value.length, 65)
  assert.equal(history.positionGroups.value.at(-1).groupId, '2-64')
})

test('标的监控只读取未平仓且不限日期，按交易对重新查询', async t => {
  let now = Date.parse('2026-12-03T15:00:00+08:00')
  const initial = now
  const archivedOpen = { ...row('older-open'), updatedAt: now - 7 * 86_400_000 }
  t.mock.method(Date, 'now', () => now)
  const { history, calls } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(null)
    assert.equal(params.get('status'), 'open')
    const list = params.get('symbol') === 'BTC' ? [archivedOpen] : [{ ...row('newer-open'), updatedAt: initial }, archivedOpen]
    return Response.json({ list, total: list.length })
  })
  const currentQuery = () => {
    const { params } = calls.findLast(call => call.path.endsWith('/position-groups'))
    return [params.get('status'), Number(params.get('startTime')), Number(params.get('endTime')), params.get('all')]
  }
  const loaded = () => history.positionGroups.value.map(row => row.groupId)
  history.start()
  await settle()
  assert.deepEqual(currentQuery(), ['open', 0, initial, '1'])
  assert.deepEqual(loaded(), ['newer-open', 'older-open'])
  now += 1
  history.symbolInput.value = ' BTC '
  history.search()
  await settle()
  assert.deepEqual(currentQuery(), ['open', 0, now, '1'])
  assert.deepEqual(loaded(), ['older-open'])
  assert.equal(calls.at(-1).params.get('symbol'), 'BTC')
})

test('页面只读取状态和成交，重新查询后丢弃上一次的请求结果', async t => {
  const late = Promise.withResolvers()
  const observedAt = Date.now()
  const { history, calls, tick } = fixture(t, (path, params) => {
    if (path === '/api/monitor/status') return status(observedAt, 123456789)
    assert.equal(path, '/api/monitor/position-groups')
    if (params.get('symbol') !== 'btc') return late.promise
    return Response.json({ list: [row('newer'), row('older')], total: 2 })
  })
  assert.equal(calls.length, 0)
  history.start()
  await settle()
  const statusRead = calls.find(c => c.path.endsWith('/status'))
  assert.deepEqual(history.updatedAtById.value, { '123': 123456789 })
  assert.deepEqual([...statusRead.params], [['portfolioId', '123']])
  assert.equal(statusRead.body, undefined)
  history.symbolInput.value = ' btc '
  history.search()
  await settle()
  assert.equal(calls.at(-1).params.get('symbol'), 'btc')
  history.symbolInput.value = 'ETH'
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

test('盈亏和胜率样本随本地仓位归集更新，标的查询只影响明细', async t => {
  let changedAt = 123456789
  let assets = [{ asset: 'USDT', total: 10, closed: 6, partial: 4 }]
  let closedPositions = [{ portfolioId: '123', wins: 1, withPnl: 1, total: 1 }]
  const { history, calls, tick } = fixture(t, path => {
    if (path === '/api/monitor/status') return status(Date.now(), changedAt)
    assert.equal(path, '/api/monitor/position-groups')
    return Response.json({ list: [row('recent')], total: 1 })
  }, body => {
    assert.deepEqual(body, { portfolioIds: ['123'] })
    return { assets, excludedCloses: 0, closedPositions }
  })
  const pnlReads = () => calls.filter(call => call.path === '/api/monitor/position-pnl').length

  history.start()
  await settle()
  assert.deepEqual(history.positionPnl.value.assets, assets)
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)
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
  assert.equal(pnlReads(), 2)
  assert.deepEqual(history.positionPnl.value.assets, assets)
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)

  closedPositions = [{ portfolioId: '123', wins: 2, withPnl: 3, total: 3 }]
  history.updateManualPosition('123')
  await settle()
  assert.deepEqual(history.positionPnl.value.closedPositions, closedPositions)
  assert.equal(pnlReads(), 3)
})
