import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createApiMiddleware } from './api.js'
import { additionActivityPath, createMonitorApi, manualPositionsPath, openingActivityPath, positionGroupsPath } from './monitor-api.js'

test('opening activity shows filled size and the current cost and P&L of the same position', async t => {
  const now = Date.UTC(2026, 11, 10, 0)
  const start = now - 86_400_000
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now })
  const db = createLocalOrderDb(':memory:')
  const upstream = t.mock.fn(() => { throw Error('offline') })
  const readMarks = t.mock.fn(() => new Map([['SUIUSDT', 3]]))
  const api = createMonitorApi({ orderStore: db, fetchBinance: upstream, fetchOkx: upstream, fetchHyperliquid: upstream,
    readBinanceMarkPrices: readMarks,
    BINANCE_FUTURES_USERS: JSON.stringify([{ id: 'owner', name: 'Owner', token: 'test-token' }]) })
  t.after(async () => { await api.close(); db.close() })

  const binance = '42'
  const okx = 'okx:ABCDEFGHIJKLMNOP'
  const address = '0x' + 'a'.repeat(40)
  const wallet = 'hyperliquid:' + address
  db.monitorWatchlists.replace(undefined, [binance, okx, wallet])
  db.monitorWatchlists.replace('owner', [wallet])
  db.monitorSampler.save({ portfolioId: binance, lastSuccessAt: now })
  const trade = (orderId, orderUpdateTime, side, executedQty, extra = {}) => ({
    symbol: 'SUIUSDT', side, executedQty, orderId, orderUpdateTime, positionSide: 'LONG', avgPrice: 1, ...extra,
  })
  db.observedTrades.record(binance, { startTime: start - 1, endTime: now + 1, rows: [
    trade('old', start - 1, 'BUY', 2),
    trade('old', start + 1, 'BUY', 3), // A later fill in the same opening order.
    trade('add', start + 2, 'BUY', 2),
    trade('close', start + 3, 'SELL', 5),
    trade('reopen', now - 600, 'BUY', 1, { quoteQuantity: 2 }),
    trade('reopen', now - 500, 'BUY', 2, { quoteQuantity: 4 }),
    trade('increase', now - 400, 'BUY', 1, { avgPrice: 3.5 }),
    trade('reduce', now - 350, 'SELL', 1),
    trade('boundary', start, 'BUY', 1, { symbol: 'BTCUSDT' }),
    trade('closed', now - 10, 'SELL', 1, { symbol: 'BTCUSDT' }),
    trade('future', now + 1, 'BUY', 1, { symbol: 'ETHUSDT' }),
  ] })

  const okxState = { portfolioId: okx, current: { lastSuccessAt: now }, closed: { lastSuccessAt: now } }
  const position = { positionId: '1', symbol: 'SUI-USDT-SWAP', direction: 'short', openedAt: now - 700, observedAt: now }
  db.okxLeads.record(okxState, 'current', new Map([['1', position],
    ['3', { ...position, positionId: '3', openedAt: now - 690, quantity: 14.5, openPrice: 0.657, pnl: 0, asset: 'USDT' }],
  ]))
  db.okxLeads.record(okxState, 'closed', new Map([
    ['1', { ...position, closedAt: now - 50 }],
    ['2', { ...position, positionId: '2', openedAt: start - 1, closedAt: now - 40 }],
  ]))

  const fill = (id, time, side, before, quantity, orderId = id) => ({
    id, symbol: 'SUI', time, side, orderId, start: before, quantity, price: 0.60037, notional: quantity * 0.60037,
  })
  const reversal = fill('flip', now - 300, 'A', 186.9, 800)
  db.hyperliquid.claim('test-owner', now, now + 1_000)
  const walletState = { fillsAt: now, cappedAt: now - 1, positionsAt: now,
    positions: [{ symbol: 'SUI', side: 'SHORT', size: 900, entryPrice: 0.60812, pnl: -5.82632 }] }
  db.hyperliquid.record('test-owner', address, walletState, [
    reversal, reversal,
    fill('add', now - 290, 'A', -613.1, 10),
    fill('close', now - 280, 'B', -623.1, 623.1),
    fill('reopen', now - 270, 'A', 0, 800),
    fill('partial', now - 260, 'A', -800, 200, 'reopen'),
    fill('increase', now - 250, 'A', -1_000, 10),
    fill('reduce', now - 240, 'B', -1_010, 110),
    fill('past', start - 1, 'B', 0, 1),
    fill('future', now + 1, 'B', 0, 1),
  ], now)

  const url = 'http://localhost' + openingActivityPath
  const response = await api.handle(new Request(url))
  assert.equal(response.status, 200)
  const { startTime, endTime, portfolios, events } = await response.json()
  assert.equal(startTime, start)
  assert.equal(endTime, now)
  assert.deepEqual(portfolios.map(row => [row.source, row.incomplete]), [['binance', false], ['okx', false], ['hyperliquid', true]])
  assert.deepEqual(events.map(({ source, underlying, side, time }) => [source, underlying, side, time]), [
    ['binance', 'BTC', 'LONG', start],
    ['binance', 'SUI', 'LONG', now - 600],
    ['okx', 'SUI', 'SHORT', now - 700],
    ['okx', 'SUI', 'SHORT', now - 690],
    ['hyperliquid', 'SUI', 'SHORT', now - 270],
    ['hyperliquid', 'SUI', 'SHORT', now - 300],
  ])
  assert.deepEqual(events.map(({ closed, quantity, quantityUnit, notional, notionalAsset, holding }) => [
    closed, quantity, quantityUnit, notional == null ? null : Number(notional.toFixed(8)), notionalAsset,
    holding && [holding.quantity, holding.entryPrice, holding.priceAsset, holding.pnl, holding.pnlAsset],
  ]), [
    [true, 1, 'BTC', 1, 'USDT', null],
    [false, 2, 'SUI', 4, 'USDT', [2, 2.5, 'USDT', 1, 'USDT']],
    [true, null, '张', null, '', null],
    [false, null, '张', null, '', [14.5, 0.657, 'USDT', 0, 'USDT']],
    [false, 1_000, 'SUI', 600.37, 'USDC', [900, 0.60812, 'USD', -5.82632, 'USDC']],
    [true, 613.1, 'SUI', 368.086847, 'USDC', null],
  ])
  assert.deepEqual(readMarks.mock.calls[0].arguments, [['SUIUSDT']])
  assert.equal(readMarks.mock.callCount(), 1)
  readMarks.mock.mockImplementation(() => { throw Error('no mark price') })
  const noMark = await (await api.handle(new Request(url))).json()
  assert.deepEqual(noMark.events[1].holding, {
    quantity: 2, entryPrice: 2.5, priceAsset: 'USDT', pnl: null, pnlAsset: 'USDT', sampledAt: now,
  })

  // An older snapshot with the same size cannot prove the current position is the one just opened.
  db.hyperliquid.record('test-owner', address, { ...walletState, positionsAt: now - 1_000 }, [], now)
  const scoped = await api.handle(new Request(url, { headers: { Authorization: 'Bearer test-token' } }))
  assert.equal(scoped.status, 200)
  assert.deepEqual((await scoped.json()).events.map(row => [row.portfolioId, row.holding]), [[wallet, null], [wallet, null]])
  assert.equal((await api.handle(new Request(url, { method: 'POST' }))).status, 405)
  assert.equal(upstream.mock.callCount(), 0)
})

