import assert from 'node:assert/strict'
import test from 'node:test'
import { createAlphaDex, dexBuyers, dexPools, dexWindow } from './alpha-dex.js'
import { readRecipient, tokenRecipient } from './alpha-dex-receipt.js'
import { currentHolders, sampleHolders } from './alpha-holders.js'
import { dexBoard } from '../src/alpha-dex.ts'
import { alphaChanges } from './alpha-push.js'
import { applyAlphaFrame } from '../src/alpha-feed.ts'

const minute = 60_000, hour = 60 * minute
const at = Date.UTC(2026, 11, 18, 2)
const row = { alphaId: 'ALPHA_1', chainId: '56', address: '0xAB', symbol: 'SAME',
  price: 9999, change24h: 90, contracts: [{ symbol: 'SAMEUSDT' }], analysis: null }
function quote(contract = '0xab', network = 'bsc', changes = {}, pool = '0xa1') {
  const id = network + '_' + pool
  return {
    data: [{ attributes: { address: contract }, relationships: { top_pools: { data: [{ id }] } } }],
    included: [{ id, type: 'pool', attributes: { address: pool, base_token_price_usd: '5',
      price_change_percentage: { h1: '2', h6: '5', h24: '8', ...changes }, volume_usd: { h1: '40000' } },
    relationships: { base_token: { data: { id: network + '_' + contract } }, dex: { data: { id: 'dex' } } } }],
  }
}
function swap(id, value, attrs = {}, time = at - minute) {
  const [from, to] = value > 0 ? ['0xcd', '0xAb'] : ['0xab', '0xcd']
  return { type: 'trade', id: String(id), attributes: {
    block_timestamp: new Date(time).toISOString(), tx_hash: 'tx' + id, tx_from_address: '0xCAFE',
    from_token_address: from, to_token_address: to, from_token_amount: String(Math.abs(value) / 5),
    to_token_amount: String(Math.abs(value) / 5), volume_in_usd: String(Math.abs(value)), ...attrs,
  } }
}
function fixture(handler) {
  let clock = at
  const calls = []
  const stop = new AbortController()
  const dex = createAlphaDex(async (url, options) => {
    calls.push({ url, options })
    return handler(url, calls.length)
  }, stop.signal, () => clock)
  dex.watch([row])
  return { dex, calls, stop, step(ms = 0) { clock += ms; return dex.poll(clock) },
    read: () => dex.read(row, clock) }
}

test('DEX pool identity includes chain and the base asset, preserving case-sensitive token IDs', () => {
  assert.equal(dexPools(quote(), 'bsc', at).get('0xab').price, 5)
  assert.equal(dexPools(quote(), 'eth', at).size, 0)
  const other = quote()
  other.included[0].relationships.base_token.data.id = 'bsc_0xcd'
  assert.equal(dexPools(other, 'bsc', at).size, 0)
  for (const [token, chain] of [['AbCd', 'solana'], ['0x1::name::NAME','sui-network']]) {
    const pools = dexPools(quote(token, chain), chain, at)
    assert.ok(pools.has(token))
    assert.ok(!pools.has(token.toLowerCase()))
  }
})

test('DEX aggregates swaps per initiating address, offsets small sells and excludes round trips and anomalies', () => {
  const first = swap(1, 10_000)
  const sample = dexBuyers(dexWindow(null, [
    first, first, swap(2, 250, { tx_hash: 'tx1' }), swap(3, -250, { tx_from_address: '0xcafe' }),
    swap(11, 1000, {}, at - 3 * minute),
    swap(4, 12_000, { tx_from_address: '0x10' }), swap(5, -12_000, { tx_from_address: '0x10' }),
    swap(6, 20_000, { tx_from_address: '0x11' }), swap(7, -7000, { tx_from_address: '0x11', from_token_amount: '4000' }),
    swap(8, 30_000, { is_anomalous: true }), swap(9, 45_000, {}, at - hour),
    swap(10, 200, { tx_from_address: '0x20' }),
  ], '0xab', at))
  assert.equal(sample.complete, true)
  assert.equal(sample.count, 9)
  assert.deepEqual(sample.buyers.map(b => b.net), [11_000])
  assert.deepEqual(sample.buyers[0], { address: '0xcafe', buy: 11250, sell: 250, net: 11_000,
    buys: 2, sells: 1, qty: 2200, average: 5, hash: 'tx1', firstBuyAt: at - 3 * minute, lastBuyAt: at - minute })
})

