import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { hyperliquidAddress, parseHyperliquidId } from '../shared/lead-portfolios.js'
import { createHyperliquidMonitor } from './hyperliquid-monitor.js'
import { createHyperliquidSource } from './hyperliquid-source.js'
import { hyperliquidWsUrl } from './hyperliquid-stream.js'
import { createMonitorApi } from './monitor-api.js'
import { hyperliquidClosedPositions, hyperliquidPositionPnl } from './hyperliquid-positions.js'
import { openMonitorGroups } from './monitor-positions.js'

const epoch = 1_800_000_000_000
const day = 86_400_000
const binance = '123456789012345678'
const okx = 'okx:' + binance
const address = '0x' + 'a'.repeat(40)
const wallet = 'hyperliquid:' + address
const fill = (tradeId, time, side, start, quantity, pnl, symbol = 'BTC') => ({
  id: symbol + ':' + tradeId + ':' + side, tradeId, side, start, quantity, pnl, symbol, time,
  price: 100, notional: 100 * quantity,
})

test('old Binance and OKX records gain provenance and page together with Hyperliquid records', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch })
  const db = createLocalOrderDb(':memory:')
  db.monitorWatchlists.save(undefined, [binance])
  db.monitorWatchlists.save(undefined, [okx], 'okx')
  const api = createMonitorApi({ orderStore: db })
  t.after(async () => { await api.close(); db.close() })
  const call = async (path, method = 'GET', payload) => {
    const res = await api.handle(new Request('http://localhost/api/monitor/' + path, {
      method, ...(payload && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
    }))
    assert.ok(res.ok, await res.clone().text())
    return res.status === 204 ? undefined : res.json()
  }
  assert.deepEqual((await call('watchlist?scope=all')).sources, [
    { id: binance, source: 'binance' }, { id: okx, source: 'okx' },
  ])
  assert.equal(parseHyperliquidId('https://app.hyperliquid.xyz/explorer/address/0x' + 'A'.repeat(40)), wallet)
  const positions = [{ symbol: 'BTC', side: 'SHORT', size: 2, entryPrice: 100, pnl: 4, observedAt: epoch - 100 }]
  const start = epoch - 120
  db.hyperliquid.claim('fixture', epoch, epoch + 1_000)
  db.hyperliquid.record('fixture', address, { positions, positionsAt: epoch - 100, fillsAt: epoch }, [
    fill('1', start, 'B', 0, 1, 0), fill('2', epoch - 20, 'A', 1, 3, 3),
  ], epoch, epoch + 30_000)
  const ids = [binance, okx, wallet]
  await call('watchlist', 'PUT', { exchange: 'all', portfolioIds: ids })
  await call('watchlist', 'PUT', { portfolioIds: [binance] })
  assert.deepEqual((await call('watchlist?scope=all')).portfolioIds, ids)

  const trade = (time, side, symbol) => ({ symbol, side, positionSide: 'LONG', executedQty: 1, avgPrice: 100,
    totalPnl: side === 'SELL' ? 1 : null, orderUpdateTime: time })
  db.observedTrades.record(binance, { startTime: start, endTime: epoch,
    rows: [trade(start, 'BUY', 'BTCUSDT'), trade(epoch - 30, 'SELL', 'BTCUSDT'), trade(epoch - 40, 'BUY', 'ETHUSDT')] })
  const okxStatus = { portfolioId: okx, current: { lastSuccessAt: epoch }, closed: { lastSuccessAt: epoch } }
  const okxPosition = { positionId: '2', symbol: 'SOL-USDT-SWAP', asset: 'USDT', direction: 'long',
    openPrice: 100, otherPrice: 110, quantity: 1, openedAt: start, closedAt: epoch - 10, observedAt: epoch - 5, pnl: 10 }
  db.okxLeads.record(okxStatus, 'closed', new Map([['2', okxPosition]]))
  db.okxLeads.record(okxStatus, 'current', new Map([['3', { ...okxPosition, positionId: '3', closedAt: null }]]))

  const statuses = await call('status?scope=all&' + new URLSearchParams(ids.map(id => ['portfolioId', id])))
  assert.deepEqual(statuses.portfolios.map(row => row.source), ['binance', 'okx', 'hyperliquid'])
  for (const [index, id] of ids.entries()) {
    const data = await call('position-groups?' + new URLSearchParams({
      portfolioId: id, startTime: '0', endTime: String(epoch), status: 'open',
    }))
    assert.equal(data.list[0].source, statuses.portfolios[index].source)
    if (id === wallet) {
      const { openedAt, lastTradeAt, observedAt } = data.list[0]
      assert.deepEqual([openedAt, lastTradeAt, observedAt], [epoch - 20, epoch - 20, epoch - 100])
    }
  }
  const page = pageNumber => call('positions', 'POST', { portfolioIds: ids, pageNumber, pageSize: 1 })
  const combined = await Promise.all([page(1), page(2), page(3)])
  assert.deepEqual(combined.map(result => [result.total, result.rows[0].source, result.rows[0].closingPnl]),
    [[3, 'okx', 10], [3, 'hyperliquid', 3], [3, 'binance', 1]])
  const full = await call('positions', 'POST', { portfolioIds: [okx, wallet], all: true })
  assert.equal(full.total, 2)
  assert.deepEqual(full.rows.map(row => [row.source, row.observedAt]), [['okx', epoch - 5], ['hyperliquid', epoch]])
  assert.equal(full.pageSize, undefined)
  const pnl = await call('position-pnl', 'POST', { portfolioIds: [...ids, okx, wallet] })
  assert.deepEqual(pnl, {
    assets: [{ asset: 'USDC', total: 3, closed: 3, partial: null }, { asset: 'USDT', total: 11, closed: 11, partial: null }],
    excludedCloses: 0, closedPositions: [{ portfolioId: binance, wins: 1, withPnl: 1, total: 1 }],
  })
})