test('24-hour position adjustments combine split orders, include reduction-only activity, and scope fill details', async t => {
  const now = Date.UTC(2026, 11, 10, 8)
  const hour = 3_600_000
  const minute = 60_000
  const start = now - 24 * hour
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now })
  const db = createLocalOrderDb(':memory:')
  const upstream = t.mock.fn(() => { throw Error('offline') })
  const api = createMonitorApi({ orderStore: db, fetchBinance: upstream, fetchOkx: upstream, fetchHyperliquid: upstream,
    BINANCE_FUTURES_USERS: JSON.stringify([{ id: 'owner', name: 'Owner', token: 'test-token' }]) })
  t.after(async () => { await api.close(); db.close() })

  const address = '0x' + 'a'.repeat(40)
  const wallet = 'hyperliquid:' + address
  const secondAddress = '0x' + 'b'.repeat(40)
  const secondWallet = 'hyperliquid:' + secondAddress
  const unsynced = 'hyperliquid:0x' + 'c'.repeat(40)
  db.monitorWatchlists.replace(undefined, ['42', wallet, secondWallet, unsynced])
  db.monitorWatchlists.replace('owner', [unsynced])
  db.hyperliquid.claim('test-owner', now, now + 1_000)

  const fill = (trade, time, side, start, quantity, order = trade) => ({
    id: `BTC:${trade}:${side}`, tradeId: String(trade), symbol: 'BTC', time, side, start, quantity,
    orderId: order == null ? undefined : String(order), price: 10, notional: 10 * quantity,
  })
  const add = fill(3, start, 'B', 15, 2)
  const current = { symbol: 'BTC', side: 'SHORT', size: 12, notional: 132, entryPrice: 10.5, pnl: -6 }
  db.hyperliquid.record('test-owner', address, { fillsAt: now, positionsAt: now, positions: [current] }, [
    fill(1, start - 1, 'B', 0, 10),
    fill(2, start, 'B', 10, 5, 1),
    add, add,
    fill(4, start + 4 * hour, 'B', 17, 3, 3),
    fill(5, start + 5 * hour, 'A', 20, 4),
    fill(6, start + 8 * hour, 'B', 16, 1),
    fill(7, start + 10 * hour, 'B', 17, 2),
    fill(8, now - 10 * minute, 'B', 19, 1, null),
    fill(9, now - 9 * minute, 'A', 20, 5),
    fill(10, now - 6 * minute, 'A', 15, 20),
    fill(11, now - 5 * minute, 'A', -5, 1, 10),
    fill(12, now - 4 * minute, 'A', -6, 3),
    fill(13, now - 3 * minute, 'B', -9, 2),
    fill(14, now - 2 * minute, 'B', -7, 7),
    fill(15, now - minute, 'A', 0, 12),
    fill(16, now + 1, 'B', -12, 1),
  ], now)
  db.hyperliquid.record('test-owner', secondAddress, { fillsAt: now, positionsAt: now, positions: [] }, [
    fill(21, now - 6 * hour, 'A', 20, 3),
    fill(22, now - 3 * hour, 'A', 17, 3),
    fill(23, now - hour, 'A', 14, 14),
  ], now)

  const url = 'http://localhost' + additionActivityPath
  const response = await api.handle(new Request(url))
  assert.equal(response.status, 200)
  const { startTime, endTime, portfolios, events } = await response.json()
  assert.equal(startTime, start)
  assert.equal(endTime, now)
  assert.deepEqual(portfolios.map(({ id, source, incomplete }) => [id, source, incomplete]), [
    [wallet, 'hyperliquid', false], [secondWallet, 'hyperliquid', false], [unsynced, 'hyperliquid', true],
  ])
  const metric = (orderCount, quantity, endedAt, fillCount = orderCount, fillsWithoutOrderId = 0) =>
    ({ orderCount, fillCount, quantity, endedAt, notional: quantity * 10, notionalUsdc: quantity * 10, fillsWithoutOrderId })
  const [short, long, reductionOnly] = events
  assert.deepEqual(events.map(({ portfolioId, id, startedAt, endedAt, added, reduced }) =>
    [portfolioId, id, startedAt, endedAt, added, reduced]), [
    [wallet, 'BTC:SHORT', now - 4 * minute, now - 2 * minute, metric(1, 3, now - 4 * minute), metric(2, 9, now - 2 * minute)],
    [wallet, 'BTC:LONG', start, now - 6 * minute, metric(3, 9, now - 10 * minute, 5, 1), metric(3, 24, now - 6 * minute)],
    [secondWallet, 'BTC:LONG', now - 6 * hour, now - hour, null, metric(3, 20, now - hour)],
  ])
  for (const event of events) {
    assert.equal(event.underlying, 'BTC')
    assert.equal(event.quantityUnit, 'BTC')
    assert.equal(event.notionalAsset, 'USDC')
    assert.ok(!Object.hasOwn(event, 'fills'))
  }
  assert.deepEqual(short.currentPosition, { state: 'open', side: 'SHORT', quantity: 12, notional: 132,
    entryPrice: 10.5, priceAsset: 'USD', pnl: -6, pnlAsset: 'USDC', sampledAt: now })
  assert.deepEqual(long.currentPosition, short.currentPosition)
  assert.deepEqual(reductionOnly.currentPosition, { state: 'flat', sampledAt: now })

  const detailsUrl = event => url + '?' + new URLSearchParams({ portfolioId: event.portfolioId, eventId: event.id })
  const detail = await api.handle(new Request(detailsUrl(long)))
  assert.equal(detail.status, 200)
  assert.deepEqual((await detail.json()).fills.map(({ orderId, action, quantity, notional }) =>
    [orderId, action, quantity, notional]), [
    ['3', 'add', 2, 20], ['3', 'add', 3, 30], ['5', 'reduce', 4, 40], ['6', 'add', 1, 10], ['7', 'add', 2, 20],
    [null, 'add', 1, 10], ['9', 'reduce', 5, 50], ['10', 'close', 15, 150],
  ])
  const shortDetail = await api.handle(new Request(detailsUrl(short)))
  assert.deepEqual((await shortDetail.json()).fills.map(({ action, quantity }) => [action, quantity]), [
    ['add', 3], ['reduce', 2], ['close', 7],
  ])
  const reductionDetail = await api.handle(new Request(detailsUrl(reductionOnly)))
  assert.deepEqual((await reductionDetail.json()).fills.map(({ action }) => action), ['reduce', 'reduce', 'close'])
  const asOf = time => api.handle(new Request(detailsUrl(long) + '&endTime=' + time))
  assert.equal((await asOf(now + 1)).status, 400)
  assert.equal((await asOf(now - hour - 1)).status, 400)
  t.mock.timers.tick(1)
  assert.equal((await (await asOf(endTime)).json()).fills.length, 8)
  assert.equal((await (await api.handle(new Request(detailsUrl(long)))).json()).fills.length, 7)
  t.mock.timers.setTime(now)
  const authorized = { headers: { Authorization: 'Bearer test-token' } }
  assert.deepEqual((await (await api.handle(new Request(url, authorized))).json()).events, [])
  assert.equal((await api.handle(new Request(detailsUrl(long), authorized))).status, 404)
  assert.equal((await api.handle(new Request(url, { method: 'POST' }))).status, 405)
  db.hyperliquid.record('test-owner', address, { fillsAt: now, positionsAt: now,
    positions: [{ ...current, entryPrice: undefined, pnl: 0 }] }, [], now)
  const withoutEntry = await (await api.handle(new Request(url))).json()
  assert.equal(withoutEntry.events[0].currentPosition.entryPrice, null)
  assert.equal(withoutEntry.events[0].currentPosition.pnl, 0)
  db.hyperliquid.record('test-owner', address, { fillsAt: now, positionsAt: now, positions: [] }, [], now)
  const flat = await (await api.handle(new Request(url))).json()
  assert.deepEqual(flat.events[0].currentPosition, { state: 'flat', sampledAt: now })
  db.hyperliquid.record('test-owner', address, { fillsAt: now, positionsAt: now - 90_000, positions: [current] }, [], now)
  const newerFill = await (await api.handle(new Request(url))).json()
  assert.ok(newerFill.events.filter(event => event.portfolioId === wallet).every(event => event.currentPosition.state === 'unavailable'))
  db.hyperliquid.record('test-owner', address, { fillsAt: now, positionsAt: now - hour, positions: [current] }, [], now)
  const stale = await (await api.handle(new Request(url))).json()
  assert.ok(stale.events.filter(event => event.portfolioId === wallet).every(event => event.currentPosition.state === 'unavailable'))
  assert.equal(upstream.mock.callCount(), 0)
})