test('DEX ignores transfers, mismatches and malformed swaps and does not certify a broken sample', () => {
  const trades = [swap(1, 10000), swap(7, 1000, {}, at - 2 * minute), { ...swap(2, 99999), type: 'transfer' }, swap(3, 99999, { tx_from_address: '' }),
    swap(4, 99999, { to_token_address: '0x11' }), swap(5, 99999, { volume_in_usd: '' }), swap(6, 99999, {}, at + minute)]
  const sample = dexBuyers(dexWindow(null, trades, '0xab', at))
  assert.equal(sample.buyers[0].net, 11000)
  assert.equal(sample.complete, false)
})

test('DEX last 300 swaps need continuous overlap to fill the hour, and a gap resets coverage', () => {
  const page = n => Array.from({ length: 300 }, (_, i) => swap(n - i, 50, {}, at + (n - i) * 10_000))
  const first = dexWindow(null, page(0), '0xab', at)
  assert.equal(dexBuyers(first).complete, false)
  const next = dexWindow(first, page(90), '0xab', at + 15 * minute)
  const sample = dexBuyers(next)
  assert.equal(sample.complete, true)
  assert.equal(sample.count, 360)
  assert.equal(sample.buyers[0].net, 18000)
  const gap = dexWindow(next, page(400), '0xab', at + 400 * 10_000)
  assert.equal(dexBuyers(gap).count, 300)
  assert.equal(dexBuyers(gap).complete, false)
})

test('DEX reads public pool swaps only and applies the thresholds to chain prices independently of Alpha or futures', async () => {
  const f = fixture(url => Response.json(url.pathname.includes('/tokens/') ? quote()
    : { data: [swap(1, 7000, {}, at - 2 * minute), swap(2, 3100), swap(3, -100)] }))
  await f.step()
  assert.equal(f.read().status, 'queued')
  await f.step(11_000)
  const ready = f.read()
  assert.equal(ready.status, 'ready')
  assert.deepEqual(f.calls.map(c => c.url.pathname), ['/api/v2/networks/bsc/tokens/multi/0xab',
    '/api/v2/networks/bsc/pools/0xa1/trades'])
  for (const { url, options } of f.calls) {
    assert.equal(url.hostname, 'api.geckoterminal.com')
    assert.equal(options.method, 'GET')
    assert.deepEqual(options.headers, { Accept: 'application/json' })
  }
  const matches = (min = 10_000, limit = 2, stale = false) => dexBoard([{ ...row, dex: ready }], min, limit, stale).matches
  assert.equal(matches()[0].label, '分批净买')
  assert.equal(matches(20_000).length, 0)
  assert.equal(matches(10_000, 1).length, 0)
  assert.equal(matches(10_000, 2, true).length, 0)
  for (const extra of [{ price: 5.11 }, { at: at - 3 * minute }]) {
    const dex = { ...ready, pool: { ...ready.pool, ...extra } }
    assert.equal(dexBoard([{ ...row, dex }], 10000, 2).matches.length, 0)
  }
  for (const status of ['partial', 'queued', 'stale', 'error', 'moved', 'missing']) {
    assert.equal(dexBoard([{ ...row, dex: { ...ready, status } }], 10_000, 2).matches.length, 0)
  }
  f.dex.watch([{ ...row, address: '0xCC' }])
  assert.equal(f.read().status, 'pending')
  assert.equal(f.read().sample, undefined)
})

test('DEX skips pools with missing price changes, large movements or insufficient volume', async () => {
  for (const [changes, expected] of [[{ h1: null }, 'missing'], [{ h6: '' }, 'missing'], [{ h24: '9' }, 'moved'],
    [{ h1: -3.1 }, 'moved'], [{ h6: 5.01 }, 'moved'], [{}, 'small']]) {
    const data = quote('0xab', 'bsc', changes)
    if (expected === 'small') data.included[0].attributes.volume_usd.h1 = 9999
    const f = fixture(() => Response.json(data))
    await f.step()
    await f.step(30_000)
    assert.equal(f.read().status, expected)
    assert.equal(f.calls.length, 1)
  }
})