test('same-millisecond reductions follow signed sizes and stay with the current Hyperliquid position', t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const position = { symbol: 'BTC', side: 'SHORT', size: 2 }
  db.hyperliquid.claim('fixture', epoch, epoch + 1000)
  db.hyperliquid.record('fixture', address, { positionsAt: epoch, positions: [position] }, [
    fill('1', epoch - 90, 'A', 1, 1, 7),
    fill('3', epoch - 60, 'B', -5, 1, 10),
    fill('2', epoch - 60, 'B', -4, 1, 20),
    fill('4', epoch - 30, 'B', -3, 1, 30),
  ], epoch)
  const [row] = openMonitorGroups(db, wallet, 'hyperliquid', '')
  assert.deepEqual([row.openedVolume, row.closedVolume, row.closedVolumePartial, row.closingPnl], [null, 3, true, 60])
  assert.deepEqual(hyperliquidPositionPnl(db.hyperliquid, wallet, epoch).rows.map(row => [row.kind, row.pnl]),
    [['closed', 7], ['partial', 60]])

  db.hyperliquid.record('fixture', address, { positionsAt: epoch, positions: [{ ...position, size: 1 }] }, [], epoch)
  const [unlinked] = openMonitorGroups(db, wallet, 'hyperliquid', '')
  assert.equal(unlinked.closedVolume, undefined)
  assert.equal(unlinked.closingPnl, undefined)
})