test('legacy watchlist names migrate in place and saved order and notes survive reopening SQLite', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const directory = await mkdtemp(join(tmpdir(), 'bn-watchlist-notes-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = join(directory, 'orders.sqlite')
  const first = '123456'
  const second = 'okx:ABCDEFGHIJKLMNOP'
  const wallet = 'hyperliquid:0x' + 'a'.repeat(40)
  const old = new DatabaseSync(filename)
  old.exec('CREATE TABLE monitor_watchlists (owner_id TEXT PRIMARY KEY, portfolio_ids TEXT NOT NULL)')
  const insert = old.prepare('INSERT INTO monitor_watchlists VALUES (?, ?)')
  insert.run('guest', JSON.stringify([first, second]))
  insert.run('account-fixture', JSON.stringify([first]))
  old.close()

  const path = 'http://localhost/api/monitor/watchlist'
  async function run(check) {
    const db = createLocalOrderDb(filename)
    const api = createMonitorApi({ orderStore: db })
    const call = (method, data) => api.handle(new Request(path + (method === 'GET' ? '?scope=all' : ''), {
      method, ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
    }))
    try { await check(call, db.monitorWatchlists) } finally { await api.close(); db.close() }
  }

  await run(async call => {
    const original = await (await call('GET')).json()
    assert.deepEqual(original.portfolioIds, [first, second])
    assert.deepEqual(original.portfolioNames, {})
    assert.deepEqual(original.portfolioMailModes, { [first]: 'all', [second]: 'all' })
    const migrated = await (await call('PATCH', { portfolioNames: { [second]: '旧备注', 987: '其他组合' } })).json()
    assert.deepEqual(migrated.portfolioIds, [first, second])
    assert.deepEqual(migrated.portfolioNames, { [second]: '旧备注' })
    assert.equal((await call('PUT', { exchange: 'all', portfolioIds: [second, first], portfolioNames: { 987: '无效归属' } })).status, 400)
    assert.equal((await call('PUT', { exchange: 'all', portfolioIds: [second, first], portfolioMailModes: { [wallet]: 'all' } })).status, 400)
    assert.equal((await call('PUT', { exchange: 'all', portfolioIds: [second, first], portfolioMailModes: { [second]: 'invalid' } })).status, 400)
    const saved = await (await call('PUT', { exchange: 'all', portfolioIds: [second, first, wallet],
      portfolioNames: { [first]: '  长线监控  ', [second]: '' }, portfolioMailModes: { [second]: 'open-close' } })).json()
    assert.deepEqual(saved.portfolioIds, [second, first, wallet])
    assert.deepEqual(saved.portfolioNames, { [first]: '长线监控', [second]: '' })
    assert.deepEqual(saved.portfolioMailModes, { [first]: 'all', [second]: 'open-close', [wallet]: 'open-close' })
  })
  await run(async (call, store) => {
    await call('PATCH', { portfolioNames: { [first]: '旧浏览器的名称', [second]: '已清除的旧备注' } })
    const reopened = await (await call('GET')).json()
    assert.deepEqual(reopened.portfolioIds, [second, first, wallet])
    assert.deepEqual(reopened.portfolioNames, { [first]: '长线监控', [second]: '' })
    assert.deepEqual(reopened.portfolioMailModes, { [first]: 'all', [second]: 'open-close', [wallet]: 'open-close' })
    assert.deepEqual(store.getRecord('account-fixture'), { portfolioIds: [first], portfolioNames: {}, portfolioMailModes: { [first]: 'all' } })
  })
})

test('offline HTTP date queries and older pages survive a restart without starting any Binance traffic', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const directory = await mkdtemp(join(tmpdir(), 'bn-observed-http-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databaseFile = join(directory, 'journal.sqlite')
  const id = '1001'
  const db = createLocalOrderDb(databaseFile)
  try {
    const rows = [9, 10, 11].map(time => ({ symbol: 'BTCUSDT', side: time === 11 ? 'SELL' : 'BUY', positionSide: 'LONG', executedQty: 1,
      orderId: String(time), orderUpdateTime: time, avgPrice: 42, totalPnl: time === 11 ? 3 : null }))
    rows.push(
      { ...rows[1], symbol: 'BTCUSD_250926', orderUpdateTime: 12 },
      { ...rows[1], symbol: 'ETHUSDT', orderUpdateTime: 13 },
    )
    db.observedTrades.record(id, { startTime: 10, endTime: 13, rows })
    db.observedTrades.record('1002', { startTime: 10, endTime: 13,
      rows: [{ ...rows[1], orderUpdateTime: 12 }, { ...rows[2], orderUpdateTime: 13, totalPnl: -1 }] })
  } finally { db.close() }
  const localFetch = globalThis.fetch
  const upstream = t.mock.method(globalThis, 'fetch', () => { throw Error('offline') })
  const api = createApiMiddleware({ env: { NO_PROXY: '*' }, databaseFile })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = 'http://127.0.0.1:' + server.address().port + '/api/'
    const tradesPath = 'monitor/trades?portfolioId=' + id + '&startTime=0'
    const path = tradesPath + '&endTime=11&pageSize=1'
    const first = await (await localFetch(base + path)).json()
    assert.equal(first.total, 2)
    assert.deepEqual(first.list.map(row => row.orderUpdateTime), [11])
    const second = await (await localFetch(base + path + '&cursor=' + first.cursor)).json()
    assert.deepEqual(second.list.map(row => row.orderUpdateTime), [10])
    assert.equal(second.cursor, undefined)
    const empty = await (await localFetch(base + 'monitor/trades?portfolioId=' + id + '&startTime=0&endTime=9')).json()
    assert.deepEqual(empty, { list: [], total: 0 })
    assert.equal((await localFetch(base + path + '&cursor=bad')).status, 400)

    const symbolPath = base + tradesPath + '&endTime=13&pageSize=1&symbol='
    const matching = await (await localFetch(symbolPath + '%20btcusdt%20')).json()
    assert.equal(matching.total, 2)
    assert.deepEqual(matching.list.map(row => row.orderUpdateTime), [11])
    const older = await (await localFetch(symbolPath + 'BTCUSDT&cursor=' + matching.cursor)).json()
    assert.equal(older.cursor, undefined)
    assert.deepEqual(older.list.map(row => row.orderUpdateTime), [10])
    assert.equal((await localFetch(symbolPath + 'btc&cursor=' + matching.cursor)).status, 400)
    const partial = await (await localFetch(symbolPath + 'btc')).json()
    assert.equal(partial.total, 3)
    assert.deepEqual(partial.list.map(row => row.symbol), ['BTCUSD_250926'])
    const literal = await (await localFetch(symbolPath + '_')).json()
    assert.deepEqual(literal.list.map(row => row.symbol), ['BTCUSD_250926'])
    assert.deepEqual(await (await localFetch(symbolPath + 'SOL')).json(), { list: [], total: 0 })

    const positions = await (await localFetch(base + 'monitor/positions?portfolioId=' + id)).json()
    assert.equal(positions.rows[0].closingPnl, 3)
    const groupPath = base + `monitor/position-groups?portfolioId=${id}&startTime=10&endTime=13`
    const groups = await (await localFetch(groupPath)).json()
    assert.deepEqual(groups.list.map(row => [row.symbol, row.status]),
      [['ETHUSDT', 'open'], ['BTCUSD_250926', 'open'], ['BTCUSDT', 'closed']])
    const openPage = await (await localFetch(groupPath + '&status=open&pageSize=1')).json()
    assert.equal(openPage.total, 2)
    assert.deepEqual(openPage.list.map(row => row.symbol), ['ETHUSDT'])
    const openNext = await (await localFetch(groupPath + '&status=open&pageSize=1&cursor=' + openPage.cursor)).json()
    assert.deepEqual(openNext.list.map(row => row.symbol), ['BTCUSD_250926'])
    const closedPage = await (await localFetch(groupPath + '&status=closed&pageSize=1')).json()
    assert.deepEqual(closedPage.list.map(row => row.symbol), ['BTCUSDT'])
    assert.equal((await localFetch(groupPath + '&status=closed&pageSize=1&cursor=' + openPage.cursor)).status, 400)
    assert.equal((await localFetch(groupPath + '&status=other')).status, 400)
    const combined = (portfolioIds, pageNumber) => localFetch(base + 'monitor/positions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds, pageNumber, pageSize: 1 }),
    })
    const combinedFirst = await (await combined([id, '1002', id], 1)).json()
    const combinedSecond = await (await combined([id, '1002', id], 2)).json()
    assert.equal(combinedFirst.total, 2)
    assert.deepEqual([...combinedFirst.rows, ...combinedSecond.rows].map(row => [row.portfolioId, row.closed]),
      [['1002', 13], [id, 11]])
    assert.equal((await combined([], 1)).status, 400)
    const summary = portfolioIds => localFetch(base + 'monitor/position-pnl', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds }),
    })
    assert.deepEqual(await (await summary([id, '1002', id, '1003'])).json(), {
      assets: [{ asset: 'USDT', total: 2, closed: 2, partial: null }], excludedCloses: 0,
      closedPositions: [
        { portfolioId: id, wins: 1, withPnl: 1, total: 1 },
        { portfolioId: '1002', wins: 0, withPnl: 1, total: 1 },
        { portfolioId: '1003', wins: 0, withPnl: 0, total: 0 },
      ],
    })
    assert.equal((await summary(['invalid'])).status, 400)
    assert.equal((await localFetch(base + 'binance/portfolio-performance?portfolioId=' + id)).status, 404)
    // Cached versions of the monitor also read from the local store.
    for (const [route, query, size] of [
      ['latest-records', { startTime: 0, endTime: 13 }, 4], ['position-history', { pageNumber: 1 }, 1],
    ]) {
      const old = await localFetch(base + 'binance/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ portfolioId: id, pageSize: 10, ...query }) })
      assert.equal((await old.json()).data.list.length, size)
    }
    assert.equal(upstream.mock.callCount(), 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await api.close()
  }
})

