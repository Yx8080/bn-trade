import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createHyperliquidStore } from './hyperliquid-store.js'
import { createPaperCopyStore } from './paper-copy-store.js'
import { openingActivity } from './opening-activity.js'
import { adjustmentActivity, adjustmentActivityDetails } from './adjustment-activity.js'
import { hyperliquidOpenPositionReductions, hyperliquidOpenPositionStats } from './hyperliquid-positions.js'

const now = Date.UTC(2026, 11, 17, 17, 15)
const day = 86_400_000
const start = now - day
const address = '0x' + 'b'.repeat(40)
const wallet = 'hyperliquid:' + address
const symbol = 'xyz:MU'
const state = { fillsAt: now, positionsAt: now, positions: [{ symbol, side: 'LONG', size: 10, entryPrice: 815, pnl: 15 }] }
const fill = (n, time, before, quantity, side = 'B', coin = symbol, order = n) => ({
  id: coin + ':' + n + ':' + side, tradeId: String(n), orderId: String(order), symbol: coin,
  time, side, start: before, quantity, price: 810, notional: quantity * 810,
})
const noise = Array.from({ length: 5_000 }, (_, n) => fill(n + 10, now - 6_000 + n, n + 1, 1, 'B', 'ETH'))
const valuation = { owner: 'alice', settlementAssets: () => new Map([[symbol, 'USDC']]) }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'))
  const paper = createPaperCopyStore(db, () => start - 1)
  paper.updateWatchlist('alice', [wallet], {}, start - 1)
  const hyperliquid = createHyperliquidStore(db, undefined, paper.record)
  hyperliquid.claim('writer', now, now + 2 * day)
  return { db, hyperliquid }
}

test('busy wallets keep the entire day of opens, reversals, split orders and adjustments beyond the 5,000-fill list', async t => {
  const store = fixture(t)
  const h = store.hyperliquid
  const initial = fill(1, start, -2, 5)
  h.record('writer', address, state, [
    fill(0, start - 1, 0, 2, 'A'), initial, initial, fill(2, start + 1, 3, 1, 'B', symbol, 1),
    fill(3, start + 2, 4, 6), ...noise, fill(9999, now + 1, 10, 15, 'A'),
  ], now)
  assert.equal(h.fills(address, now, '', 5_000).length, 5_000)
  assert.equal(h.fills(address, now).length, 5_005)
  const { portfolios, events } = await openingActivity(store, [wallet], valuation, now)
  assert.equal(portfolios[0].incomplete, false)
  assert.deepEqual(events.map(e => [e.id, e.time, e.reversal, e.quantity, e.notional, e.holding?.quantity, e.recovered]),
    [[initial.id, start, true, 4, 3240, 10, undefined]])
  const adjustments = await adjustmentActivity(h, [wallet], valuation, now)
  const entry = adjustments.events.find(e => e.symbol === symbol && e.side === 'LONG')
  assert.equal(entry.added.quantity, 6)
  assert.equal(entry.added.orderCount, 1)
  assert.equal(adjustments.portfolios[0].incomplete, false)
  assert.deepEqual(adjustmentActivityDetails(h, wallet, entry.id, now, 'alice').fills.map(f => f.id), [symbol + ':3:B'])
  assert.equal((await openingActivity(store, [wallet], valuation, now + 1)).events[0].side, 'SHORT')
  h.record('writer', address, h.status(address), [fill(10001, now + day, 10, 1)], now + day)
  assert.equal(h.fillWindow(address, 0, start + 2).fills.length, 0)
})