test('current Hyperliquid reductions use archived fills beyond the recent limit and disclose a balance gap', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch })
  const db = createLocalOrderDb(':memory:')
  const api = createMonitorApi({ orderStore: db })
  t.after(async () => { await api.close(); db.close() })
  db.hyperliquid.claim('fixture', epoch, epoch + 1_000)
  const positions = [{ symbol: 'BTC', side: 'SHORT', size: 200 }]
  const sample = { positions, positionsAt: epoch, fillsAt: epoch }
  const reductions = Array.from({ length: 105 }, (_, i) =>
    fill(String(10 + i), epoch - 500 + i, 'B', -200 + i, 1, 2))
  const additions = Array.from({ length: 105 }, (_, i) =>
    fill(String(200 + i), epoch - 200 + i, 'A', -95 - i, 1, 0))
  db.hyperliquid.record('fixture', address, sample, [
    fill('1', epoch - 700, 'B', 0, 1, 0),
    fill('2', epoch - 600, 'A', 1, 201, 7),
    ...reductions, ...additions,
    fill('3', epoch - 20, 'B', -2, 1, 50, 'ETH'),
  ], epoch)

  const path = 'http://localhost/api/monitor/hyperliquid/fills?' + new URLSearchParams({ portfolioId: wallet, symbol: 'BTC' })
  const recent = await (await api.handle(new Request(path))).json()
  assert.equal(recent.rows.length, 100)
  assert.ok(recent.rows.every(row => row.side === 'A'))
  const readPosition = () => openMonitorGroups(db, wallet, 'hyperliquid', '')[0]
  const readReductions = async () => {
    const response = await api.handle(new Request(path + '&positionSide=SHORT'))
    assert.equal(response.status, 200)
    return response.json()
  }
  const verified = await readReductions()
  assert.deepEqual(verified.rows.map(row => row.id), [...reductions].reverse().map(row => row.id))
  assert.deepEqual(verified.positionReductions, { closedVolume: 105, closingPnl: 210, missingPnl: false, linked: true, partial: false })
  assert.equal(readPosition().closingPnl, verified.positionReductions.closingPnl)

  db.hyperliquid.record('fixture', address, { ...sample, positions: [{ ...positions[0], size: 155 }] }, [], epoch)
  const unlinked = await readReductions()
  const positionWithGap = readPosition()
  assert.equal(positionWithGap.closedVolume, undefined)
  assert.deepEqual(positionWithGap.unlinkedReductions, { closedVolume: 105, closingPnl: 210, missingPnl: false })
  assert.deepEqual(unlinked.rows, verified.rows)
  assert.deepEqual(unlinked.positionReductions, { ...verified.positionReductions, linked: false })
  assert.equal((await api.handle(new Request(path + '&positionSide=LONG'))).status, 409)
})

test('Hyperliquid polling deduplicates overlap and keeps the last complete snapshot on a perp DEX error', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  let now = epoch
  let broken = false
  const outcome = (tid, startPosition, side, sz, time, closedPnl = '0') =>
    ({ tid, startPosition, side, sz, time, closedPnl, coin: 'xyz:ABC', px: '100', fee: '0.1', feeToken: 'USDC' })
  const initial = outcome('9007199254740993', '0', 'B', '2', epoch - 10)
  const later = outcome('9007199254740994', '2', 'A', '1', epoch + 20_000, '12')
  const end = outcome('9007199254740995', '1', 'A', '2', epoch + 25_000, '15')
  const fetchPublic = async (_url, init) => {
    const request = JSON.parse(init.body)
    switch (request.type) {
      case 'perpDexs': return Response.json([null, { name: 'xyz' }])
      case 'clearinghouseState':
        if (request.dex === 'xyz' && broken) return new Response(null, { status: 503 })
        return Response.json({ assetPositions: request.dex ? [{ position: {
          coin: 'xyz:ABC', szi: '2', entryPx: '100', positionValue: '205', unrealizedPnl: '5',
        } }] : [] })
      case 'userFills': return Response.json([initial])
      case 'userFillsByTime':
        assert.equal(request.startTime, epoch - 30_000)
        return Response.json([end, later, initial])
      default: assert.fail(request.type)
    }
  }
  const monitor = createHyperliquidMonitor({ fetchPublic, now: () => now, getStore: () => db.hyperliquid,
    getPortfolioIds: () => [wallet] })
  t.after(async () => { await monitor.close(); db.close() })
  await monitor.poll()
  assert.equal(db.hyperliquid.status(address).positions[0].markPrice, 102.5)
  assert.equal(db.hyperliquid.status(address).positions[0].observedAt, epoch)
  broken = true
  now += 31_000
  await monitor.poll()
  const state = db.hyperliquid.status(address)
  assert.equal(state.positionsAt, epoch)
  assert.match(state.positionError, /503/)
  assert.equal(state.fillsAt, now)
  assert.deepEqual(db.hyperliquid.fills(address, now).map(row => row.tradeId), [end.tid, later.tid, initial.tid])
  const [closed] = hyperliquidClosedPositions(db.hyperliquid, wallet, now)
  assert.deepEqual([closed.side, closed.opened, closed.closed, closed.closedVolume, closed.closingPnl],
    ['Long', initial.time, end.time, 2, 27])
})