test('monitor groups keep earlier openings and intermediate closes in the same detail timeline', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const fill = (time, side, executedQty, avgPrice, totalPnl = null, symbol = 'ANTUSDT') =>
    ({ symbol, side, positionSide: 'SHORT', executedQty, avgPrice, totalPnl, orderUpdateTime: time })
  const store = db.observedPositions
  const save = rows => db.observedTrades.record('42', { startTime: 0, endTime: 50, rows })
  save([fill(1, 'SELL', 1, 8), fill(2, 'BUY', 1, 6, 2), fill(3, 'SELL', 4, 10),
    fill(4, 'BUY', 2, 9, 2), fill(9, 'SELL', 2, 13), fill(10, 'SELL', 1, 2, null, 'BTCUSDT')])
  const query = { portfolioId: '42', startTime: 8, endTime: 10, pageSize: 1 }
  const first = store.monitorPage(query)
  const second = store.monitorPage({ ...query, cursor: first.cursor })
  const [ant] = second.list
  assert.deepEqual(first.list.map(row => row.symbol), ['BTCUSDT'])
  assert.equal(first.total, 2)
  assert.equal(second.cursor, undefined)
  assert.deepEqual([ant.openedAt, ant.lastOpenedAt, ant.avgOpenPrice, ant.openedVolume, ant.closedVolume, ant.remaining, ant.closingPnl],
    [3, 9, 11, 6, 2, 4, 2])

  save([fill(11, 'BUY', 4, 9, 8), fill(12, 'SELL', 5, 14)])
  const details = store.monitorDetails('42', ant.groupId, ant.revision, 1, 10)
  assert.deepEqual(details.rows.map(trade => [trade.orderUpdateTime, trade.side]), [[3, 'SELL'], [4, 'BUY'], [9, 'SELL']])
  const [closed] = store.monitorPage({ ...query, symbol: 'ANT' }).list
  assert.deepEqual([closed.groupId, closed.status, closed.remaining, closed.closedVolume, closed.updatedAt],
    [ant.groupId, 'closed', 0, 6, 9])
  const timeline = store.monitorDetails('42', closed.groupId, closed.revision, 1, 10)
  assert.deepEqual(timeline.rows.map(trade => trade.orderUpdateTime), [3, 4, 9, 11])
  const reopened = store.monitorPage({ ...query, startTime: 11, endTime: 12, pageSize: 2, symbol: 'ANT' }).list
  assert.deepEqual(reopened.map(row => [row.status, row.remaining]), [['open', 5], ['closed', 0]])
  assert.equal(store.page('42', 1, 10).total, 2)
})

