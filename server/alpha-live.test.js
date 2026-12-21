import test from 'node:test'
import assert from 'node:assert/strict'
import { createAlphaLive } from './alpha-live.js'
import { alphaChanges, createAlphaPush } from './alpha-push.js'
import { applyAlphaFrame, subscribeAlphaFeed } from '../src/alpha-feed.ts'

const start = Date.UTC(2026, 10, 21)
const row = {
  alphaId: 'ALPHA_1', address: '0xABc', chainId: '56', price: 1, marketCap: 8, change24h: -2,
  fdv: 14, contracts: [{ symbol: 'TESTUSDT', quoteAsset: 'USDT', price: 1.5, time: start - 100 }],
}
const token = { aid: row.alphaId, ca: '0xabc@56', t: start, p: '1.1', fdv: '15', mc: '9', pc24: '0', vol24: '12' }
const trade = { e: 'aggTrade', s: 'TESTUSDT', a: 25, T: start, p: '1.6', st: 1 }
const send = (socket, data) => socket.onmessage({ data: JSON.stringify({ data }) })
const flush = () => new Promise(resolve => setImmediate(resolve))
function sockets() {
  const list = []
  function openSocket(url) {
    const socket = {
      readyState: 1, url,
      send(payload) { this.subscription = JSON.parse(payload) },
      close() { this.readyState = 3 },
    }
    list.push(socket)
    return socket
  }
  return { list, openSocket }
}

async function fixture(ctx, rows = [row]) {
  let at = start
  const { list, openSocket } = sockets()
  const live = createAlphaLive(openSocket, () => at)
  ctx.after(() => live.close())
  const read = (data = { fetchedAt: start, rows }) => live.merge(data, at)
  live.watch(rows)
  assert.deepEqual(read().sources, { alpha: false, futures: false })
  await flush()
  return { live, read, list, alpha: list[0], futures: list[1], move(ms) { at += ms } }
}

test('Alpha subscribes once, matches token by address and chain, and keeps the two price units separate', async ctx => {
  const { live, list, read, alpha, futures } = await fixture(ctx)
  assert.equal(alpha.url, 'wss://nbstream.binance.com/w3w/wsa/stream/stream')
  assert.deepEqual(alpha.subscription.params, ['came@allTokens@ticker24'])
  assert.deepEqual(futures.subscription.params, ['testusdt@aggTrade'])
  live.watch([row])
  assert.equal(list.length, 2)
  const bad = [{ ...token, ca: '0xabc@1' }, { ...token, aid: 'ALPHA_2' }, { ...token, p: '' },
    { ...token, t: start - 17_000 }, { ...token, t: start + 9000 }]
  send(alpha, { e: 'tickerList', d: bad })
  assert.equal(read().rows[0].price, 1)
  send(alpha, { e: 'tickerList', d: [token] })
  send(futures, trade)
  const snapshot = read()
  assert.deepEqual(snapshot.sources, { alpha: true, futures: true })
  const a = snapshot.rows[0]
  assert.deepEqual([a.price, a.fdv, a.marketCap, a.change24h, a.volume24h], [1.1, 15, 9, 0, 12])
  assert.equal(a.contracts[0].price, 1.6)
  assert.equal(row.contracts[0].price, 1.5)
  assert.equal(row.price, 1)
})

test('Alpha rejects stale or reordered packets and handles snapshots that cross an in-flight update', async ctx => {
  const { read, alpha, futures, move } = await fixture(ctx)
  send(alpha, { e: 'tickerList', d: [token, { ...token, t: start - 1, p: '100' }] })
  send(futures, trade)
  send(futures, { ...trade, a: 26, p: '1.7' })
  for (const invalid of [{ a: 26 }, { a: 24 }, { T: start - 1 }, { a: 60, st: 2 }, { a: 40, p: '-1' },
    { a: 40, T: start + 10_000 }, { a: 70, s: 'OTHERUSDT' }]) send(futures, { ...trade, p: '88', ...invalid })
  move(500)
  const merged = read({ rows: [row], fetchedAt: start + 500 })
  assert.equal(merged.rows[0].price, 1.1)
  assert.equal(merged.rows[0].contracts[0].price, 1.7)
  const newer = { ...row, contracts: [{ ...row.contracts[0], time: start + 100 }] }
  assert.equal(read({ rows: [newer], fetchedAt: start + 500 }).rows[0].contracts[0].price, 1.5)
  move(100_000)
  assert.equal(read({ rows: [row], fetchedAt: start + 97_000 }).rows[0].price, row.price)
})

