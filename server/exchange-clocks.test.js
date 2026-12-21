import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { privateKeyToAccount } from 'viem/accounts'
import { createExchangeClocks, createFundingClock } from './exchange-clocks.js'
import { createHyperliquidExchanges } from './hyperliquid-exchange.js'
import { createLocalOrderDb } from '../worker/local-orders.js'

const start = 1_800_000_000_000

test('an OS clock step or expiry revokes freshness, with no jump in the clock used for exits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  let elapsed = 0
  const clock = createFundingClock(async () => ({ serverTime: start + 654 + elapsed }), () => elapsed)
  assert.equal(clock.status().state, 'local')
  await clock.sync()
  for (const step of [-5000, 9000]) {
    elapsed += 1000
    t.mock.timers.setTime(start + elapsed + step)
    assert.equal(clock.current(), null)
    assert.equal(clock.status().state, 'holdover')
    assert.equal(clock.now(), start + elapsed + 654)
    await clock.sync()
    assert.equal(clock.current().offsetMs, 654 - step)
  }
  elapsed += 120001
  t.mock.timers.tick(120001)
  assert.equal(clock.current(), null)
  assert.equal(clock.now(), start + elapsed + 654)
})

function fixture(t, skew = 654) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start })
  t.mock.method(performance, 'now', () => Date.now() - start)
  const requests = []
  const data = { age: 275, skew }
  const clocks = createExchangeClocks({
    async fetchBinance(url, init) {
      requests.push([init.method, url.pathname])
      if (data.offline) throw Error('offline')
      return Response.json({ serverTime: Date.now() + data.skew })
    },
    async fetchHyperliquid(url, init) {
      requests.push([init.method, url.pathname, JSON.parse(init.body)])
      const at = Date.now() + skew
      return Response.json({ time: at - data.age }, { headers: { date: new Date(at).toUTCString() } })
    },
  })
  t.after(clocks.close)
  return { clocks, data, requests }
}

test('one background clock pair validates UTC independently of the last book and stops cleanly', async t => {
  const { clocks, requests } = fixture(t)
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.deepEqual(requests, [['GET', '/fapi/v1/time'], ['POST', '/info', { type: 'l2Book', coin: 'BTC' }]])
  assert.equal(clocks.status().hyperliquid.state, 'verified')
  assert.equal(clocks.hyperliquid.now(), Date.now() + 654)
  assert.equal(clocks.binance.now(), clocks.hyperliquid.now())
  t.mock.timers.tick(29000)
  await setImmediate()
  assert.equal(requests.length, 2)
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.equal(requests.length, 4)
  clocks.close()
  t.mock.timers.tick(130000)
  await setImmediate()
  assert.equal(requests.length, 4)
  assert.equal(clocks.status().hyperliquid.state, 'holdover')
  assert.equal(clocks.hyperliquid.now(), Date.now() + 654)
})

test('no false Hyperliquid confirmation from a stale book or conflicting time sources', async t => {
  const { clocks, data } = fixture(t)
  data.age = 20000
  assert.equal(await clocks.hyperliquid.sync(), false)
  assert.equal(clocks.status().hyperliquid.state, 'local')
  await clocks.binance.sync()
  assert.equal(clocks.status().hyperliquid.state, 'shared')
  data.age = 250
  data.skew = 3000
  await clocks.binance.sync()
  await clocks.hyperliquid.sync()
  assert.equal(clocks.status().hyperliquid.state, 'coarse')
  assert.equal(clocks.binance.now(), start + 3000)
  assert.ok(clocks.hyperliquid.now() >= start && clocks.hyperliquid.now() < start + 1000)
})

test('Hyperliquid signing uses calibrated expiry and retains strictly increasing signer nonces', async t => {
  const { clocks } = fixture(t)
  await clocks.binance.sync()
  await clocks.hyperliquid.sync()
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const sent = []
  const exchange = createHyperliquidExchanges({
    getStore: () => db, now: clocks.hyperliquid.now,
    async fetchExchange(url, init) {
      const { nonce, expiresAfter } = JSON.parse(init.body)
      sent.push([nonce, expiresAfter])
      return Response.json({ status: 'ok', response: { type: 'default' } })
    },
  })('testnet')
  const wallet = privateKeyToAccount('0x' + '1'.repeat(64))
  const action = { type: 'updateLeverage', asset: 0, isCross: true, leverage: 1 }
  await exchange.act({ wallet }, action)
  await exchange.act({ wallet }, action)
  assert.deepEqual(sent, [[start + 654, start + 15654], [start + 655, start + 15654]])
})