test('manual archive moves unmatched closes once, preserves disclosure, and supports undo', async t => {
  const db = createLocalOrderDb(':memory:')
  const api = createMonitorApi({ orderStore: db, fetchBinance: () => { throw Error('offline') } })
  t.after(() => { api.close(); db.close() })
  const save = (rows) => db.observedTrades.record('42', { startTime: 0, endTime: 50, rows })
  const fill = (orderUpdateTime, side, executedQty, avgPrice, totalPnl = null) =>
    ({ symbol: 'MUUSDT', positionSide: 'LONG', side, executedQty, avgPrice, totalPnl, orderUpdateTime })
  const [opening, reduce, close] = save([fill(2, 'BUY', 4, 10), fill(3, 'SELL', 3, 12, 6), fill(4, 'SELL', 2, 13)])
  const request = (path, method = 'GET', input) => api.handle(new Request('http://localhost' + path, {
    method, ...(input && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
  }))
  const path = positionGroupsPath + '?portfolioId=42&startTime=0&endTime=50'
  const list = async () => (await (await request(path)).json()).list
  const create = tradeIds => request(manualPositionsPath, 'POST', { portfolioId: '42', tradeIds })
  assert.equal((await list())[0].status, 'unmatched')
  assert.deepEqual((await (await request(path + '&status=open')).json()).list, [])
  assert.equal((await (await request(path + '&status=unmatched')).json()).total, 1)
  assert.equal((await create([opening.observedId, close.observedId])).status, 400)

  const ids = [reduce.observedId, close.observedId]
  const position = await (await create(ids)).json()
  assert.match(position.positionId, /^manual-/)
  assert.deepEqual(await (await create(ids.toReversed())).json(), position)
  assert.equal((await create([reduce.observedId])).status, 409)
  assert.deepEqual(await list(), [])
  const page = () => db.observedPositions.page('42', 1, 10)
  const [manual] = page().rows
  assert.deepEqual([manual.manual, manual.avgCost, manual.avgClosePrice, manual.closedVolume, manual.closingPnl, manual.disclosedPnl],
    [true, null, 12.4, 5, null, 6])
  assert.deepEqual(db.observedPositions.summary(['42']), {
    assets: [{ asset: 'USDT', total: 6, closed: 6, partial: null }], excludedCloses: 0,
    closedPositions: [{ portfolioId: '42', wins: 0, withPnl: 0, total: 1 }],
  })

  const undo = () => request(manualPositionsPath, 'DELETE', { portfolioId: '42', positionId: position.positionId })
  assert.equal((await undo()).status, 200)
  assert.equal(page().total, 0)
  assert.deepEqual(db.observedPositions.summary(['42']).closedPositions, [{ portfolioId: '42', wins: 0, withPnl: 0, total: 0 }])
  assert.equal((await list())[0].status, 'unmatched')
  assert.equal((await create(ids)).status, 200)
  save([fill(1, 'BUY', 1, 9)])
  assert.equal(page().total, 1)
  assert.deepEqual(await list(), [])
  assert.equal((await undo()).status, 200)
  assert.deepEqual((await list()).map(row => [row.status, row.remaining]), [['closed', 0]])
  assert.equal(page().rows[0].avgCost, 9.8)
  assert.equal((await create(ids)).status, 409)
})

test('saved watchlists restart public collection with no connected page', async t => {
  const epoch = 1_800_000_000_000
  const id = '1042'
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch })
  const directory = await mkdtemp(join(tmpdir(), 'bn-background-monitor-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databaseFile = join(directory, 'journal.sqlite')
  const localFetch = globalThis.fetch.bind(globalThis)
  const times = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url.hostname, 'www.binance.com')
    const { portfolioId, endTime } = JSON.parse(init.body)
    assert.equal(portfolioId, id)
    times.push(endTime)
    return Response.json({ code: '000000', data: { total: 1, list: [{ symbol: 'BTCUSDT', side: 'BUY',
      positionSide: 'LONG', executedQty: '1', avgPrice: '42', orderId: String(endTime), orderUpdateTime: endTime }] } })
  })
  async function run(check) {
    const api = createApiMiddleware({ env: { NO_PROXY: '*' }, databaseFile })
    const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + server.address().port + '/api/'
    try { await check((path, options) => localFetch(base + path, options)) }
    finally { await new Promise(resolve => server.close(resolve)); await api.close() }
  }

  await run(async call => {
    const update = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ portfolioIds: [id, id] }) }
    assert.equal((await call('monitor/watchlist', { ...update, headers: { ...update.headers, Authorization: 'Bearer bad' } })).status, 401)
    assert.equal((await call('monitor/watchlist', update)).status, 204)
    assert.deepEqual(times, [])
  })

  await run(async call => {
    t.mock.timers.tick(1000)
    await setImmediate()
    assert.deepEqual(times, [epoch + 1000])
    t.mock.timers.tick(5000)
    await setImmediate()
    assert.deepEqual(times, [epoch + 1000, epoch + 6000])
    assert.deepEqual(await (await call('monitor/watchlist')).json(), { portfolioIds: [id] })
    const status = await (await call('monitor/status?portfolioId=' + id + '&portfolioId=999')).json()
    assert.deepEqual(status.portfolios.map(portfolio => portfolio.portfolioId), [id])
    const archive = await (await call(`monitor/trades?portfolioId=${id}&startTime=${epoch}&endTime=${epoch + 6000}`)).json()
    assert.deepEqual(archive.list.map(trade => trade.orderUpdateTime), times.toReversed())
    assert.equal(times.length, 2)
    assert.equal((await call('monitor/observe', { method: 'POST' })).status, 404)
  })
})

