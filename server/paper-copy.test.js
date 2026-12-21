import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { defaultLeadPortfolios } from '../shared/lead-portfolios.js'
import { createPaperCopyService, paperCopyBook } from './paper-copy.js'
import { createPaperCopyStore } from './paper-copy-store.js'

const [{ id: portfolioId }] = defaultLeadPortfolios

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'))
  let at = 1_000_000
  let id = 0
  const store = createPaperCopyStore(db, () => at)
  const report = (owner, options) => store.dashboard(owner, options)
  function event(action, quantity, previousQuantity, extra = {}) {
    at += 1_000
    return { id: 'trade-' + ++id, portfolioId, positionKey: 'BTCUSDT:long', symbol: 'BTCUSDT',
      direction: 'long', time: at, observedAt: at, price: 70, action, quantity, previousQuantity, ...extra }
  }
  function settle(input, bid, ask = bid + 1) {
    store.record([input])
    store.settle(store.pending().map(row => ({ id: row.id,
      quote: bid && { bid, ask, at } })))
    return report().portfolios.find(row => row.portfolioId === portfolioId)
  }
  return { db, store, report, event, settle, now: () => at, advance: milliseconds => { at += milliseconds } }
}

test('paper copy follows the side of the book, scales add and partial close, and ranks completed cycles', t => {
  const { event, settle, report } = fixture(t)
  const opening = event('open', 4, 0)
  assert.equal(settle(opening, 99).openCount, 1)
  assert.equal(settle(opening, 99).openCount, 1)
  assert.equal(settle(event('add', 2, 4), 119).closedCount, 0)
  assert.equal(settle(event('reduce', 2, 6), 115).closedCount, 0)
  assert.equal(report().positions[0].quantity, 1)
  const winner = settle(event('close', 4, 4), 110)
  assert.equal(winner.winRate, 1)
  assert.equal(winner.payoffRatio, null)
  assert.ok(Math.abs(winner.net - 7.3035) < 1e-9)
  const short = { positionKey: 'BTCUSDT:short', direction: 'short' }
  settle(event('open', 5, 0, short), 100)
  const summary = settle(event('close', 5, 5, short), 109)
  assert.equal(summary.closedCount, 2)
  assert.equal(summary.winRate, 0.5)
  assert.ok(Math.abs(summary.net - (7.3035 - 10.126)) < 1e-9)
  assert.ok(Math.abs(summary.payoffRatio - 7.3035 / 10.126) < 1e-9)
  assert.equal(report().events.length, 6)
})

test('paper copy skips historical and untracked reductions and retains isolated results on monitor removal', t => {
  const { store, now, event, settle, report } = fixture(t)
  const oldTime = now() - 1
  assert.equal(settle(event('open', 1, 0, { time: oldTime }), 99).openCount, 0)
  assert.equal(report().events.length, 0)
  assert.equal(settle(event('reduce', 1, 2), 99).skippedCount, 1)
  settle(event('open', 1, 0), 99)
  settle(event('close', 1, 1), 110)
  settle(event('open', 1, 0), 99)
  assert.equal(report('other-workspace').events.length, 0)
  store.updateWatchlist('guest', [], {}, now())
  const archived = report().portfolios.find(row => row.portfolioId === portfolioId)
  assert.equal(archived.active, false)
  assert.equal(archived.closedCount, 1)
  assert.equal(archived.openCount, 0)
  assert.equal(report().positions[0].state, 'interrupted')
  assert.equal(settle(event('close', 1, 1), 110).closedCount, 1)
  assert.equal(report('other-workspace').portfolios.find(row => row.portfolioId === portfolioId).skippedCount, 1)
})

test('an unavailable simulated close price interrupts the cycle instead of inventing a result', t => {
  const { event, settle, report } = fixture(t)
  settle(event('open', 1, 0), 99)
  const summary = settle(event('close', 1, 1), null)
  assert.equal(summary.closedCount, 0)
  assert.equal(summary.openCount, 0)
  assert.equal(summary.skippedCount, 1)
  assert.equal(report().positions[0].state, 'interrupted')
  assert.equal(report().events[0].status, 'skipped')
})