test('the wallet stream stores fills and REST recovers missing fills after reconnect and during a live session', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  let now = epoch
  const rest = []
  const sockets = []
  const rawFill = (tid, time, sz = '1') => ({ tid, time, sz, coin: 'BTC', px: '100', startPosition: '0',
    side: 'B', dir: 'Open Long', closedPnl: '0', fee: '0.1', feeToken: 'USDC' })
  const opening = rawFill('9007199254740993', epoch - 1000)
  const streamed = rawFill('9007199254740994', epoch + 3800)
  const offline = rawFill('9007199254740995', epoch + 18_000)
  const missedWhileLive = rawFill('9007199254740996', epoch + 60_000)
  const initialPositions = [{ position: { coin: 'BTC', szi: '1', entryPx: '100', positionValue: '102', unrealizedPnl: '2' } }]
  const savePoint = epoch - 2000
  db.hyperliquid.claim('fixture', savePoint, epoch + 10_000)
  db.hyperliquid.record('fixture', address, { fillsAt: savePoint }, [], savePoint, 0)
  db.hyperliquid.release('fixture')
  const monitor = createHyperliquidMonitor({
    now: () => now, getStore: () => db.hyperliquid, getPortfolioIds: () => [wallet],
    async openSocket(url) {
      assert.equal(url, hyperliquidWsUrl)
      const sock = { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)) },
        close() { this.readyState = 3 }, drop() { this.close(); this.onclose?.() },
        packet(channel, data) { this.onmessage?.({ data: JSON.stringify({ channel, data: { user: address, ...data } }) }) } }
      sockets.push(sock)
      return sock
    },
    async fetchPublic(_url, options) {
      const body = JSON.parse(options.body)
      rest.push(body)
      assert.equal(body.type, 'userFillsByTime')
      return Response.json([[opening], [streamed, offline], [offline, missedWhileLive]][rest.length - 1])
    },
  })
  t.after(async () => { await monitor.close(); db.close() })
  const flush = () => new Promise(resolve => setTimeout(resolve, 260))
  const snapshot = (socket, fills = [opening], positions = initialPositions) => {
    socket.packet('userFills', { isSnapshot: true, fills })
    socket.packet('allDexsClearinghouseState', { clearinghouseStates: [['', { assetPositions: positions }]] })
  }

  await monitor.poll()
  assert.deepEqual(sockets[0].sent.map(msg => msg.subscription.type), ['allDexsClearinghouseState', 'userFills'])
  assert.equal(rest.length, 0)
  snapshot(sockets[0])
  await flush()
  assert.equal(db.hyperliquid.status(address).positions[0].markPrice, 102)
  assert.equal(db.hyperliquid.status(address).fillsThrough, savePoint)

  now += 3000
  await monitor.poll()
  assert.equal(rest[0].startTime, savePoint - 30_000)
  now = epoch + 4000
  sockets[0].packet('userFills', { fills: [streamed] })
  await flush()
  const checkpoint = now
  assert.equal(db.hyperliquid.status(address).fillsThrough, checkpoint)
  assert.deepEqual(db.hyperliquid.fills(address, now).map(row => row.tradeId), [streamed.tid, opening.tid])
  assert.deepEqual(db.copySignals.readHyperliquid(wallet, savePoint, now).signals.map(row => row.id),
    ['BTC:' + streamed.tid + ':B:in'])

  now = epoch + 5000
  sockets[0].drop()
  await flush()
  assert.equal(db.hyperliquid.status(address).wsFillsAt, null)

  now = epoch + 20_000
  await monitor.poll()
  assert.equal(sockets.length, 2)
  snapshot(sockets[1], [streamed], [])
  await flush()
  assert.deepEqual(db.hyperliquid.status(address).positions, [])
  assert.equal(db.hyperliquid.status(address).fillsThrough, checkpoint)

  now = epoch + 34_000
  await monitor.poll()
  assert.deepEqual(rest.map(row => row.type), ['userFillsByTime', 'userFillsByTime'])
  assert.equal(rest[1].startTime, epoch + 3000 - 30_000)
  assert.deepEqual(db.hyperliquid.fills(address, now).map(row => row.tradeId), [offline.tid, streamed.tid, opening.tid])
  assert.deepEqual(db.copySignals.readHyperliquid(wallet, savePoint, now).signals.map(row => row.id),
    ['BTC:' + streamed.tid + ':B:in'])
  assert.ok(db.hyperliquid.versions([address])[0].revision >= 5)

  now += 5 * 60_000
  sockets[1].packet('pong', {})
  await monitor.poll()
  assert.equal(sockets.length, 2)
  assert.equal(rest[2].startTime, epoch + 34_000 - 30_000)
  assert.deepEqual(db.hyperliquid.fills(address, now).map(row => row.tradeId), [missedWhileLive.tid, offline.tid, streamed.tid, opening.tid])
})