test('closed positions sum actual fills only when the observed balance returns to zero', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const save = (portfolioId, rows) => db.observedTrades.record(portfolioId, { startTime: 0, endTime: 30, rows })
  const fill = (time, side, qty, price, pnl, overrides = {}) => ({ symbol: 'BTCUSDT', quoteAsset: 'USDT',
    orderId: String(time), positionSide: 'LONG', side, orderUpdateTime: time, executedQty: qty,
    avgPrice: price, totalPnl: pnl, ...overrides })
  const page = (number = 1) => db.observedPositions.page('42', number, 1)
  const firstReduce = fill(6, 'SELL', '0.1', 30, 1)
  save('42', [
    fill(1, 'SELL', '0.1', 9, 1), // A close without a recorded opening.
    fill(2, 'BUY', '0.1', 10, null),
    fill(3, 'SELL', '0.1', 50, null, { positionSide: 'SHORT' }),
    fill(4, 'BUY', '0.2', 25, null),
    firstReduce,
  ])
  save('43', [fill(7, 'SELL', '0.2', 60, 2)])
  assert.equal(page().total, 0)

  save('42', [firstReduce, { ...firstReduce, orderUpdateTime: 7, totalPnl: 2 }, fill(8, 'SELL', '0.2', 45, -2)])
  const result = page()
  assert.equal(result.total, 1)
  const [long] = result.rows
  assert.deepEqual({ ...long, positionId: undefined }, { positionId: undefined, symbol: 'BTCUSDT', side: 'Long',
    asset: 'USDT', opened: 2, closed: 8, avgCost: 20, avgClosePrice: 40, closedVolume: 0.3, closingPnl: 0, roi: null })

  save('42', [
    fill(9, 'BUY', '0.05', 42, 1, { positionSide: 'SHORT' }),
    fill(10, 'BUY', '0.05', 38, null, { positionSide: 'SHORT' }),
    fill(11, 'BUY', '0.1', 10, null),
    fill(12, 'SELL', '0.2', 20, 1),
  ])
  assert.equal(page().total, 2)
  assert.deepEqual(page().rows.map(row => [row.side, row.avgClosePrice, row.closingPnl]), [['Short', 40, null]])
  assert.deepEqual(page(2).rows, [long])
  assert.deepEqual(db.observedPositions.summary(['42']).closedPositions, [{ portfolioId: '42', wins: 0, withPnl: 1, total: 2 }])
})

