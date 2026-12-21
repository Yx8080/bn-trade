import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { createFundingMonitor } from './funding-monitor.js'
import { createFundingVenues } from './funding-venues.js'
import { createFundingAnomalyApi } from './funding-anomaly-api.js'

const start = 1_800_000_000_000
const hour = 3_600_000
const url = 'http://localhost/api/monitor/funding-rates'
const instId = 'MEME-USDT-SWAP'
const meta = { instId, state: 'live', instCategory: '1', settleCcy: 'USDT', ruleType: 'normal' }
const context = { funding: '-0.0012', markPx: '0.00036' }
function pac(delta, other = {}) {
  const data = [['xyz', [context]], ['', [other, delta]]]
  return { channel: 'pac', data: deflateRawSync(JSON.stringify(data)).toString('base64') }
}
function rate(extra = {}) {
  const item = { instId, ts: String(Date.now()), fundingRate: '-0.0025', fundingTime: String(start + hour),
    nextFundingTime: String(start + 3 * hour), settState: 'settled', ...extra }
  return { arg: { channel: 'funding-rate', instId }, data: [item] }
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: start })
  const sockets = {}
  const alerts = []
  const anomalies = createFundingAnomalyApi(() => ({
    rules: () => null, record(event) { alerts.push(event); return true },
  }))
  t.after(() => anomalies.close())
  function socket(address) {
    const name = new URL(address).hostname
    const ws = { requests: [], readyState: 1,
      send(raw) { if (raw !== 'ping') this.requests.push(JSON.parse(raw)) },
      emit(message) { this.onmessage?.({ data: JSON.stringify(message) }) },
      close() { this.readyState = 3; this.onclose?.() },
    }
    sockets[name] = ws
    return ws
  }
  const env = {
    openMarkStream: socket, openHyperliquidSocket: socket,
    async fetchOkx(u) {
      if (u.pathname.endsWith('/mark-price')) return Response.json({ code: '0',
        data: [{ instId, markPx: '0.00035', ts: String(Date.now()) }] })
      return Response.json({ code: '0', data: [meta, { ...meta, instId: 'STOCK-USDT-SWAP', instCategory: '3' },
        { ...meta, instId: 'OLD-USDT-SWAP', state: 'suspend' }, { ...meta, instId: 'BTC-USD-SWAP', settleCcy: 'BTC' }] })
    },
    async fetchHyperliquid(u, init) {
      assert.deepEqual(JSON.parse(init.body), { type: 'metaAndAssetCtxs' })
      return Response.json([{ universe: [{ name: 'OLD', isDelisted: true }, { name: 'MEME' }] }, [context, context]])
    },
    async fetchBinance(u) {
      if (u.pathname.endsWith('/exchangeInfo')) return Response.json({ symbols: [
        { symbol: 'MEMEUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT' },
      ] })
      if (u.pathname.endsWith('/fundingInfo')) return Response.json([{ symbol: 'MEMEUSDT', fundingIntervalHours: 4 }])
      return Response.json([{ symbol: 'MEMEUSDT', nextFundingTime: start + hour,
        time: Date.now(), lastFundingRate: '0.0013', markPrice: '0.00034' }])
    },
  }
  return { env, anomalies, alerts, sockets }
}

test('mixed public snapshots leave Binance position prices and symbol-scoped SSE isolated', async t => {
  const { env, anomalies, sockets } = fixture(t)
  const monitor = createFundingMonitor(env, anomalies)
  t.after(() => monitor.close())
  const read = async () => (await monitor.handle(new Request(url))).json()
  await read()
  await setImmediate()
  t.mock.timers.tick(1000)
  await setImmediate()
  const ok = sockets['ws.okx.com'], hl = sockets['api.hyperliquid.xyz']
  assert.deepEqual(ok.requests, [{ op: 'subscribe', args: [{ channel: 'funding-rate', instId }] }])
  assert.deepEqual(hl.requests, [{ method: 'subscribe', subscription: { type: 'pac' } }])
  ok.emit(rate())
  ok.emit(rate({ fundingRate: '0.02', ts: String(start) }))
  hl.emit(pac(context))
  hl.emit(pac({ funding: '0.0011' }))
  const snapshot = await read()
  assert.deepEqual(snapshot.rows.map(x => [x.platform, x.symbol, x.rate, x.markPrice, x.intervalHours]), [
    ['binance', 'MEMEUSDT', 0.0013, '0.00034', 4],
    ['okx', instId, -0.0025, '0.00035', 2],
    ['hyperliquid', 'MEME', 0.0011, '0.00036', 1],
  ])
  assert.equal(snapshot.rows[2].nextFundingTime, start + hour)
  assert.equal(snapshot.feeds.okx.stale, false)
  assert.equal(snapshot.feeds.hyperliquid.source, 'websocket')
  assert.deepEqual([...await monitor.markPrices(['MEMEUSDT', instId, 'MEME'])], [['MEMEUSDT', 0.00034]])
  const reader = monitor.stream(new Request(url + '/stream?symbols=MEMEUSDT,MEME')).body.getReader()
  const message = new TextDecoder().decode((await reader.read()).value)
  const scoped = JSON.parse(message.split('data: ')[1])
  assert.deepEqual(scoped.rows.map(q => q.symbol), ['MEMEUSDT'])
  assert.equal(scoped.feeds, undefined)
  await reader.cancel()
  await monitor.close()
  assert.equal(hl.readyState, 3)
  assert.equal(ok.readyState, 3)
})