test('a stream burst flushes all pending fills without dropping the earliest trades or replaying live signals', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  const socket = { readyState: 1, send() {}, close() {} }
  const monitor = createHyperliquidMonitor({ now: () => epoch, getStore: () => db.hyperliquid,
    getPortfolioIds: () => [wallet], openSocket: async () => socket })
  t.after(async () => { await monitor.close(); db.close() })
  await monitor.poll()
  const fills = Array.from({ length: 5_001 }, (_, i) => ({
    coin: 'BTC', tid: i + 1, side: 'B', time: epoch - 5_000 + i, sz: '1', px: '100', startPosition: String(i),
  }))
  socket.onmessage({ data: JSON.stringify({ channel: 'userFills', data: { user: address, isSnapshot: true, fills } }) })
  const saved = db.hyperliquid.fillWindow(address, epoch - day, epoch).fills
  assert.equal(saved.length, fills.length)
  assert.deepEqual(new Set(saved.map(f => f.tradeId)), new Set(fills.map(f => String(f.tid))))
  assert.deepEqual(db.copySignals.readHyperliquid(wallet, epoch - day, epoch).signals, [])
})

test('a full first snapshot triggers historical paging through the reporting day and deduplicates page boundaries', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  let now = epoch
  const rows = Array.from({ length: 5_500 }, (_, i) => ({
    tid: i + 1, time: epoch - 6_000 + i, coin: 'BTC', px: '100', sz: '1', side: 'B', startPosition: String(i),
  }))
  const starts = []
  const monitor = createHyperliquidMonitor({ now: () => now, getStore: () => db.hyperliquid, getPortfolioIds: () => [wallet],
    async fetchPublic(_url, options) {
      const request = JSON.parse(options.body)
      if (request.type === 'perpDexs') return Response.json([null])
      if (request.type === 'clearinghouseState') return Response.json({ assetPositions: [] })
      if (request.type === 'userFills') return Response.json(rows.slice(-2_000))
      assert.equal(request.type, 'userFillsByTime')
      starts.push(request.startTime)
      return Response.json(rows.filter(row => row.time >= request.startTime).slice(0, 2_000))
    },
  })
  t.after(async () => { await monitor.close(); db.close() })
  await monitor.poll()
  assert.equal(db.hyperliquid.status(address).fillsResumeAt, epoch - day)
  assert.equal(db.hyperliquid.status(address).fillsThrough, null)
  for (let i = 0; i < 3; i++) {
    now += 18_000
    await monitor.poll()
  }
  assert.deepEqual(starts, [epoch - day, rows[1999].time, rows[3998].time])
  assert.equal(db.hyperliquid.status(address).fillsResumeAt, null)
  assert.equal(db.hyperliquid.status(address).fillsThrough, now)
  assert.equal(db.hyperliquid.fillWindow(address, now - day, now).fills.length, rows.length)
  assert.deepEqual(db.copySignals.readHyperliquid(wallet, epoch - day, now).signals, [])
})