test('a previously archived close can be grouped after its opening arrives in an older page', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const position = { symbol: '牛来USDT', positionSide: 'LONG', executedQty: 480192 }
  const closed = { ...position, side: 'SELL', orderUpdateTime: 20, avgPrice: 0.0457336, totalPnl: 1901.34684871 }
  const opened = { ...position, side: 'BUY', orderUpdateTime: 10, avgPrice: 0.0417741 }
  db.observedTrades.record('42', { startTime: 10, endTime: 20, rows: [closed] })
  assert.equal(db.observedPositions.page('42', 1, 10).total, 0)
  assert.deepEqual(db.observedPositions.summary(['42']), {
    assets: [], excludedCloses: 1, closedPositions: [{ portfolioId: '42', wins: 0, withPnl: 0, total: 0 }],
  })
  db.observedTrades.record('42', { startTime: 10, endTime: 20, rows: [opened, closed] })
  const { total, rows } = db.observedPositions.page('42', 1, 10)
  assert.equal(total, 1)
  assert.equal(rows[0].closedVolume, 480192)
  assert.equal(rows[0].closingPnl, 1901.34684871)
  assert.deepEqual(db.observedPositions.summary(['42']), {
    assets: [{ asset: 'USDT', total: 1901.34684871, closed: 1901.34684871, partial: null }], excludedCloses: 0,
    closedPositions: [{ portfolioId: '42', wins: 1, withPnl: 1, total: 1 }],
  })
})