test('a late historical disclosure cannot open a simulated position at the current quote', t => {
  const { now, event, settle, report } = fixture(t)
  const time = now() + 500
  const summary = settle(event('open', 1, 0, { time, observedAt: time + 360_000 }), 99)
  assert.equal(summary.openCount, 0)
  assert.equal(summary.skippedCount, 1)
  assert.match(report().events[0].reason, /披露较晚/)
})

test('the comparison uses one window and counts only full cycles opened in it', t => {
  const { store, event, settle, report, advance } = fixture(t)
  settle(event('open', 1, 0), 99)
  settle(event('close', 1, 1), 110)
  const carry = { positionKey: 'ETHUSDT:long', symbol: 'ETHUSDT' }
  settle(event('open', 1, 0, carry), 99)
  advance(86_400_000)
  settle(event('close', 1, 1, carry), 120)
  settle(event('open', 1, 0), 99)
  settle(event('close', 1, 1), 108)
  settle(event('open', 1, 0), 99)
  settle(event('close', 1, 1), null)
  store.record([event('open', 1, 0)])

  const recent = report()
  assert.equal(recent.window.end - recent.window.start, 86_400_000)
  const row = recent.portfolios.find(item => item.portfolioId === portfolioId)
  assert.deepEqual([row.candidateCount, row.filledCount, row.skippedCount, row.pendingCount], [6, 4, 1, 1])
  assert.deepEqual([row.closedCount, row.interruptedCount, row.gapCount], [1, 1, 1])
  assert.deepEqual(row.skipReasons, [{ reason: '未取得有效盘口报价', count: 1 }])
  assert.deepEqual(recent.positions.map(position => position.state), ['interrupted', 'closed'])
  assert.equal(report(undefined, { days: 7 }).portfolios.find(item => item.portfolioId === portfolioId).closedCount, 3)
})

test('a source failure or missing checks resets the recorded continuous observation period', t => {
  const { db, store, report, now, advance } = fixture(t)
  const save = db.prepare('INSERT OR REPLACE INTO portfolio_monitor_status (portfolio_id,payload) VALUES (?,?)')
  const checked = () => report().portfolios.find(row => row.portfolioId === portfolioId).coverage
  function heartbeat(error = '') {
    save.run(portfolioId, JSON.stringify({ sampledThrough: now(), error }))
    store.checkCoverage(now())
  }

  heartbeat()
  assert.deepEqual(checked(), { state: 'ready', since: now(), lastGapAt: null })
  advance(30_000)
  heartbeat('分页未能完成')
  const failedAt = now()
  assert.deepEqual(checked(), { state: 'incomplete', since: null, lastGapAt: failedAt })
  advance(30_000)
  heartbeat()
  assert.deepEqual(checked(), { state: 'ready', since: now(), lastGapAt: failedAt })
  advance(90_001)
  assert.equal(checked().state, 'stale')
  heartbeat()
  assert.deepEqual(checked(), { state: 'ready', since: now(), lastGapAt: now() })
})

test('the selected source event links to its own signals regardless of the report window', t => {
  const { store, event, report, advance, now } = fixture(t)
  const okx = 'okx:Ab0123456789cDeF'
  const hyperliquid = 'hyperliquid:0x' + 'a'.repeat(40)
  store.updateWatchlist('guest', [portfolioId, okx, hyperliquid], {}, now())
  const binanceEvent = 'e'.repeat(64)
  const walletFill = 'xyz:ABC:123:B'
  store.record([
    event('open', 1, 0, { id: binanceEvent + ':101' }),
    event('add', 1, 1, { id: binanceEvent + ':102' }),
    event('add', 1, 1, { id: binanceEvent + 'f:103' }),
    event('open', 1, 0, { portfolioId: okx, id: 'open:1' }),
    event('close', 1, 1, { portfolioId: okx, id: 'close:1' }),
    event('add', 1, 1, { portfolioId: hyperliquid, id: walletFill + ':in' }),
    event('close', 1, 1, { portfolioId: hyperliquid, id: walletFill + ':out' }),
  ])
  advance(86_400_000)
  const binance = report(undefined, { portfolioId, eventId: binanceEvent })
  assert.equal(binance.detailPortfolioId, portfolioId)
  assert.equal(binance.events.length, 0)
  assert.deepEqual(binance.focusedEvents.map(row => row.action), ['add', 'open'])
  assert.deepEqual(report(undefined, { portfolioId: okx, eventId: '1' }).focusedEvents.map(row => row.action), ['open'])
  assert.deepEqual(report(undefined, { portfolioId: hyperliquid, eventId: walletFill }).focusedEvents.map(row => row.action), ['add'])
  assert.equal(report('another-owner', { portfolioId, eventId: binanceEvent }).focusedEvents.length, 0)
})