test('a capped disconnect recovery archives every page but only emails recent fills', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  const previousAt = epoch - 25 * 60 * 60_000
  const firstTime = epoch - 24 * 60 * 60_000 - 2000
  const rawFill = (tid, time) => ({ tid, time, coin: 'BTC', px: '100', sz: '1', side: 'B',
    startPosition: '0', dir: 'Open Long', closedPnl: '0' })
  const fullPage = Array.from({ length: 2000 }, (_, index) => rawFill(String(index + 1), firstTime + index))
  const boundary = fullPage.at(-1)
  const rest = []
  let now = epoch
  db.hyperliquid.claim('fixture', epoch, epoch + 1000)
  db.hyperliquid.record('fixture', address, { fillsAt: previousAt, fillsThrough: previousAt }, [], epoch)
  db.hyperliquid.release('fixture')
  db.hyperliquidMail.sync(['mailbox'], [address], previousAt)
  const monitor = createHyperliquidMonitor({ now: () => now, getStore: () => db.hyperliquid, getPortfolioIds: () => [wallet],
    async fetchPublic(_url, options) {
      const request = JSON.parse(options.body)
      if (request.type === 'perpDexs') return Response.json([null])
      if (request.type === 'clearinghouseState') return Response.json({ assetPositions: [] })
      assert.equal(request.type, 'userFillsByTime')
      rest.push(request.startTime)
      return Response.json(rest.length === 1 ? fullPage : [boundary, rawFill('2001', boundary.time), rawFill('2002', epoch)])
    },
  })
  t.after(async () => { await monitor.close(); db.close() })
  await monitor.poll()
  assert.equal(db.hyperliquid.status(address).fillsThrough, previousAt)
  assert.equal(db.hyperliquid.status(address).fillsResumeAt, boundary.time)
  assert.equal(db.hyperliquid.fills(address, now).length, 2000)
  assert.equal(db.hyperliquidMail.status(['mailbox'], now).pending, 0)

  now += 18_000
  await monitor.poll()
  assert.deepEqual(rest, [previousAt - 30_000, boundary.time])
  assert.equal(db.hyperliquid.status(address).fillsThrough, now)
  assert.equal(db.hyperliquid.status(address).fillsResumeAt, null)
  assert.equal(db.hyperliquid.fills(address, now).length, 2002)
  const mail = db.hyperliquidMail.claim('mailbox', now)
  assert.deepEqual(mail.fills.map(({ fill }) => fill.tradeId), ['2002'])
  assert.equal(db.hyperliquidMail.status(['mailbox'], now).pending, 1)
})

test('the latest contract trade survives the wallet list limit and the recent fill archive expiring', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const btc = { symbol: 'BTC', side: 'LONG', size: 2, observedAt: epoch }
  const opening = fill('1', epoch - day, 'B', 0, 1, 0)
  const add = fill('2', epoch - 1, 'B', 1, 1, 0)
  const noise = Array.from({ length: 101 }, (_, index) => fill(String(index + 3), epoch, 'B', index, 1, 0, 'ETH'))
  db.hyperliquid.claim('fixture', epoch, epoch + day)
  db.hyperliquid.record('fixture', address, { positions: [btc] }, [opening, add, ...noise], epoch)

  const current = () => openMonitorGroups(db, wallet, 'hyperliquid', '')[0]
  assert.ok(db.hyperliquid.fills(address, epoch, '', 100).every(row => row.symbol === 'ETH'))
  assert.deepEqual([current().openedAt, current().lastTradeAt, current().observedAt], [opening.time, add.time, epoch])

  const later = epoch + 8 * day
  db.hyperliquid.claim('fixture', later, later + day)
  db.hyperliquid.record('fixture', address, { positions: [btc] }, [], later)
  assert.deepEqual(db.hyperliquid.fills(address, later), [])
  assert.deepEqual([current().openedAt, current().lastTradeAt, current().observedAt], [opening.time, add.time, epoch])

  db.hyperliquid.record('fixture', address, { positions: [{ ...btc, size: 1 }] }, [
    fill('200', later, 'A', 2, 2, 0), fill('201', later + 1, 'B', 0, 1, 0),
  ], later + 1)
  assert.equal(current().openedAt, later + 1)
})