test('legacy trades seed durable closed position snapshots on the next startup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-position-snapshots-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = join(directory, 'orders.sqlite')
  const portfolioId = '42'
  const opening = { orderId: '1', symbol: 'BTCUSDT', side: 'BUY', positionSide: 'LONG',
    orderUpdateTime: 10, executedQty: 1, avgPrice: 100, quoteAsset: 'USDT' }
  const closing = { ...opening, orderId: '2', side: 'SELL', orderUpdateTime: 20, avgPrice: 101, totalPnl: 1 }
  const original = createLocalOrderDb(filename)
  original.observedTrades.record(portfolioId, { startTime: 0, endTime: 30, rows: [opening, closing] })
  original.close()
  const legacy = new DatabaseSync(filename)
  legacy.exec('DROP TABLE observed_position_snapshots')
  legacy.close()

  const restored = createLocalOrderDb(filename)
  try {
    const readSnapshot = () => {
      const reader = new DatabaseSync(filename, { readOnly: true })
      try {
        return reader.prepare('SELECT closed_rows, wins FROM observed_position_snapshots WHERE portfolio_id=?').get(portfolioId)
      } finally { reader.close() }
    }
    assert.equal(JSON.parse(readSnapshot().closed_rows)[0].closingPnl, 1)
    assert.equal(restored.observedPositions.page(portfolioId, 1, 10).total, 1)
    restored.observedTrades.record(portfolioId, { startTime: 0, endTime: 30, rows: [{ ...closing, totalPnl: 0 }] })
    assert.equal(JSON.parse(readSnapshot().closed_rows)[0].closingPnl, 0)
    assert.equal(readSnapshot().wins, 0)
    assert.deepEqual(restored.observedPositions.summary([portfolioId]).closedPositions,
      [{ portfolioId, wins: 0, withPnl: 1, total: 1 }])
  } finally { restored.close() }
})

test('disclosed P&L moves to closed positions once fully closed and keeps currencies and unmatched fills separate', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const save = (id, rows) => db.observedTrades.record(id, { startTime: 0, endTime: 20, rows })
  const fill = (time, side, qty, pnl, overrides = {}) => ({
    orderId: String(time), symbol: 'BTCUSDT', side, positionSide: 'LONG', orderUpdateTime: time,
    executedQty: qty, avgPrice: 42, totalPnl: pnl, ...overrides,
  })
  const eth = { symbol: 'ETHUSDT' }
  const sol = { symbol: 'SOLUSDC', positionSide: 'SHORT' }
  save('42', [
    fill(1, 'BUY', '1', 90),
    fill(2, 'SELL', '0.25', '3.004'),
    fill(3, 'BUY', '1', null, eth),
    fill(4, 'SELL', '0.5', '-2.5', eth),
    fill(5, 'SELL', '0.5', null, eth),
    fill(6, 'BUY', '0.1', null, eth),
    fill(7, 'SELL', '0.2', '50', eth),
  ])
  save('43', [
    fill(1, 'SELL', '2', null, sol),
    fill(2, 'BUY', '2', 0, sol),
    fill(3, 'SELL', '0.25', '99'),
  ])
  const summary = () => db.observedPositions.summary(['42', '43'])
  const usdc = { asset: 'USDC', total: 0, closed: 0, partial: null }
  const solClosed = { portfolioId: '43', wins: 0, withPnl: 1, total: 1 }
  assert.deepEqual(summary(), {
    assets: [usdc, { asset: 'USDT', total: 0.504, closed: -2.5, partial: 3.004 }], excludedCloses: 2,
    closedPositions: [{ portfolioId: '42', wins: 0, withPnl: 0, total: 1 }, solClosed],
  })
  const [ethPosition] = db.observedPositions.page('42', 1, 1).rows
  assert.equal(ethPosition.closingPnl, null)
  assert.equal(ethPosition.disclosedPnl, -2.5)

  const close = fill(8, 'SELL', '0.75', null)
  save('42', [close])
  assert.deepEqual(summary(), {
    assets: [usdc, { asset: 'USDT', total: 0.504, closed: 0.504, partial: null }], excludedCloses: 2,
    closedPositions: [{ portfolioId: '42', wins: 0, withPnl: 0, total: 2 }, solClosed],
  })
  save('42', [{ ...close, totalPnl: '3.004' }])
  assert.deepEqual(summary(), {
    assets: [usdc, { asset: 'USDT', total: 3.508, closed: 3.508, partial: null }], excludedCloses: 2,
    closedPositions: [{ portfolioId: '42', wins: 1, withPnl: 1, total: 2 }, solClosed],
  })
})