test('DEX shares polling budget, handles 429, expires old data and clears a replaced pool', async () => {
  const f = fixture((url, n) => n === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '120' } })
    : Response.json(url.pathname.includes('/tokens/') ? quote('0xab','bsc',{}, n > 3 ? '0xb2' : '0xa1')
      : { data: [swap(2, 11000)] }))
  await Promise.all([f.step(), f.step()])
  await f.step(90_000)
  assert.equal(f.read().status, 'pending')
  assert.equal(f.dex.retryAt(), at + 120_000)
  assert.equal(f.calls.length, 1)
  await f.step(30_000)
  await f.step(11_000)
  assert.equal(f.read().status, 'ready')
  assert.equal(f.dex.read(row, at + hour).status, 'stale')
  await f.step(6 * minute)
  assert.equal(f.read().status, 'queued')
  assert.equal(f.read().sample, undefined)
  f.stop.abort()
  await f.step(hour)
  assert.equal(f.calls.length, 4)
})

test('DEX state is replaced by stream patches without mutating old snapshots or contract signals', async () => {
  const f = fixture(url => Response.json(url.pathname.includes('/tokens/') ? quote() : { data: [swap(1, 12000)] }))
  const snapshot = t => ({ updatedAt: t, sources: {}, rows: [{ ...row, dex: f.read() }] })
  await f.step()
  const before = snapshot(at)
  await f.step(12_000)
  const after = snapshot(at + 12_000)
  assert.equal(before.rows[0].dex.sample, undefined)
  const delta = JSON.parse(JSON.stringify(alphaChanges(before, after)))
  assert.deepEqual(applyAlphaFrame(before, delta), after)
  assert.equal(dexBoard(after.rows, 10000, 2).matches.length, 0)
})

test('a single large transaction, split routing and simultaneous buys never outrank gradual buying', () => {
  const swaps = [swap(1, 50_000), swap(2, 50_000, { tx_hash: 'tx1' }), swap(3, 70_000),
    ...Array.from({ length: 25 }, (_, i) => swap(100 + i, 500, { tx_from_address: '0xabc' }, at - (i + 1) * minute)),
    swap(4, -2000, { tx_from_address: '0xabc' })]
  const { buyers } = dexBuyers(dexWindow(null, swaps, '0xab', at))
  assert.deepEqual(buyers.map(b => [b.address, b.buys, b.net]), [['0xabc', 25, 10500]])
})

const observation = (share, time, previous, asset = row) => sampleHolders(asset,
  { top10HoldersPercentage: share, holders: '1234', price: '0.123', percentChange1h: '1.4',
    percentChange4h: '5', percentChange24h: '-2.1' }, time, previous)

test('top ten ownership is already a percentage; high concentration and repeated growth are separate', () => {
  const a = observation('80', at)
  const b = observation(80.03, at + 5 * minute, a)
  const c = observation(80.05, at + 10 * minute, b)
  assert.equal(a.current.share, 80)
  assert.equal(a.current.delta1h, null)
  assert.equal(a.current.rising, false)
  assert.equal(b.current.rising, false)
  assert.equal(c.current.rising, true)
  assert.equal(c.current.rises, 2)
  assert.deepEqual(c.current.series, [80, 80.03, 80.05])
  assert.equal(observation(99.8, at + 5 * minute, a).current.rising, false)
  assert.equal(observation(99.9, at + 7 * minute, b).current.rising, false)
  assert.equal(observation(90, at + hour, c).current.rising, false)
  assert.equal(observation(80, at + 15 * minute, c).current.rising, false)
  assert.equal(observation(81, at + 15 * minute, c, { ...row, chainId: '1' }).current.series.length, 1)
  for (const bad of [undefined, null, '', ' ', 'bad', -1, 100.1]) assert.equal(observation(bad, at).current, null)
})