test('one busy contract has complete adjustment totals, details and open-position reductions across the old limit', async t => {
  const { hyperliquid: h } = fixture(t)
  const entry = fill(1, start - 1, 0, 1)
  const sibling = fill(2, start, 1, 1, 'B', symbol, 1)
  const rows = Array.from({ length: 5_001 }, (_, i) => [
    fill(i * 2 + 3, start + i * 2 + 1, 2, 1, 'B', symbol, 10_100 + Math.floor(i / 2)),
    fill(i * 2 + 4, start + i * 2 + 2, 3, 1, 'A'),
  ]).flat()
  delete rows[1].orderId
  const position = { symbol, side: 'LONG', size: 2 }
  h.record('writer', address, { ...state, positions: [position] }, [entry, sibling, ...rows, rows[0]], now)
  const { portfolios, events } = await adjustmentActivity(h, [wallet, wallet], valuation, now)
  assert.equal(portfolios[0].incomplete, false)
  assert.equal(events.length, 1)
  const [{ id, added, reduced }] = events
  assert.deepEqual([added, reduced].map(m => [m.fillCount, m.quantity, m.notional, m.orderCount, m.fillsWithoutOrderId]),
    [[5_001, 5_001, 5_001 * 810, 2_501, 0], [5_001, 5_001, 5_001 * 810, 5_000, 1]])
  const detail = adjustmentActivityDetails(h, wallet, id, now, 'alice')
  assert.deepEqual(detail.fills.map(f => f.id), rows.map(f => f.id))
  const stats = hyperliquidOpenPositionStats(h, wallet, now, [position]).get(symbol)
  assert.deepEqual([stats.openedVolume, stats.closedVolume, stats.closedVolumePartial], [5_003, 5_001, false])
  const reductions = hyperliquidOpenPositionReductions(h, wallet, now, position)
  assert.equal(reductions.rows.length, 5_001)
  assert.equal(reductions.rows.at(-1).id, rows[1].id)
})

test('balance gaps identify affected symbols and intervals without inventing trades', async t => {
  const { hyperliquid: h } = fixture(t)
  const first = fill(1, start, 2, 1)
  const next = fill(2, start + 500, 7, 1)
  const other = fill(3, start + 600, 2, 1, 'A', 'ETH')
  h.record('writer', address, state, [other, next, first], now)
  const { portfolios, events } = await adjustmentActivity(h, [wallet], valuation, now)
  assert.equal(portfolios[0].incomplete, true)
  const gaps = [{ symbol, previousAt: first.time, nextAt: next.time }]
  assert.deepEqual(portfolios[0].gaps, gaps)
  assert.equal(events.find(e => e.symbol === symbol).added.quantity, 2)
  assert.deepEqual(adjustmentActivityDetails(h, wallet, symbol + ':LONG', now, 'alice').gaps, gaps)
  assert.equal(adjustmentActivityDetails(h, wallet, 'ETH:LONG', now, 'alice').gaps, undefined)
  h.record('writer', address, h.status(address), [fill(4, start + 100, 3, 4)], now + 1)
  const repaired = await adjustmentActivity(h, [wallet], valuation, now)
  assert.equal(repaired.portfolios[0].incomplete, false)
  assert.equal(repaired.events.find(e => e.symbol === symbol).added.fillCount, 3)
})