test('paper copy service settles a persisted signal using one public book quote', async t => {
  const { store, event, now, report } = fixture(t)
  store.record([event('open', 4, 0)])
  const calls = []
  const service = createPaperCopyService({
    orderStore: { paperCopy: store },
    fetchBinance: async (url, init) => {
      calls.push([url, init])
      return Response.json({ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '100', time: now() })
    },
  }, { now })
  try {
    await service.poll()
    const response = await service.handle(new Request('http://localhost/api/monitor/paper-copy'))
    assert.equal(response.status, 200)
    const dashboard = await response.json()
    assert.equal(dashboard.positions[0].entryPrice, 100)
    assert.equal(dashboard.window.days, 1)
    assert.equal((await service.handle(new Request('http://localhost/api/monitor/paper-copy?days=2'))).status, 400)
    assert.equal(report().events[0].sourcePrice, 70)
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0].pathname, '/fapi/v1/ticker/bookTicker')
    assert.equal(calls[0][1].headers, undefined)
  } finally {
    await service.close()
  }
})

test('paper copy rejects stale or crossed public quotes', async () => {
  const signal = new AbortController().signal
  const now = () => 1_000_000
  const pull = (bid, ask, time) => paperCopyBook({
    fetchOkx: async () => Response.json({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', bidPx: bid, askPx: ask, ts: time }] }),
  }, 'okx', 'BTC-USDT-SWAP', signal, now)
  assert.equal(await pull('99', '100', '800000'), null)
  assert.equal(await pull('101', '100', '1000000'), null)
  assert.deepEqual(await pull('99', '100', '1000000'), { bid: 99, ask: 100, at: now() })
})

test('single-position history separates first entry, cost, profitable reductions and final loss on a short', t => {
  const { store, event, settle, report, advance } = fixture(t)
  const short = { symbol: 'xyz:SKHX', positionKey: 'xyz:SKHX', direction: 'short' }
  const opening = event('open', 1, 0, short)
  settle(opening, 100)
  settle(event('add', 1, 1, short), 120)
  settle(event('reduce', 1, 2, short), 89)
  const [active] = report().positions
  assert.equal(active.closedAt, null)
  assert.equal(active.closePrice, null)
  assert.equal(store.positionDetail(undefined, portfolioId, active.id).fills.at(-1).remaining, 1)
  const closing = event('close', 1, 1, short)
  settle(closing, 114)
  const [row] = report().positions
  assert.deepEqual([row.firstPrice, row.firstQuantity, row.entryPrice, row.closePrice, row.closedAt],
    [100, 1, 110, 115, closing.time])
  assert.deepEqual([row.fillCount, row.addCount, row.reduceCount], [4, 1, 1])
  advance(86_400_001)
  const detail = store.positionDetail(undefined, portfolioId, row.id)
  assert.equal(detail.peakCost, 220)
  assert.equal(detail.exitPrice, 102.5)
  assert.equal(detail.gross, 15)
  assert.ok(Math.abs(detail.fees - 425 * 0.0006) < 1e-10)
  assert.ok(Math.abs(detail.gross - detail.fees - row.net) < 1e-10)
  assert.equal(detail.fills[0].sourcePrice, 70)
  assert.equal(detail.fills[0].time, opening.time)
  assert.deepEqual(detail.fills.map(f => f.remaining), [1, 2, 1, 0])
  assert.deepEqual(detail.fills.map(f => f.entryPrice), [100, 110, 110, 110])
  assert.ok(detail.fills[2].net > 0 && detail.fills[3].net < 0)
  assert.equal(detail.fills[3].cumulativeNet, row.net)
  assert.equal(store.positionDetail('other-workspace', portfolioId, row.id), null)
  assert.equal(store.positionDetail(undefined, defaultLeadPortfolios[1].id, row.id), null)
})

test('position drilldown preserves large cycles across the recent-signal limit and skips missing quotes', t => {
  const { store, event, now, report, settle } = fixture(t)
  settle(event('open', 1, 0), 99)
  for (let offset = 0; offset < 220; offset += 44) {
    store.record(Array.from({ length: 44 }, (_, i) => event('add', 1, offset + i + 1)))
    store.settle(store.pending().map(({ id, time }) => ({ id, quote: { bid: 99, ask: 100, at: time } })))
  }
  settle(event('close', 221, 221), 110)
  settle(event('open', 1, 0), 99)
  settle(event('close', 1, 1), null)
  settle(event('open', 2, 0), 89)
  const snapshot = report()
  assert.equal(snapshot.events.length, 200)
  const [live, broken, closed] = snapshot.positions
  assert.equal(closed.fillCount, 222)
  const history = store.positionDetail(undefined, portfolioId, closed.id)
  assert.equal(history.fills.length, 222)
  assert.equal(history.fills[0].action, 'open')
  assert.equal(history.fills.at(-1).action, 'close')
  assert.equal(history.fills.at(-1).cumulativeNet, closed.net)
  assert.equal(broken.state, 'interrupted')
  assert.equal(broken.closedAt, null)
  assert.equal(store.positionDetail(undefined, portfolioId, broken.id).fills.length, 1)
  assert.equal(store.positionDetail(undefined, portfolioId, live.id).fills[0].executedAt, now())
})

test('same-millisecond reversals remain separate even on the same symbol and direction', t => {
  const { store, event, report, now } = fixture(t)
  const sell = { direction: 'short' }
  store.record([event('open', 1, 0), event('close', 1, 1), event('open', 1, 0, sell),
    event('close', 1, 1, sell), event('open', 1, 0)])
  const pending = store.pending()
  store.settle(pending.map(({ id }, index) => ({ id, quote: { bid: 100 + index, ask: 101 + index, at: now() } })))
  const [first, second, third] = report().positions.reverse()
  assert.deepEqual([first.firstPrice, second.firstPrice, third.firstPrice], [101, 102, 105])
  assert.deepEqual([first.closePrice, second.closePrice, third.closePrice], [101, 104, null])
  for (const [index, row] of [first, second, third].entries()) {
    const detail = store.positionDetail(undefined, portfolioId, row.id)
    assert.deepEqual(detail.fills.map(f => f.id), pending.slice(2 * index, 2 * index + 2).map(f => f.id))
  }
})

test('position detail endpoint requires a valid position in the requested portfolio', async t => {
  const { store, now, event, settle, report } = fixture(t)
  settle(event('open', 1, 0), 99)
  const id = report().positions[0].id
  const service = createPaperCopyService({ orderStore: { paperCopy: store } }, { now })
  t.after(() => service.close())
  const get = query => service.handle(new Request('http://localhost/api/monitor/paper-copy?' + query))
  const prefix = 'portfolioId=' + portfolioId + '&positionId='
  for (const bad of ['positionId=1', prefix, prefix + '0', prefix + '1.5', prefix + '9007199254740992', prefix + '1&eventId=x']) {
    assert.equal((await get(bad)).status, 400)
  }
  assert.equal((await get(prefix + '999')).status, 404)
  const detail = await (await get(prefix + id)).json()
  assert.equal(detail.position.id, id)
  assert.equal(detail.fills[0].price, 100)
  assert.equal(detail.exitPrice, null)
})