test('Alpha stream restores a dropped subscription and discards old symbols and late callbacks', async ctx => {
  const { read, live, list, futures, alpha, move } = await fixture(ctx)
  const late = futures.onmessage
  send(futures, trade)
  assert.equal(read().sources.futures, true)
  futures.onclose()
  assert.equal(read().sources.futures, false)
  move(1200)
  read()
  await flush()
  assert.equal(list.length, 3)
  assert.deepEqual(list[2].subscription.params, futures.subscription.params)
  const other = { ...row, alphaId: 'ALPHA_2', address: 'AbC', chainId: 'CT_501',
    contracts: [{ symbol: 'OTHERUSDC', quoteAsset: 'USDC', price: 2 }] }
  const data = { fetchedAt: start + 1200, rows: [other] }
  live.watch([other])
  read(data)
  await flush()
  assert.equal(list[2].readyState, 3)
  assert.deepEqual(list[3].subscription.params, ['otherusdc@aggTrade'])
  late({ data: JSON.stringify({ ...trade, s: 'OTHERUSDC' }) })
  assert.equal(read(data).rows[0].contracts[0].price, 2)
  send(alpha, { e: 'tickerList', d: [{ ...token, aid: undefined, ca: 'abc@CT_501' }] })
  assert.equal(read(data).rows[0].price, 1)
  send(alpha, { e: 'tickerList', d: [{ ...token, aid: undefined, ca: 'AbC@CT_501' }] })
  assert.equal(read(data).rows[0].price, 1.1)
  await live.close()
  assert.equal(list.every(socket => socket.readyState === 3), true)
})

test('Alpha connection status changes alone never switch a token back to a cached list', async ctx => {
  const { alpha, read, move } = await fixture(ctx)
  send(alpha, { e: 'tickerList', d: [token] })
  move(12_000)
  send(alpha, { e: 'tickerList', d: [{ ...token, t: start + 12_000, ca: 'other@1' }] })
  const cached = { fetchedAt: start + 12_000, rows: [row] }
  assert.equal(read(cached).rows[0].price, 1.1)
  move(11_000)
  assert.equal(read(cached).sources.alpha, false)
  assert.equal(read(cached).rows[0].price, 1.1)
  const updated = { ...cached, fetchedAt: start + 23_000 }
  assert.equal(read(updated).rows[0].price, 1)
  send(alpha, { e: 'tickerList', d: [{ ...token, t: start + 23_000, ca: 'other@1' }] })
  assert.equal(read(updated).rows[0].price, 1)
})

const base = { updatedAt: start, fetchedAt: start, sources: { alpha: true, futures: true, funding: true },
  rows: [{ ...row, liveAt: start, analysis: { price: 1.5, rate: -1, series: [1.3, 1.5], active: null } }] }
const next = { ...base, updatedAt: start + 1000, rows: [{ ...row, liveAt: null, price: 1.05,
  analysis: { ...base.rows[0].analysis, rate: -0.8, active: { kind: 'risk' } } }] }

test('Alpha delta reconstructs signal, price and rate updates without resending chart history', () => {
  const delta = alphaChanges(base, next)
  assert.equal(delta.changes[0].analysis.series, undefined)
  assert.deepEqual(applyAlphaFrame(base, delta), next)
  assert.throws(() => applyAlphaFrame(undefined, delta))
  assert.throws(() => applyAlphaFrame(next, delta))
  const relist = { ...next, rows: [{ ...row, alphaId: 'ALPHA_3' }] }
  assert.equal(alphaChanges(next, relist), relist)
  assert.equal(applyAlphaFrame(next, relist), relist)
})

test('Alpha fanout resynchronizes slow readers, closes all clients and supports cancellation', async () => {
  const push = createAlphaPush()
  const fast = push.stream(base).body.getReader()
  const slow = push.stream(base).body.getReader()
  const read = async reader => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))
  await fast.read()
  assert.deepEqual(await read(fast), base)
  push.publish(base, next)
  assert.deepEqual(applyAlphaFrame(base, await read(fast)), next)
  await fast.cancel()
  await slow.read()
  assert.deepEqual(await read(slow), base)
  const later = { ...next, updatedAt: next.updatedAt + 1000 }
  push.publish(next, later)
  assert.deepEqual(await read(slow), later)
  push.close()
  assert.ok((await slow.read()).done)
})

test('Alpha browser subscription requests a new base after a dropped delta and stops when unmounted', ctx => {
  const original = globalThis.EventSource
  ctx.after(() => {
    if (original) globalThis.EventSource = original
    else delete globalThis.EventSource
  })
  let stream
  globalThis.EventSource = class {
    constructor() { stream = this }
    close() { this.closed = true }
    emit(value) { this.onmessage({ data: JSON.stringify(value) }) }
  }
  const frames = []
  const stop = subscribeAlphaFeed(frame => frames.push(frame))
  ctx.after(stop)
  stream.emit(base)
  stream.emit(alphaChanges(base, next))
  stream.emit(alphaChanges(base, next))
  assert.deepEqual(frames, [base, next, null])
  assert.equal(stream.closed, true)
  stop()
})