test('legacy trimming recovers public fills for the correct workspace, once, without publishing them again', async t => {
  const { db, hyperliquid: h } = fixture(t)
  const flip = fill(3, start + 3, -2, 5)
  h.record('writer', address, state, [
    fill(1, start, 0, 1), fill(2, start + 1, 1, 3, 'A'), flip, fill(4, start + 4, 3, 7), ...noise,
  ], now)
  // Reproduce an older installation with precisely 5,000 raw fills left. Keep
  // the original source quantities even if the simulation executed differently.
  db.prepare('DELETE FROM hyperliquid_fills WHERE time < ?').run(noise[0].time)
  db.exec(`UPDATE hyperliquid_monitor_status SET payload=json_remove(payload, '$.activityTruncatedAt');
    UPDATE paper_copy_events SET quantity=999, price=1, reason='skipped'`)
  const published = t.mock.fn()
  const store = { hyperliquid: createHyperliquidStore(db, published, published, published) }
  const scoped = store.hyperliquid
  const result = await openingActivity(store, [wallet], valuation, now)
  assert.equal(result.portfolios[0].truncated, true)
  assert.equal(result.portfolios[0].incomplete, true)
  assert.deepEqual(result.events.map(e => [e.side, e.closed, e.recovered, e.quantity, e.holding?.quantity]),
    [['LONG', false, 'signal', 3, 10], ['SHORT', true, 'signal', 2, undefined], ['LONG', true, 'signal', 1, undefined]])
  assert.equal(result.events[0].id, flip.id)
  assert.equal(result.events[0].notional, 2430)
  const details = adjustmentActivityDetails(scoped, wallet, symbol + ':LONG', now, 'alice')
  assert.deepEqual(details.fills.map(f => [f.action, f.quantity, f.orderId]), [['close', 1, null], ['add', 7, null]])
  const guest = await openingActivity(store, [wallet], {}, now)
  assert.deepEqual(guest.events.map(e => [e.time, e.recovered, e.quantity]), [[flip.time, 'position', null]])
  assert.equal(adjustmentActivityDetails(scoped, wallet, symbol + ':LONG', now, 'bob'), undefined)
  assert.equal(published.mock.callCount(), 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM hyperliquid_fills').get().n, 5_000)
  scoped.record('writer', address, scoped.status(address), [fill(9000, now, 5_001, 1, 'B', 'ETH')], now)
  const reopened = { hyperliquid: createHyperliquidStore(db) }
  assert.equal((await openingActivity(reopened, [wallet], valuation, now)).events.length, 3)
  assert.equal((await openingActivity(reopened, [wallet], valuation, now + 2)).events.length, 1)
  assert.equal((await openingActivity(reopened, [wallet], valuation, now + day)).portfolios[0].truncated, undefined)
})

test('only a verified in-window opening can be recovered from the current position', async t => {
  const store = fixture(t)
  const times = { last: { time: now - 100, sizes: [10] }, boundary: { time: start + 100, sizes: [1] } }
  for (const [observed, positionsAt, expected] of [
    [times, now, 1], [times, now - 200, 0], [{ ...times, boundary: undefined }, now, 0],
    [{ ...times, last: { time: now, sizes: [9] } }, now, 0],
    [{ ...times, boundary: { time: start - 1, sizes: [1] } }, now, 0],
    [{ ...times, boundary: { time: start + 1, sizes: [-1] } }, now, 0],
  ]) {
    store.hyperliquid.record('writer', address, { ...state, positionsAt, positionTradeTimes: { [symbol]: observed } }, [], now)
    const { events } = await openingActivity(store, [wallet], valuation, now)
    assert.equal(events.length, expected)
  }
})

test('a refreshed report tracks newly committed fills, skips duplicates and ignores failed writes', async t => {
  const store = fixture(t)
  const h = store.hyperliquid
  const read = async () => (await openingActivity(store, [wallet], valuation, now)).events
    .map(row => [row.id, row.closed, row.holding?.quantity])
  const opening = fill(1, now - 300, 0, 10)
  const close = fill(2, now - 200, 10, 10, 'A')
  h.record('writer', address, state, [opening], now)
  assert.deepEqual(await read(), [[opening.id, false, 10]])
  assert.equal(h.record('another-writer', address, h.status(address), [close], now), false)
  assert.deepEqual(await read(), [[opening.id, false, 10]])
  h.record('writer', address, { ...h.status(address), positions: [] }, [opening, close], now)
  assert.deepEqual(await read(), [[opening.id, true, undefined]])
  const reopen = fill(3, now, 0, 10)
  const other = createHyperliquidStore(store.db)
  other.record('writer', address, { ...other.status(address), positions: state.positions }, [reopen], now + 1)
  assert.deepEqual(await read(), [[reopen.id, false, 10], [opening.id, true, undefined]])
})