test('historical pages backfill confirmed opening times while recent fills remain separate', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  const btc = { symbol: 'BTC', side: 'LONG', size: 3, observedAt: epoch }
  const eth = { symbol: 'ETH', side: 'LONG', size: 3, observedAt: epoch }
  const positions = [btc, eth]
  const raw = (tid, time, coin, start, side, size) =>
    ({ tid: String(tid), time, coin, startPosition: String(start), side, sz: String(size), px: '100', closedPnl: '0' })
  const opening = raw(1, epoch - 35 * day, 'BTC', 0, 'B', 1)
  const earlierReduction = raw(2, opening.time + 1, 'ETH', 4, 'A', 1)
  const page = [opening, earlierReduction, ...Array.from({ length: 1998 }, (_, index) =>
    raw(index + 3, opening.time + index + 2, 'SOL', index, 'B', 1))]
  const boundary = page.at(-1)
  const historicalAdd = raw(3000, epoch - 30 * day, 'BTC', 1, 'B', 1)
  const liveAdd = raw(3001, epoch + 5000, 'BTC', 2, 'B', 1)
  let now = epoch
  const requests = []

  db.hyperliquid.claim('fixture', epoch, epoch + 1000)
  db.hyperliquid.record('fixture', address, { positions, positionsAt: epoch, fillsRestThrough: epoch }, [], epoch, epoch + 7000)
  db.hyperliquid.release('fixture')
  db.hyperliquidMail.sync(['mailbox'], [address], opening.time - 1)
  const monitor = createHyperliquidMonitor({ now: () => now, getStore: () => db.hyperliquid, getPortfolioIds: () => [wallet],
    async fetchPublic(_url, init) {
      const { type, startTime, endTime } = JSON.parse(init.body)
      if (type === 'perpDexs') return Response.json([null])
      if (type === 'clearinghouseState') return Response.json({ assetPositions: positions.map(row => ({
        position: { coin: row.symbol, szi: String(row.size) },
      })) })
      assert.equal(type, 'userFillsByTime')
      requests.push([startTime, endTime])
      if (startTime === 0) return Response.json(page)
      return Response.json(startTime === boundary.time ? [boundary, historicalAdd] : [liveAdd])
    },
  })
  t.after(async () => { await monitor.close(); db.close() })
  const current = () => new Map(openMonitorGroups(db, wallet, 'hyperliquid', '').map(row => [row.symbol, row]))

  await monitor.poll()
  assert.equal(current().get('BTC').openedAt, null)
  assert.equal(db.hyperliquid.status(address).positionHistory.startTime, boundary.time)
  now += 9000
  await monitor.poll()
  assert.equal(current().get('BTC').lastTradeAt, liveAdd.time)
  now += 9000
  await monitor.poll()
  assert.deepEqual(requests, [[0, epoch], [epoch - 30_000, epoch + 9000], [boundary.time, epoch]])
  assert.equal(db.hyperliquid.status(address).positionHistory, null)
  assert.deepEqual(db.hyperliquid.fills(address, now).map(row => row.tradeId), [liveAdd.tid])
  assert.equal(db.hyperliquidMail.status(['mailbox']).pending, 0)
  assert.deepEqual([current().get('BTC').openedAt, current().get('BTC').lastTradeAt], [opening.time, liveAdd.time])
  assert.deepEqual([current().get('ETH').openedAt, current().get('ETH').lastTradeAt], [null, earlierReduction.time])
})

test('wallet discovery filters inactive entrants and shares the successful leaderboard across requests', async () => {
  let requests = 0
  const row = (number, equity, monthPnl, weekPnl, weeklyVolume) => ({
    ethAddress: '0x' + String(number).padStart(40, '0'), accountValue: String(equity), windowPerformances: [
      ['month', { pnl: String(monthPnl), roi: '0.1', vlm: '4000000' }],
      ['week', { pnl: String(weekPnl), vlm: String(weeklyVolume) }],
    ],
  })
  const rows = [row(1, 1e8, 1e5, 3e4, 0), row(2, 2e6, 3e4, -1, 6e5), row(3, 1e6, 4e4, 1e4, 6e5)]
  const source = createHyperliquidSource(async () => {
    requests++
    return Response.json({ leaderboardRows: rows }, { headers: { 'Last-Modified': new Date(epoch).toUTCString() } })
  })
  const signal = new AbortController().signal
  const [first, second] = await Promise.all([source.leaderboard(signal), source.leaderboard(signal)])
  assert.deepEqual(first, second)
  assert.equal(first.asOf, epoch)
  assert.equal(requests, 1)
  assert.deepEqual(first.whales.map(row => hyperliquidAddress(row.id).at(-1)), ['2', '3'])
  assert.deepEqual(first.smart.map(row => hyperliquidAddress(row.id).at(-1)), ['3'])
})