test('OKX processing does not advance funding or trigger a switch, settled 2h to 1h does', async t => {
  const { env, anomalies, alerts, sockets } = fixture(t)
  const { okx } = createFundingVenues(env, anomalies, () => {})
  t.after(() => okx.close())
  const signal = new AbortController().signal
  const tick = async elapsed => {
    t.mock.timers.tick(elapsed)
    okx.tick(Date.now(), signal)
    await setImmediate()
  }
  await tick(0)
  await tick(1000)
  const ws = sockets['ws.okx.com']
  ws.emit(rate())
  await tick(1000)
  ws.emit(rate({ settState: 'processing', nextFundingTime: String(start + 2 * hour) }))
  await tick(1000)
  assert.equal(okx.snapshot(Date.now()).rows[0].intervalHours, 2)
  assert.equal(alerts.length, 0)
  ws.emit(rate({ nextFundingTime: String(start + 2 * hour) }))
  await tick(1000)
  assert.deepEqual(alerts.map(v => [v.platform, v.kind, v.previousIntervalHours]), [['okx', 'interval', 2]])
  await tick(111_000)
  assert.equal(okx.snapshot(Date.now()).rows.length, 0)
  assert.equal(ws.readyState, 3)
  await tick(2000)
  assert.notEqual(sockets['ws.okx.com'], ws)
})

test('Hyperliquid rolls to the next UTC hour on its calibrated clock before the local hour', async t => {
  const { env, anomalies } = fixture(t)
  env.clocks = { hyperliquid: { now: () => Date.now() + 654 } }
  const { hyperliquid } = createFundingVenues(env, anomalies, () => {})
  t.after(() => hyperliquid.close())
  t.mock.timers.tick(hour - 500)
  hyperliquid.tick(Date.now(), new AbortController().signal)
  await setImmediate()
  const [row] = hyperliquid.snapshot(Date.now()).rows
  assert.equal(row.time, start + hour + 154)
  assert.equal(row.nextFundingTime, start + 2 * hour)
})

test('Hyperliquid rejects broken positional deltas, recovers via REST, and never reuses old socket contexts', async t => {
  const { env, anomalies, sockets } = fixture(t)
  const { hyperliquid: feed } = createFundingVenues(env, anomalies, () => {})
  t.after(() => feed.close())
  const signal = new AbortController().signal
  const tick = async elapsed => {
    t.mock.timers.tick(elapsed)
    feed.tick(Date.now(), signal)
    await setImmediate()
  }
  await tick(0)
  await tick(1000)
  const ws = sockets['api.hyperliquid.xyz']
  ws.emit(pac({ ...context, markPx: '12.0' }))
  assert.equal(feed.snapshot(Date.now()).rows[0].markPrice, '12.0')
  ws.emit({ channel: 'pac', data: deflateRawSync('[["",[{}]]]').toString('base64') })
  assert.equal(ws.readyState, 3)
  assert.equal(feed.snapshot(Date.now()).stale, true)
  await tick(10_000)
  assert.equal(feed.snapshot(Date.now()).source, 'rest')
  assert.equal(feed.snapshot(Date.now()).rows[0].markPrice, context.markPx)
  const replacement = sockets['api.hyperliquid.xyz']
  replacement.emit(pac({ funding: '0.002' }))
  assert.equal(replacement.readyState, 3)
  assert.equal(feed.snapshot(start + hour).rows.length, 0)
})