test('holder comparisons use real baselines after a restart and reject stale or wrong-token readings', () => {
  let history = observation(80, at)
  for (let i = 1; i <= 288; i++) history = observation(80 + i / 100, at + i * 5 * minute, history)
  const { current } = JSON.parse(JSON.stringify(history))
  assert.deepEqual([current.delta1h, current.delta4h, current.delta24h].map(n => n.toFixed(2)), ['0.12','0.48','2.88'])
  const sample = { concentration: history, flow: { at: current.at } }
  assert.deepEqual(currentHolders(row, sample, current.at), current)
  assert.equal(currentHolders({ ...row, address: '0xaa' }, sample, current.at), null)
  assert.equal(currentHolders(row, sample, current.at + 13 * minute), null)
  assert.equal(currentHolders(row, { concentration: history }, current.at), null)
  const later = observation(90, current.at + 26 * hour, history)
  assert.equal(later.history.length, 1)
  assert.equal(later.current.delta24h, null)
})

test('80% is inclusive, 99% highlighted, and a flat token needs no DEX minimum to enter the holder watch', () => {
  const holders = observation(80, at).current
  const input = [{}, { share: 79.999 }, { share: 99.8 }, { change1h: 2.001 }, { change1h: -2.01 },
    { change4h: 5.1 }, { change24h: 9 }, { price: null }, { change1h: null }, { share: 85, rising: true }]
    .map(fields => ({ ...row, holders: { ...holders, ...fields } }))
  const all = dexBoard(input, 10000, 2)
  assert.deepEqual(all.watch.map(e => e.h.share), [85, 99.8, 80])
  assert.equal(all.extreme, 1)
  assert.equal(all.focus.length, 1)
  assert.equal(all.matches.length, 0)
  assert.equal(dexBoard(input, 10000, 2, false, 99).watch.length, 1)
  assert.equal(dexBoard(input, 10000, 2, true).watch.length, 0)
})

test('the combined watch includes small recurring net buyers only for quiet, concentrated and fully sampled tokens', () => {
  function token(share, amount, status = 'ready', change1h = 1) {
    const sample = dexBuyers(dexWindow(null, [swap(1, amount, {}, at - 5 * minute),
      swap(2, amount), swap(3, -200)], '0xab', at))
    const holders = { ...observation(share, at).current, change1h }
    return { ...row, holders, dex: { sample, status, pool: { change1h, price: 5, at } } }
  }
  const rows = [token(90, 150), token(82, 900), token(79, 1000), token(88, 100),
    token(91, 800, 'partial'), token(95, 700, 'stale'), token(94, 600, 'ready', 3)]
  const board = dexBoard(rows, 10000, 2)
  assert.deepEqual(board.repeated.map(e => e.buyer.net), [1600, 100])
  assert.equal(board.matches.length, 0)
  assert.equal(board.focus.length, 0)
  assert.equal(dexBoard(rows, 10000, 2, false, 90).repeated.length, 1)
  assert.equal(dexBoard(rows, 10000, 2, true).repeated.length, 0)
})

test('transaction receipt distinguishes sender from net recipient through a router without guessing split transfers', async () => {
  const buyer = { address: '0x' + 'a'.repeat(40), hash: '0x' + '1'.repeat(64) }
  const contract = '0x' + 'b'.repeat(40)
  const topic = id => '0x' + '0'.repeat(24) + id.repeat(40)
  const log = (from, to) => ({ address: contract, data: '0x' + '1'.repeat(64),
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', topic(from), topic(to)] })
  const receipt = { status: '0x1', from: buyer.address, transactionHash: buyer.hash, logs: [log('1','2'),log('2','3')] }
  const receiver = await readRecipient(async (url, options) => {
    assert.equal(url.hostname, 'mainnet.base.org')
    assert.deepEqual(JSON.parse(options.body), { jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [buyer.hash] })
    return Response.json({ result: receipt })
  }, new AbortController().signal, { network: 'base', contract }, buyer)
  assert.equal(receiver, '0x' + '3'.repeat(40))
  assert.equal(tokenRecipient({ ...receipt, status: '0x0' }, buyer, contract), undefined)
  assert.equal(tokenRecipient({ ...receipt, logs: [...receipt.logs, log('1','4')] }, buyer, contract), undefined)
})
