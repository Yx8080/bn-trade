import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createFundingLive, fundingLivePath } from './funding-live.js'
import { createFundingMonitor } from './funding-monitor.js'
import { createBinanceWsApi } from './binance-ws-api.js'
import { createFundingOrderRest } from './binance-transport.js'
import { createFundingClock } from './exchange-clocks.js'
import { defaultSimulation } from '../src/funding-arbitrage.ts'

const due = 1_800_000_000_000
const symbol = 'ABCUSDT'
const manual = { ...defaultSimulation, action: 'preview', mode: 'manual', symbol, side: 'LONG', scheduledAt: due,
  amount: 100, leverage: 10 }
const hour = 3600000
const continuous = { ...manual, mode: 'continuous', maxLossUsdt: 5 }
// 既有任务继续覆盖原先按绝对费率排名的行为。预期净利润模式另用含账单的样本测试。
const rotating = { ...defaultSimulation, action: 'preview', mode: 'continuous', selection: 'auto', rankBy: 'rate',
  amount: 100, leverage: 10, minimumPercent: .5, maxLossUsdt: 5 }
const maximum = { ...rotating, leverageMode: 'max', leverage: null }
const url = 'http://localhost' + fundingLivePath
const fixture = (t, opts = {}) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: due - 30000 })
  // All exchange requests are intercepted. A real WebCrypto worker can
  // otherwise complete after the mock clock has jumped past the exit.
  t.mock.method(crypto.subtle, 'sign', async () => new ArrayBuffer(32))
  const db = createLocalOrderDb(':memory:')
  const user = db.accounts.bind('live', { issuer: 'live', uid: '123', apiKey: 'fake', apiSecret: 'fake', markets: ['futures'] })
  const sent = [], reads = [], commands = [], traffic = [], leverages = []
  const frames = [], receipts = new Map()
  let position = null
  let last
  function execute(params) {
    const entry = !sent.length || (opts.multiRound && !position)
    sent.push({ ...params, at: Date.now() })
    const outcome = entry ? opts.open : opts.closes?.shift()
    if (outcome === 'reject') return Response.json({ code: -4131, msg: 'Market order rejected.' }, { status: 400 })
    if (outcome === 'limit') return Response.json({ code: -1003, msg: 'Rate limit' }, { status: 429, headers: { 'Retry-After': '3' } })
    if (outcome === 'missing') throw Error('request lost')
    const executedQty = outcome === 'zero' ? '0' : outcome?.partial ?? (entry && opts.partial ? '6' : params.quantity)
    if (entry && executedQty !== '0') {
      position = { symbol: params.symbol, positionSide: params.positionSide,
        positionAmt: params.side === 'SELL' ? '-' + executedQty : executedQty, notional: '1000' }
    } else if (!entry && position) {
      const next = Number(position.positionAmt) + (params.side === 'SELL' ? -1 : 1) * Number(executedQty)
      position = next ? { ...position, positionAmt: String(next) } : null
    }
    last = { symbol: params.symbol, side: params.side, orderId: String(99 + sent.length), type: 'MARKET',
      avgPrice: outcome?.price ?? '100', updateTime: Date.now(), executedQty, positionSide: params.positionSide, clientOrderId: params.newClientOrderId,
      status: outcome?.status ?? (executedQty === params.quantity ? 'FILLED' : 'EXPIRED') }
    receipts.set(last.clientOrderId, { ...last, time: last.updateTime - 1 })
    if (entry ? opts.unknown : opts.unknownClose) throw Error('disconnected')
    return Response.json(last)
  }
  const quote = { symbol, rate: -.005, markPrice: '100', nextFundingTime: due }
  const market = opts.market ?? { start() {}, binanceQuote: name => name === symbol ? { ...quote, time: Date.now() } : opts.otherQuote?.(name),
    binanceCandidates: () => [{ ...quote, symbol: opts.winner ?? symbol, time: Date.now() }] }
  const scoped = (rows, address) => {
    const name = address.searchParams.get('symbol')
    return Response.json(name ? rows.filter(r => r.symbol === name) : rows)
  }
  const env = {
    clocks: { binance: opts.clock ?? {
      now: () => Date.now(),
      current: () => opts.noClock ? null : { offsetMs: 0, rttMs: 100 },
      status: () => ({ state: opts.noClock ? 'local' : 'synced', offsetMs: 0 }),
    } },
    orderStore: db, verifyConfiguredUser: () => {},
    openMarkStream: opts.openSocket,
    async fetchBinance(address, options) {
      const path = address.pathname
      traffic.push(options.method + ' ' + path)
      if (sent.length && opts.noReads && options.method === 'GET') throw Error('read interfaces offline')
      if (options.method === 'GET') reads.push(path)
      if (path.endsWith('positionSide/dual')) return Response.json({ dualSidePosition: !!opts.hedge })
      if (path.endsWith('exchangeInfo')) return Response.json({ symbols: (opts.symbols ?? [symbol]).map(symbol => ({ symbol, status: 'TRADING', quoteAsset: 'USDT',
        orderTypes: ['MARKET'], filters: ['LOT_SIZE','MARKET_LOT_SIZE'].map(filterType =>
          ({ filterType, minQty: '0.01', maxQty: '1000', stepSize: '0.01' })).concat([{ filterType: 'MIN_NOTIONAL', notional: '5' }]) })) })
      if (path.endsWith('leverageBracket')) {
        const name = address.searchParams.get('symbol')
        return Response.json((name ? [name] : opts.symbols ?? [symbol]).map(item => ({ symbol: item,
          brackets: opts.brackets?.(item) ?? [{ initialLeverage: 20, notionalCap: 10000, notionalFloor: 0 }] })))
      }
      if (path.endsWith('positionRisk')) {
        if (!position && sent.length >= 2 && opts.flatUnavailable) throw Error('offline')
        if (opts.riskSnapshot && !address.searchParams.has('symbol')) return opts.riskSnapshot()
        return scoped([...(opts.positions ?? []), ...(position ? [position] : [])], address)
      }
      if (path.endsWith('openOrders')) return scoped(opts.orders ?? [], address)
      if (path.endsWith('openAlgoOrders')) return scoped(opts.triggers ?? [], address)
      if (path.endsWith('account')) return Response.json({ assets: [{ asset: 'USDT', availableBalance: '1000' }] })
      if (path.endsWith('income')) {
        assert.equal(address.searchParams.get('incomeType'), 'FUNDING_FEE')
        assert.equal(address.searchParams.get('symbol'), symbol)
        assert.equal(address.searchParams.get('startTime'), String(due))
        assert.equal(address.searchParams.get('endTime'), String(due + 59999))
        return Response.json(opts.income ?? [])
      }
      if (path.endsWith('userTrades')) return Response.json(opts.trades?.(address.searchParams) ?? [])
      if (path.endsWith('aggTrades')) {
        assert.equal(options.method, 'GET')
        assert.equal(options.headers.has('X-MBX-APIKEY'), false)
        assert.equal(address.searchParams.has('signature'), false)
        assert.equal(address.searchParams.get('symbol'), symbol)
        const start = Number(address.searchParams.get('startTime'))
        return Response.json([{ T: start, m: start > due, p: '101' }])
      }
      if (path.endsWith('order') && options.method === 'GET') {
        if (opts.lookupOffline) throw Error('disconnected')
        if (opts.notFound) return Response.json({ code: -2013, msg: 'Order does not exist' }, { status: 400 })
        const id = address.searchParams.get('origClientOrderId')
        const order = receipts.get(id) ?? last
        assert.equal(id, order.clientOrderId)
        return Response.json(opts.wrongLookup ? { ...order, orderId: '999' } : order)
      }
      const params = Object.fromEntries(new URLSearchParams(options.body))
      commands.push(path)
      if (path.endsWith('leverage')) {
        leverages.push([params.symbol, Number(params.leverage)])
        return Response.json({ symbol: params.symbol, leverage: Number(params.leverage) })
      }
      if (path.endsWith('order')) return execute(params)
      throw Error('unexpected ' + path)
    },
  }
  if (opts.dedicatedRest) {
    env.fundingOrderRest = createFundingOrderRest({
      async fetch(url, init, onSent) {
        opts.dedicatedRest.push(init.method + ' ' + url.pathname)
        if (url.pathname === '/fapi/v1/time') return Response.json({ serverTime: Date.now() })
        onSent()
        return env.fetchBinance(url, init)
      },
      async close() {},
    }, env.clocks.binance.now)
    t.after(() => env.fundingOrderRest.close())
  }
  if (opts.ws) {
    const orderApi = leg => createBinanceWsApi(() => ({
      readyState: 1,
      send(frame) {
        const { method, params, id } = JSON.parse(frame)
        traffic.push('WS ' + method)
        frames.push({ leg, method, at: Date.now() })
        if (opts.ws === 'cold' || opts.coldLeg === leg) return
        let response
        try { response = method === 'ticker.book' ? Response.json({ symbol: params.symbol }) : execute(params) }
        catch { this.close(); return }
        response.json().then(data => this.onmessage?.({ data: JSON.stringify({
          id, status: response.status, [response.ok ? 'result' : 'error']: data,
        }) }))
      },
      close() { this.readyState = 3; this.onclose?.() },
    }), 'futures', env.clocks.binance.now)
    env.fundingOrderWs = orderApi('entry')
    env.fundingExitWs = orderApi('exit')
    t.after(() => { env.fundingOrderWs.close(); env.fundingExitWs.close() })
  }
  const create = () => createFundingLive(env, market)
  let service = create()
  t.after(async () => { await service.close(); db.close() })
  async function call(command, token = user.token, query = '') {
    const response = await service.handle(new Request(url + query, { method: command ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: command ? JSON.stringify({ environment: 'live', ...command }) : undefined }))
    return { status: response.status, ...await response.json() }
  }
  async function arm(input = manual) {
    const check = await call(input)
    assert.equal(check.status, 200, check.message)
    const command = { action: 'confirm', challenge: check.challenge, confirmLive: true, confirmContinuous: check.continuous }
    const result = await call(command)
    assert.equal(result.status, 200, result.message)
    return result.rows
  }
  async function at(ms) {
    t.mock.timers.tick(due + ms - Date.now())
    await setImmediate()
    return (await call()).rows[0]
  }
  function restoreLong(row) {
    db.fundingLive.add([row])
    position = { symbol, positionSide: 'LONG', positionAmt: row.entry.executedQty }
    last = { ...row.entry, updateTime: row.entry.exchangeAt }
    sent.push({ side: 'BUY', at: row.entrySentAt })
  }
  return { db, arm, at, call, sent, commands, reads, quote, restoreLong, traffic, leverages, frames,
    setPosition: value => { position = value }, restart: async time => {
      await service.close()
      if (time != null) t.mock.timers.setTime(time)
      service = create()
    } }
}

async function openOnce(f, input = manual) {
  await f.arm(input)
  await f.at(-11000)
  await f.at(-3000)
  return f.at(-2000)
}

test('restored hedge market exit uses the saved opening receipt directly at settlement +300 ms', async t => {
  const f = fixture(t, { hedge: true })
  f.restoreLong({ state: 'open', version: 0, id: 'replay', owner: 'uid:123', symbol, side: 'LONG', positionSide: 'LONG',
    openId: 'in', closeId: 'out', scheduledAt: due, openAt: due - 1000, closeAt: due + 300,
    entrySentAt: due - 988, entryAckAt: due - 258, remainingQty: '1309243',
    entry: { orderId: '100', clientOrderId: 'in', executedQty: '1309243', exchangeAt: due - 903, avgPrice: '0.0003821' } })
  await f.at(-258)
  const row = await f.at(300)
  assert.deepEqual(f.traffic, ['POST /fapi/v1/order', 'GET /fapi/v3/positionRisk'])
  assert.equal(row.exitForOrderId, row.entry.orderId)
  assert.notEqual(row.exit.orderId, row.entry.orderId)
  assert.equal(f.sent[1].newClientOrderId, 'out')
  assert.equal(f.sent[1].orderId, undefined)
  assert.equal(row.state, 'closed')
  assert.equal(row.attempts, 1)
  assert.equal(row.exitSentAt, due + 300)
  assert.deepEqual(f.sent.slice(1).map(o => [o.type, o.side, o.positionSide, o.quantity, o.at]),
    [['MARKET', 'SELL', 'LONG', '1309243', due + 300]])
})

test('no account or trade history read can block the scheduled exit or its first immediate retry', async t => {
  const opts = { closes: ['reject'], noReads: true }
  const f = fixture(t, opts)
  const open = await openOnce(f)
  f.traffic.length = 0
  await f.at(-300)
  assert.deepEqual(f.traffic, [])
  const row = await f.at(400)
  assert.equal(row.state, 'verifying')
  assert.equal(row.exitForOrderId, open.entry.orderId)
  assert.equal(row.attempts, 2)
  assert.deepEqual(f.traffic, ['POST /fapi/v1/order', 'POST /fapi/v1/order', 'GET /fapi/v3/positionRisk'])
  assert.equal(row.exit.executedQty, '10')
  opts.noReads = false
  assert.equal((await f.at(1100)).state, 'closed')
  assert.equal(f.sent.length, 3)
})

test('independent full exit is matched only as accounting evidence, with no invented close request or post-close drawdown', async t => {
  const entry = { event: 'entry', id: '101', orderId: '100', symbol, side: 'BUY', positionSide: 'LONG',
    qty: '10', price: '100', time: due - 903, commission: '0.50', commissionAsset: 'USDT', realizedPnl: '0' }
  const exit = { ...entry, id: '201', orderId: '900', side: 'SELL', price: '99', time: due + 30702, realizedPnl: '-10', commission: '0.495' }
  const f = fixture(t, { trades: () => [exit, entry] })
  const row = { state: 'closed', id: 'flat', owner: 'uid:123', symbol, side: 'LONG', positionSide: 'LONG',
    openId: 'entry', closeId: 'unused', scheduledAt: due, entrySentAt: due - 988, entryAckAt: due - 258,
    entry: { orderId: '100', executedQty: '10', avgPrice: '100' }, remainingQty: '0', flatAt: due + 33416 }
  f.db.fundingLive.add([row])
  f.db.fundingLive.recordIncome(row.owner, due, [{ symbol, time: due + 315, asset: 'USDT', incomeType: 'FUNDING_FEE', income: '2' }], due + 62000)
  const pnl = f.db.fundingLive.pnl
  pnl.record(row, 'entry')
  for (const [time, bid] of [[due + 30300, '99'], [due + 32000, '70']]) {
    pnl.record({ ...row, remainingQty: '10' }, 'book', { time, bids: [[bid, '100']] })
  }
  pnl.flush()
  await f.at(70000)
  await setImmediate()
  const report = (await f.call()).rows[0]
  assert.equal(report.exitSentAt, undefined)
  assert.equal(report.exit, undefined)
  assert.equal(f.sent.length, 0)
  assert.equal(report.pnl.externalExit.time, exit.time)
  assert.equal(report.pnl.fillTimes?.exit, undefined)
  assert.equal(report.pnl.totals[0].net, -8.995)
  assert.equal(report.pnl.low, -10)
  await f.restart()
  const detail = await f.call(undefined, undefined, '?pnl=flat')
  assert.deepEqual(detail.points.map(p => p.event), ['external','book','entry'])
  assert.equal(detail.trades.length, 2)
  assert.equal(detail.samples, 1)
})

test('live P&L records both signs, partial reductions, each actual fill and funding exactly once, scoped by owner', async t => {
  let ws
  const opts = { closes: [{ partial: '4', price: '102' }, 'reject', { price: '99' }],
    openSocket: () => (ws = { readyState: 1, close() { this.readyState = 3 } }) }
  const f = fixture(t, opts)
  const row = await openOnce(f)
  const query = '?pnl=' + row.id
  const detail = async () => f.call(undefined, undefined, query)
  const book = async (at, price) => {
    await f.at(at)
    ws.onmessage({ data: JSON.stringify({ e: 'depthUpdate', s: symbol, T: Date.now(), E: Date.now(),
      b: [[String(price), '20']], a: [[String(price + 1), '20']] }) })
    await setImmediate()
  }
  await book(-1200, 98)
  await book(-300, 101)
  assert.equal((await f.at(400)).state, 'retrying')
  await book(500, 97)
  const half = await detail()
  assert.deepEqual([half.high, half.low, half.last.remaining, half.last.realized, half.last.floating], [10, -20, '6', 8, -18])
  assert.deepEqual([half.highAt, half.lowAt], [due - 300, due - 1200])
  assert.equal((await f.at(950)).state, 'closed')
  await setImmediate()
  assert.equal(ws.readyState, 1)
  await book(999, 105)
  await book(1995, 102)
  await book(5000, 80)
  await book(5001, 70)
  assert.equal(ws.readyState, 3)
  const rate = { symbol, fundingTime: due + 2, fundingRate: '-0.001', markPrice: '100' }
  f.db.fundingLatency.rates(due, [{ ...rate, symbol: 'XYZUSDT' }])
  f.db.fundingLatency.rates(due - hour, [{ ...rate, fundingTime: due - hour + 1 }])
  const closed = await detail()
  assert.equal(closed.settlement.fundingAt, null)
  assert.equal(closed.settlement.incomeTimes, null)
  f.db.fundingLatency.rates(due, [rate], { sentAt: due + 2000, receivedAt: due + 3056 })
  const published = await detail()
  assert.equal(published.settlement.fundingAt, due + 2)
  assert.equal(published.settlement.incomeTimes, null)
  assert.deepEqual(closed.settlement.continuation.map(b => [b.time - due, b.floating]), [[999, 50], [1995, 20], [5000, -200]])
  assert.deepEqual([closed.high, closed.low, closed.samples, closed.total], [10, -20, 3, 6])
  assert.deepEqual(closed.points.map(p => p.event), ['exit','book','exit','book','book','entry'])
  assert.deepEqual([closed.last.remaining, closed.last.realized, closed.totals], ['0', 2, null])
  const other = f.db.accounts.bind('live', { issuer: 'live', uid: '456', apiKey: 'other', apiSecret: 'fake', markets: ['futures'] })
  assert.equal((await f.call(undefined, other.token, query)).status, 404)
  assert.equal((await f.call(undefined, 'invalid', query)).status, 401)
  const fill = (i, quantity, realized, fee, feeAsset = 'USDT') => {
    const intent = f.sent[i]
    const order = f.db.platform.latest({ environment: 'live', market: 'futures', userId: row.owner, clientOrderId: intent.newClientOrderId })
    f.db.platform.saveFills(order, [{ id: String(i + 10), quantity, time: intent.at, price: 100, quote: 100 * Number(quantity),
      realized, realizedAsset: 'USDT', fee, feeAsset }], Date.now())
  }
  fill(0, '10', 0, .5)
  fill(1, '4', 8.01, .2)
  assert.equal((await detail()).totals, null)
  assert.equal((await detail()).fillTimes, undefined)
  fill(3, '6', -6, .001, 'BNB')
  assert.deepEqual((await detail()).totals[0], { asset: 'USDT', gross: 2.01, fee: .7, funding: null, net: 1.31 })
  await f.at(60500)
  await f.call({ action: 'income', id: row.id })
  assert.deepEqual((await detail()).settlement.incomeTimes, [])
  opts.income = [{ symbol, asset: 'USDT', income: '-0.25', time: due + 11, incomeType: 'FUNDING_FEE' }]
  for (let i = 0; i < 2; i++) await f.call({ action: 'income', id: row.id })
  await f.restart()
  const final = await detail()
  assert.equal(final.settlement.fundingAt, due + 2)
  assert.deepEqual(final.settlement.incomeTimes, [due + 11])
  assert.deepEqual(final.settlement.exit, { time: f.sent[3].at, realized: 2.01 })
  assert.deepEqual(final.settlement.continuation, closed.settlement.continuation)
  assert.equal(final.trades.length, 3)
  assert.deepEqual(final.fillTimes, { entry: { first: f.sent[0].at, last: f.sent[0].at },
    exit: { first: f.sent[1].at, last: f.sent[3].at } })
  assert.deepEqual(final.totals, [{ asset: 'USDT', gross: 2.01, fee: .7, funding: -.25, net: 1.06 },
    { asset: 'BNB', gross: 0, fee: .001, funding: 0, net: -.001 }])
  assert.equal(f.sent.length, 4)
})

test('late receipts use exchange times, retain only in-position depth and never duplicate the opening at restart', async t => {
  let ws
  const f = fixture(t, { unknown: true, unknownClose: true, openSocket: () => (ws = { readyState: 1, close() { this.readyState = 3 } }) })
  const book = (at, bid) => {
    ws.onmessage({ data: JSON.stringify({ e: 'depthUpdate', s: symbol, T: due + at, E: due + at,
      b: [[String(bid), '20']], a: [[String(bid + 1), '20']] }) })
  }
  const opening = await openOnce(f)
  assert.equal(opening.state, 'opening')
  await f.at(-1900)
  book(-2010, 70)
  book(-1900, 101)
  assert.equal((await f.at(-1500)).state, 'open')
  await f.restart()
  await f.at(-500)
  book(-500, 99)
  assert.equal((await f.at(400)).state, 'closing')
  book(350, 102)
  await f.at(510)
  book(500, 80)
  assert.equal((await f.at(1000)).state, 'closed')
  await setImmediate()
  const page = await f.call(undefined, undefined, '?pnl=' + opening.id)
  assert.deepEqual(page.settlement.continuation.map(b => [b.time - due, b.floating]), [[500, -200]])
  assert.deepEqual(page.settlement.exit, { time: due + 400, realized: 0 })
  await f.at(6600)
  assert.equal(ws.readyState, 3)
  assert.deepEqual(page.points.map(p => [p.time - due, p.event, p.floating]), [
    [400, 'exit', null], [350, 'book', 20], [-500, 'book', -10], [-1900, 'book', 10], [-2000, 'entry', null],
  ])
  assert.equal(f.sent.length, 2)
})

test('a failed P&L writer cannot delay or stop a timed close and its immediate retry', async t => {
  const f = fixture(t, { closes: ['reject'] })
  f.db.fundingLive.pnl.record = () => { throw Error('no storage') }
  await openOnce(f)
  const row = await f.at(400)
  assert.equal(row.state, 'closed')
  assert.equal(row.pnl.error, true)
  assert.deepEqual(f.sent.map(o => o.at - due), [-2000, 400, 400])
})

for (const open of ['reject', 'zero']) {
  test('failed opening is final and never retried after restart: ' + open, async t => {
    const f = fixture(t, { open })
    const failed = await openOnce(f)
    assert.equal(failed.state, 'failed')
    assert.match(failed.reason, /开仓失败/)
    await f.restart()
    assert.equal((await f.at(65000)).state, 'failed')
    assert.equal(f.sent.length, 1)
    assert.ok(!f.reads.includes('/fapi/v1/order'))
  })
}

for (const first of ['reject', 'zero', { partial: '4' }]) {
  test('immediate market retry closes the exact receipt residual: ' + JSON.stringify(first), async t => {
    const f = fixture(t, { closes: [first] })
    await openOnce(f)
    f.traffic.length = 0
    const row = await f.at(400)
    assert.deepEqual(f.traffic, ['POST /fapi/v1/order', 'POST /fapi/v1/order', 'GET /fapi/v3/positionRisk'])
    assert.equal(row.state, 'closed', JSON.stringify(row))
    assert.equal(row.remainingQty, '0')
    assert.equal(row.flatAt, due + 400)
    assert.equal(row.attempts, 2)
    assert.equal(row.closeIssues[0].clientOrderId, f.sent[1].newClientOrderId)
    assert.deepEqual(f.sent.slice(1).map(o => [o.type, o.reduceOnly, o.at, o.quantity]),
      [['MARKET', 'true', due + 400, '10'], ['MARKET', 'true', due + 400, first.partial ? '6' : '10']])
    assert.equal(new Set(f.sent.map(o => o.newClientOrderId)).size, 3)
  })
}

test('retries survive restart and the old one-minute deadline without reopening or touching the other hedge side', async t => {
  const f = fixture(t, { hedge: true, closes: [{ partial: '3' }, 'reject', 'reject'] })
  await openOnce(f)
  assert.equal((await f.at(400)).state, 'retrying')
  assert.equal((await f.call(manual)).status, 409)
  await f.restart()
  assert.equal((await f.at(900)).state, 'retrying')
  const row = await f.at(65000)
  assert.equal(row.state, 'closed', JSON.stringify(row))
  assert.deepEqual(f.sent.slice(1).map(o => o.quantity), ['10', '7', '7', '7'])
  assert.ok(f.sent.slice(1).every(o => o.side === 'SELL' && o.positionSide === 'LONG' && !o.reduceOnly))
})

test('neither a lost acknowledgement nor a failed flat check sends a duplicate exit', async t => {
  const opts = { unknownClose: true, lookupOffline: true, flatUnavailable: true }
  const f = fixture(t, opts)
  await openOnce(f)
  assert.equal((await f.at(400)).state, 'closing')
  await f.restart()
  assert.equal((await f.at(31000)).state, 'closing')
  opts.lookupOffline = false
  assert.equal((await f.at(65000)).state, 'verifying')
  opts.flatUnavailable = false
  assert.equal((await f.at(67000)).state, 'closed')
  assert.equal(f.sent.length, 2)
})

test('a missing close needs repeated negative lookups beyond the signing window plus a verified position', async t => {
  const f = fixture(t, { closes: ['missing'], notFound: true })
  await openOnce(f)
  assert.equal((await f.at(400)).state, 'closing')
  assert.equal((await f.at(1500)).state, 'closing')
  assert.equal((await f.at(7000)).state, 'closing')
  assert.equal(f.sent.length, 2)
  assert.equal((await f.at(9000)).state, 'closed')
  assert.equal(f.sent.length, 3)
})

test('rate-limited close respects Retry-After before rechecking and closing', async t => {
  const f = fixture(t, { closes: ['limit'] })
  await openOnce(f)
  assert.equal((await f.at(400)).state, 'retrying')
  assert.equal((await f.at(3200)).state, 'retrying')
  assert.equal(f.sent.length, 2)
  assert.equal((await f.at(3600)).state, 'closed')
})

test('live orders require an authenticated user and a single-use preview of an explicit live plan', async t => {
  const f = fixture(t)
  assert.equal((await f.call(manual, 'invalid')).status, 401)
  assert.equal((await f.call({ ...manual, environment: 'paper' })).status, 409)
  assert.equal((await f.call({ ...manual, leverage: 50 })).status, 409)
  const preview = await f.call(manual)
  assert.equal(preview.estimatedQuantity, '10')
  assert.equal((await f.call({ action: 'confirm', challenge: preview.challenge })).status, 409)
  assert.deepEqual(f.commands, [])
  const command = { action: 'confirm', challenge: preview.challenge, confirmLive: true }
  const result = await f.call({ ...command, amount: 3000 })
  assert.equal(result.rows[0].amount, 100)
  assert.equal((await f.call(command)).status, 409)
  assert.equal((await f.call({ action: 'cancel', id: result.rows[0].id })).rows[0].state, 'cancelled')
  await f.at(1000)
  assert.deepEqual(f.commands, [])
})

test('live manual path respects exchange timing, isolates the position and closes the actual partial size reduce-only', async t => {
  const f = fixture(t, { partial: true })
  await f.arm()
  await f.at(-11000)
  await f.at(-3000)
  assert.equal(f.sent.length, 0)
  let row = await f.at(-2000)
  assert.equal(row.state, 'open', JSON.stringify(row))
  assert.equal(f.sent[0].quantity, '10')
  assert.equal(f.sent[0].side, 'BUY')
  assert.equal(f.sent[0].at, due - 2000)
  await f.restart()
  await f.at(-300)
  assert.equal(f.sent.length, 1)
  row = await f.at(400)
  assert.equal(row.state, 'closed', JSON.stringify(row))
  assert.equal(f.sent[1].side, 'SELL')
  assert.equal(f.sent[1].reduceOnly, 'true')
  assert.equal(f.sent[1].at, due + 400)
  assert.equal(f.sent[1].quantity, '6')
  for (const params of f.sent) {
    assert.equal(params.type, 'MARKET')
    for (const key of ['feePercent', 'slippagePercent', 'price']) assert.ok(!(key in params))
  }
  assert.notEqual(f.sent[1].newClientOrderId, f.sent[0].newClientOrderId)
  await f.at(3000)
  assert.equal(f.sent.length, 2)
})

const wsPlan = { ...manual, orderChannel: 'ws' }
const submissions = f => f.traffic.filter(item => item === 'WS order.place' || item === 'POST /fapi/v1/order')

for (const orderChannel of ['rest', 'ws']) {
  for (const closeAfterMs of [210, 123210]) {
    test(orderChannel + ' schedules and signs on exchange time even when calibration expires, close +' + closeAfterMs, async t => {
      const skew = 654
      const clock = createFundingClock(async () => ({ serverTime: Date.now() + skew }), () => Date.now())
      const f = fixture(t, { clock, ws: orderChannel === 'ws' })
      await clock.sync()
      const at = ms => f.at(ms - skew)
      await f.arm({ ...manual, orderChannel, openBeforeMs: 3000, closeAfterMs })
      await at(-12000)
      await at(-4200)
      await at(-3001)
      assert.equal(f.sent.length, 0)
      await at(-3000)
      if (closeAfterMs > 120000) await at(closeAfterMs - 5000) // WS warm-up
      await at(closeAfterMs - 550)
      await at(closeAfterMs - 1)
      assert.equal(f.sent.length, 1)
      const row = await at(closeAfterMs)
      assert.equal(row.state, 'closed')
      assert.equal(row.exitChannel, orderChannel)
      assert.equal(clock.status().state, closeAfterMs > 120000 ? 'holdover' : 'synced')
      assert.deepEqual(f.sent.map(p => [p.at + skew - due, Number(p.timestamp) - due]),
        [[-3000, -3000], [closeAfterMs, closeAfterMs]])
      assert.deepEqual([row.entrySentAt - due, row.exitSentAt - due], [-3000, closeAfterMs])
    })
  }
}

test('an expired anchor can keep time but cannot authorize an opening', async t => {
  const clock = createFundingClock(async () => ({ serverTime: Date.now() + 654 }), () => Date.now())
  const f = fixture(t, { clock })
  await clock.sync()
  t.mock.timers.tick(121000)
  assert.equal(clock.now(), Date.now() + 654)
  assert.equal((await f.call({ ...manual, scheduledAt: due + hour })).status, 409)
  assert.equal(f.sent.length, 0)
})

for (const hedge of [false, true]) {
  test('prewarmed WS journals the real channels, sends at both deadlines and exits only the fill, hedge=' + hedge, async t => {
    const f = fixture(t, { ws: true, hedge, partial: true })
    const entry = await openOnce(f, wsPlan)
    assert.equal(entry.entryChannel, 'ws')
    await f.at(-300)
    const row = await f.at(400)
    assert.equal(row.state, 'closed')
    assert.equal(row.exitChannel, 'ws')
    assert.deepEqual(f.frames.filter(r => r.method === 'order.place').map(r => r.leg), ['entry', 'exit'])
    for (const leg of ['entry', 'exit']) {
      const trace = row[leg + 'Timing']
      assert.ok(f.frames.some(r => r.leg === leg && r.method === 'ticker.book' && r.at < row.openAt))
      assert.ok(trace.warm.readyAt < trace.triggeredAt)
      assert.equal(trace.triggeredAt, leg === 'entry' ? row.openAt : row.closeAt)
      assert.ok(trace.signedAt >= trace.signAt && trace.dispatchedAt >= trace.journaledAt)
      assert.ok(trace.responseAt >= trace.dispatchedAt)
      assert.ok(trace.exchangeAt === row[leg].exchangeAt)
    }
    assert.deepEqual(submissions(f), ['WS order.place', 'WS order.place'])
    assert.ok(f.traffic.indexOf('WS ticker.book') < f.traffic.indexOf('WS order.place'))
    assert.deepEqual(f.sent.map(p => [p.at, p.side, p.quantity, p.newClientOrderId, p.newOrderRespType]), [
      [due - 2000, 'BUY', '10', row.openId, 'RESULT'], [due + 400, 'SELL', '6', row.closeId, 'RESULT'],
    ])
    assert.equal(f.sent[1].positionSide, hedge ? 'LONG' : 'BOTH')
    assert.equal(f.sent[1].reduceOnly, hedge ? undefined : 'true')
  })
}

test('prewarmed REST backup carries only the unready leg, separate from preflight and account reads', async t => {
  const dedicatedRest = []
  const f = fixture(t, { ws: true, coldLeg: 'exit', dedicatedRest })
  await f.arm(wsPlan)
  for (const ms of [-11000, -4200, -3000, -2000, -1400, -300]) await f.at(ms)
  const row = await f.at(400)
  assert.deepEqual(dedicatedRest, ['GET /fapi/v1/time', 'GET /fapi/v1/time', 'POST /fapi/v1/order'])
  assert.equal(row.entryTiming.restWarm.readyAt, due - 4200)
  assert.equal(row.exitTiming.restWarm.readyAt, due - 1400)
  assert.equal(row.exitTiming.writtenAt, due + 400)
  assert.deepEqual([row.entryChannel, row.exitChannel], ['ws','rest'])
  assert.equal(row.state, 'closed')
  assert.equal(f.sent.length, 2)
})

for (const coldLeg of ['entry', 'exit']) {
  test('only the unready connection falls back to REST at the deadline: ' + coldLeg, async t => {
    const f = fixture(t, { ws: true, coldLeg })
    await openOnce(f)
    await f.at(-300)
    const row = await f.at(400)
    assert.equal(row.state, 'closed')
    assert.equal(row.orderChannel, 'ws')
    for (const leg of ['entry','exit']) {
      assert.equal(row[leg + 'Channel'], leg === coldLeg ? 'rest' : 'ws')
      assert.equal(!!row[leg + 'Timing'].fallback, leg === coldLeg)
    }
    assert.deepEqual(f.sent.map(o => o.at), [row.openAt, row.closeAt])
    assert.equal(new Set(f.sent.map(o => o.newClientOrderId)).size, 2)
  })
}

test('after flatness, signed lookups recover creation time for each fill without another submission', async t => {
  const f = fixture(t, { ws: true, closes: [{ partial: '4' }] })
  await openOnce(f)
  await f.at(-300)
  const closed = await f.at(400)
  assert.equal(closed.state, 'closed')
  assert.equal(closed.attempts, 2)
  assert.ok(!f.reads.includes('/fapi/v1/order'))
  await f.restart()
  const enriched = await f.at(10000)
  assert.equal(enriched.entryTiming.createdAt, closed.entry.exchangeAt - 1)
  assert.equal(enriched.exitTiming.createdAt, closed.exit.exchangeAt - 1)
  assert.equal(enriched.closeIssues[0].timing.createdAt, closed.closeIssues[0].timing.exchangeAt - 1)
  assert.equal(enriched.timingCheckAt, undefined)
  assert.equal(enriched.exitTiming.verifyAt, closed.flatAt)
  assert.equal(f.reads.filter(path => path === '/fapi/v1/order').length, 3)
  assert.deepEqual(f.sent.map(o => o.quantity), ['10','10','6'])
  assert.deepEqual(enriched.exit, closed.exit)
  assert.deepEqual(enriched.entry, closed.entry)
  assert.doesNotMatch(JSON.stringify(enriched), /fixture-secret|apiSecret|apiKey|signature|fake/)
})

test('timing lookup failures and mismatched orders cannot overwrite fills or reopen a closed plan', async t => {
  const opts = { ws: true, wrongLookup: true }
  const f = fixture(t, opts)
  await openOnce(f)
  await f.at(-300)
  const closed = await f.at(400)
  const failed = await f.at(10000)
  assert.equal(failed.entryTiming.createdAt, undefined)
  assert.equal(failed.exitTiming.createdAt, undefined)
  assert.ok(failed.timingCheckAt > Date.now())
  opts.wrongLookup = false
  opts.lookupOffline = true
  await f.at(50000)
  const final = await f.at(90000)
  assert.equal(final.timingCheckAt, undefined)
  assert.equal(final.timingChecks, 3)
  assert.equal(final.state, 'closed')
  assert.deepEqual(final.exit, closed.exit)
  assert.equal(f.sent.length, 2)
})

for (const orderChannel of ['ws', 'rest', undefined]) {
  test('a cold WS never delays REST and only explicit REST skips new plan warming, preference=' + orderChannel, async t => {
    const f = fixture(t, { ws: 'cold' })
    await openOnce(f, { ...manual, orderChannel })
    await f.at(-300)
    const row = await f.at(400)
    assert.equal(row.state, 'closed')
    assert.equal(f.traffic.includes('WS ticker.book'), orderChannel !== 'rest')
    assert.equal(!!row.exitTiming.fallback, orderChannel !== 'rest')
    assert.ok(row.exitTiming.headersAt >= row.exitTiming.dispatchedAt)
    assert.deepEqual([row.entryChannel, row.exitChannel], ['rest','rest'])
    assert.deepEqual(submissions(f), ['POST /fapi/v1/order', 'POST /fapi/v1/order'])
    assert.deepEqual(f.sent.map(p => p.at), [due - 2000, due + 400])
  })
}

for (const leg of ['entry', 'exit']) {
  test('connection lost after WS ' + leg + ' uses the original ID across restart without reposting', async t => {
    const f = fixture(t, { ws: true, unknown: leg === 'entry', unknownClose: leg === 'exit' })
    const entry = await openOnce(f, wsPlan)
    if (leg === 'entry') {
      assert.equal(entry.state, 'opening')
      await f.restart()
      assert.equal((await f.at(-1400)).state, 'open')
    }
    await f.at(-300)
    const row = await f.at(400)
    if (leg === 'exit') {
      assert.equal(row.state, 'closing')
      await f.restart()
    }
    const closed = await f.at(1000)
    assert.equal(closed.state, 'closed')
    assert.ok(f.reads.includes('/fapi/v1/order'))
    assert.deepEqual(submissions(f), ['WS order.place', 'WS order.place'])
    assert.equal(closed[leg + 'Timing'].lookups, 1)
    assert.ok(closed[leg + 'Timing'].lookupDoneAt >= closed[leg + 'Timing'].failedAt)
    assert.deepEqual(f.sent.map(p => p.newClientOrderId), [closed.openId, closed.closeId])
  })
}

test('explicit WS rejection permits a separately journaled reducing retry with a fresh ID', async t => {
  const f = fixture(t, { ws: true, closes: ['reject'] })
  await openOnce(f, wsPlan)
  await f.at(-300)
  const row = await f.at(400)
  assert.equal(row.state, 'closed')
  assert.deepEqual(submissions(f), ['WS order.place', 'WS order.place', 'POST /fapi/v1/order'])
  assert.equal(row.closeIssues[0].channel, 'ws')
  assert.ok(row.closeIssues[0].timing.responseAt)
  assert.equal(row.exitTiming.fallback, 'unverified')
  assert.equal(row.exitChannel, 'rest')
  assert.notEqual(f.sent[1].newClientOrderId, f.sent[2].newClientOrderId)
  assert.equal(f.sent[2].reduceOnly, 'true')
})

test('each confirmed plan owns its threshold and channel independently of the next draft', async t => {
  const f = fixture(t)
  assert.equal((await f.call({ ...manual, orderChannel: 'bad' })).status, 409)
  const preview = await f.call({ ...wsPlan, minimumPercent: .5 })
  assert.equal(preview.status, 200)
  const result = await f.call({ action: 'confirm', challenge: preview.challenge, confirmLive: true,
    minimumPercent: .05, orderChannel: 'rest' })
  assert.equal(result.status, 200)
  f.quote.nextFundingTime += hour
  await f.arm({ ...manual, scheduledAt: due + hour, minimumPercent: .1, orderChannel: 'rest' })
  await f.restart()
  const { rows } = await f.call()
  assert.deepEqual(rows.map(r => [r.scheduledAt, r.minimumPercent, r.orderChannel]),
    [[due + hour, .1, 'rest'], [due, .5, 'ws']])
  assert.deepEqual(f.sent, [])
})

test('automatic plan is bounded, resolves uncertain entry by id and closes with hedge position side', async t => {
  const f = fixture(t, { hedge: true, unknown: true })
  const rows = await f.arm({ ...manual, mode: 'auto', rankBy: 'rate', rounds: 2, symbol: 'IGNOREDUSDT' })
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => !row.symbol))
  await f.at(-11000)
  await f.at(-3100)
  await f.at(-2000)
  await f.at(-1300)
  await f.at(-250)
  await f.at(400)
  assert.deepEqual(f.sent.map(p => [p.symbol, p.side, p.positionSide, p.reduceOnly]),
    [[symbol, 'BUY', 'LONG', undefined], [symbol, 'SELL', 'LONG', undefined]])
  assert.ok(f.reads.includes('/fapi/v1/order'))
  const stopped = await f.call({ action: 'stopAuto' })
  assert.deepEqual(stopped.rows.map(row => row.state), ['cancelled', 'closed'])
})

test('continuous preview requires its own consent and positive loss budget, and cannot supersede another plan', async t => {
  const f = fixture(t)
  assert.equal((await f.call({ ...continuous, symbol: undefined })).status, 409)
  assert.equal((await f.call({ ...continuous, symbol: 'UNKNOWNUSDT' })).status, 409)
  assert.equal((await f.call({ ...continuous, scheduledAt: due + hour })).status, 409)
  for (const maxLossUsdt of [undefined, null, 0, -1, '10', 1e-9]) {
    assert.equal((await f.call({ ...continuous, maxLossUsdt })).status, 409)
  }
  assert.equal((await f.call({ ...continuous, rounds: 3 })).status, 409)
  assert.equal((await f.call({ ...continuous, openBeforeMs: hour - 10000 })).status, 409)
  const preview = await f.call(continuous)
  assert.equal(preview.rounds, null)
  assert.equal(preview.lastAt, null)
  const command = { action: 'confirm', challenge: preview.challenge, confirmLive: true }
  assert.equal((await f.call(command)).status, 409)
  assert.deepEqual(f.db.fundingLive.active(), [])
  const armed = await f.call({ ...command, confirmContinuous: true, maxLossUsdt: 500, amount: 2000 })
  const [first] = armed.rows
  assert.ok(first.seriesId && first.continuous && first.task)
  assert.equal(first.symbol, symbol)
  assert.equal(first.automatic, false)
  assert.deepEqual([first.maxLossUsdt, first.amount, first.scheduledAt], [5, 100, due])
  const duplicate = await f.call(continuous)
  assert.equal((await f.call({ ...command, challenge: duplicate.challenge, confirmContinuous: true })).status, 409)
  const other = f.db.accounts.bind('live', { issuer: 'live', uid: '456', apiKey: 'other', apiSecret: 'fake', markets: ['futures'] })
  const stop = { action: 'stopContinuous', seriesId: first.seriesId }
  assert.equal((await f.call(stop, other.token)).status, 409)
  assert.equal(f.db.fundingLive.active().length, 1)
  assert.equal((await f.call(stop)).rows[0].state, 'cancelled')
  await f.arm({ ...manual, mode: 'auto', rounds: 2 })
  assert.equal((await f.call(stop)).status, 409)
  const replacement = await f.call(continuous)
  assert.equal((await f.call({ ...command, challenge: replacement.challenge, confirmContinuous: true })).status, 409)
  assert.equal(f.db.fundingLive.active().length, 2)
  assert.deepEqual(f.commands, [])
})

test('one continuous task keeps the selected contract over 4h settlements, skips low rates and never follows the ranking', async t => {
  const f = fixture(t, { closes: ['reject'], winner: 'OTHERUSDT' })
  const [first] = await f.arm({ ...continuous, minimumPercent: 0.55, orderChannel: 'ws' })
  f.quote.rate = -0.005499999999999
  const next = await f.at(-11000)
  assert.deepEqual(f.commands, [])
  const skipped = f.db.fundingLive.history(first.owner).find(r => r.state === 'skipped')
  assert.equal(skipped.symbol, symbol)
  assert.equal(skipped.roundNumber, 1)
  assert.deepEqual([next.id, next.awaitingNext, next.minimumPercent, next.maxLossUsdt, next.seriesId], [first.id, true, 0.55, 5, first.seriesId])
  assert.equal(next.orderChannel, 'ws')
  assert.equal(next.symbol, symbol)
  assert.equal(next.openId, undefined)
  const interval = 4 * hour
  f.quote.nextFundingTime = due + interval
  f.quote.rate = 0.0055
  const waiting = await f.at(1500)
  assert.deepEqual([waiting.id, waiting.scheduledAt], [first.id, due + interval])
  await f.restart(due + hour - 12000)
  await f.at(hour - 2000)
  assert.deepEqual(f.commands, [])
  await f.restart(due + interval - 12000)
  await f.at(interval - 11000)
  await f.at(interval - 3000)
  await f.at(interval - 2000)
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].side, 'SELL')
  assert.equal(f.sent[0].symbol, symbol)
  assert.equal(f.db.fundingLive.active().filter(r => r.state === 'waiting').length, 1)
  const stopped = await f.call({ action: 'stopContinuous', seriesId: first.seriesId })
  assert.equal(stopped.rows.find(r => r.id === first.id).state, 'cancelled')
  const opened = stopped.rows.find(r => r.state === 'open')
  assert.equal(opened.roundNumber, 2)
  assert.notEqual(opened.id, skipped.id)
  assert.notEqual(opened.openId, skipped.openId)
  await f.restart()
  await f.at(interval - 300)
  await f.at(interval + 400)
  assert.deepEqual(f.sent.map(r => r.side), ['SELL','BUY','BUY'])
  assert.equal(f.db.fundingLive.read(opened.owner, opened.id).state, 'closed')
  assert.deepEqual(f.db.fundingLive.active(), [])
})

test('a long interruption waits for a fresh next settlement without sending or replaying missed hours', async t => {
  const f = fixture(t)
  const [first] = await f.arm(continuous)
  await f.restart(due + 27 * hour + 3000)
  t.mock.timers.tick(500)
  await setImmediate()
  assert.equal(f.db.fundingLive.active()[0].awaitingNext, true)
  f.quote.nextFundingTime = due + 32 * hour
  t.mock.timers.tick(500)
  await setImmediate()
  const active = f.db.fundingLive.active()
  assert.equal(active.length, 1)
  assert.equal(active[0].scheduledAt, due + 32 * hour)
  assert.equal(active[0].id, first.id)
  assert.equal(active[0].seriesId, first.seriesId)
  assert.equal(active[0].confirmedAt, first.confirmedAt)
  assert.equal(f.db.fundingLive.history(first.owner).length, 2)
  assert.equal(f.db.fundingLive.history(first.owner)[1].state, 'skipped')
  assert.deepEqual(f.commands, [])
})

async function closeWithFills(f, plan, realized, feeAsset = 'USDT') {
  const rows = await f.arm(plan)
  const initial = rows.at(-1)
  await f.at(-11000)
  await f.at(-3000)
  await f.at(-2000)
  await f.at(400)
  await setImmediate()
  const first = f.db.fundingLive.history(initial.owner).find(r => r.scheduledAt === due && !r.task)
  assert.equal(f.db.fundingLive.read(first.owner, first.id).state, 'closed')
  saveRoundFills(f, first, realized, feeAsset)
  return first
}

function saveRoundFills(f, round, realized, feeAsset = 'USDT') {
  for (const [i, intent] of f.sent.entries()) {
    if (![round.openId, round.closeId].includes(intent.newClientOrderId)) continue
    const order = f.db.platform.latest({ environment: 'live', market: 'futures', userId: round.owner, clientOrderId: intent.newClientOrderId })
    f.db.platform.saveFills(order, [{ id: String(100 + i), quantity: intent.quantity, time: intent.at, price: 100, quote: 100 * Number(intent.quantity),
      realized: intent.newClientOrderId === round.closeId ? realized : 0, realizedAsset: 'USDT', fee: 0.5, feeAsset }], Date.now())
  }
}

const editRef = ({ id, version }) => ({ id, version })

function rotationMarket(rates) {
  const quote = name => ({ symbol: name, rate: rates[name], nextFundingTime: Math.ceil(Date.now() / hour) * hour,
    markPrice: '100', time: Date.now() })
  return { start() {}, binanceQuote: quote, binanceCandidates: at => Object.keys(rates).map(quote).filter(q => q.nextFundingTime === at)
    .sort((a, b) => Math.abs(b.rate) - Math.abs(a.rate) || a.symbol.localeCompare(b.symbol)) }
}

async function profitFixture(t, { paid = true, realized = -1 } = {}) {
  const rates = { ABCUSDT: -.013, NEXTUSDT: -.009 }
  const opts = { symbols: Object.keys(rates), multiRound: true, ws: true, market: rotationMarket(rates),
    brackets: name => [{ initialLeverage: name === symbol ? 10 : 75, notionalCap: 50000, notionalFloor: 0 }] }
  const f = fixture(t, opts)
  const seed = await closeWithFills(f, manual, realized)
  f.db.fundingLive.recordIncome(seed.owner, due, paid
    ? [{ incomeType: 'FUNDING_FEE', symbol, asset: 'USDT', time: due + 300, income: '12' }] : [], due + 61000)
  await f.at(62000)
  return { f, rates, opts }
}

const profitPlan = { ...maximum, rankBy: undefined, amount: 10, orderChannel: 'ws' }

test('a legacy task stays on rate after restart or preview until an explicit profit edit is confirmed', async t => {
  const f = fixture(t)
  const [task] = await f.arm(maximum)
  f.db.fundingLive.save(task, { rankBy: undefined })
  await f.restart()
  const edit = { id: task.id, version: task.version }
  const request = { ...maximum, edit, rankBy: undefined }
  assert.equal((await f.call(request)).rankBy, 'rate')
  const preview = await f.call({ ...request, rankBy: 'profit' })
  assert.equal(preview.rankBy, 'profit')
  assert.equal((await f.call()).rows[0].rankBy, undefined)
  const result = await f.call({ action: 'confirm', challenge: preview.challenge, confirmLive: true, confirmContinuous: true })
  const next = result.rows[0]
  assert.equal(next.rankBy, 'profit')
  for (const key of ['id', 'seriesId', 'amount', 'maxLossUsdt', 'orderChannel', 'leverageMode', 'openAt', 'closeAt']) {
    assert.equal(next[key], task[key])
  }
  assert.deepEqual(f.commands, [])
})

test('fixed leverage excludes an unaffordable tier and never multiplies fixed notional again', async t => {
  const { f } = await profitFixture(t)
  const [task] = await f.arm({ ...profitPlan, leverageMode: 'fixed', leverage: 20, sizingMode: 'notional', amount: 100 })
  for (const ms of [-11000, -3000, -2000, 400]) await f.at(hour + ms)
  const row = f.db.fundingLive.history(task.owner).find(r => r.roundNumber === 1)
  assert.equal(row.state, 'closed', row.reason)
  assert.deepEqual([row.symbol, row.leverage, row.quantity, row.notional, row.expectation.net], ['NEXTUSDT', 20, '1', 100, .7])
})

test('new rotation previews and executes the highest positive net at actual leverage, with both WS legs', async t => {
  const { f } = await profitFixture(t)
  const [task] = await f.arm(profitPlan)
  assert.equal(task.rankBy, 'profit')
  await f.restart(due + hour - 15000)
  for (const ms of [-11000, -3000, -2000, 400]) await f.at(hour + ms)
  const row = f.db.fundingLive.history(task.owner).find(r => r.roundNumber === 1)
  assert.equal(row.state, 'closed', row.reason)
  assert.equal(row.rankBy, 'profit')
  assert.deepEqual([row.symbol, row.leverage, row.quantity, row.entryChannel, row.exitChannel], ['NEXTUSDT', 75, '7.5', 'ws', 'ws'])
  assert.equal(row.expectation.net, 5.25)
  assert.equal(row.expectation.probability, 1)
  assert.equal(row.candidateCount, 2)
  assert.deepEqual(f.sent.slice(2).map(p => [p.symbol, p.quantity, p.type]), [['NEXTUSDT', '7.5', 'MARKET'], ['NEXTUSDT', '7.5', 'MARKET']])
})

test('profit recheck cancels an entry if a new leader appears during WS preflight', async t => {
  const { f, rates } = await profitFixture(t)
  const [task] = await f.arm(profitPlan)
  for (const ms of [-11000, -3000]) await f.at(hour + ms)
  rates.ABCUSDT = -.095
  const before = f.reads.length
  await f.at(hour - 2000)
  const row = f.db.fundingLive.history(task.owner).find(r => r.roundNumber === 1)
  assert.equal(row.state, 'skipped')
  assert.match(row.reason, /排名第一/)
  assert.equal(f.sent.length, 2)
  assert.ok(!f.reads.slice(before).some(path => path.includes('leverageBracket')))
})

test('a missed bill forces a zero hit rate and never falls back to absolute funding rate', async t => {
  const { f } = await profitFixture(t, { paid: false })
  const [task] = await f.arm(profitPlan)
  await f.at(hour - 11000)
  const row = f.db.fundingLive.history(task.owner).find(r => r.roundNumber === 1)
  assert.equal(row.state, 'skipped')
  assert.match(row.reason, /不大于 0/)
  assert.equal(row.expectation.probability, 0)
  assert.equal(f.sent.length, 2)
  assert.equal(f.leverages.length, 1)
})

test('an automatic plan with no comparable history skips and never silently assumes full payment', async t => {
  const f = fixture(t)
  assert.equal((await f.call({ ...profitPlan, rankBy: 'wrong' })).status, 409)
  assert.equal((await f.call({ ...manual, rankBy: 'profit' })).status, 409)
  const [plan] = await f.arm({ ...manual, mode: 'auto', rounds: 1 })
  assert.equal(plan.rankBy, 'profit')
  const row = await f.at(-11000)
  assert.equal(row.state, 'skipped')
  assert.match(row.reason, /缺同方向实盘样本/)
  assert.deepEqual(f.commands, [])
})

test('profit comparison authenticates, reads a single batch, and excludes held or invalid markets without placing orders', async t => {
  const f = fixture(t, { symbols: ['OUSDT', 'EGLDUSDT', 'HELDUSDT', 'BADUSDT'],
    positions: [{ symbol: 'HELDUSDT', positionAmt: '-1' }, { symbol: 'EGLDUSDT', positionAmt: '0.000' }],
    brackets: name => name === 'BADUSDT' ? [] : [{ initialLeverage: name === 'OUSDT' ? 10 : 75, notionalCap: 10000, notionalFloor: 0 }],
  })
  assert.equal((await f.call(undefined, 'bad-token', '?profitLimits=1')).status, 401)
  const result = await f.call(undefined, undefined, '?profitLimits=1')
  assert.equal(result.status, 200, result.message)
  assert.deepEqual(result.held, ['HELDUSDT'])
  assert.deepEqual(result.limits.map(r => [r.symbol, r.brackets[0].leverage, r.step, r.minNotional]),
    [['OUSDT', 10, '0.01', '5'], ['EGLDUSDT', 75, '0.01', '5']])
  assert.deepEqual(f.reads.sort(), ['/fapi/v1/exchangeInfo', '/fapi/v1/leverageBracket', '/fapi/v3/positionRisk'])
  assert.deepEqual(f.commands, [])
  assert.equal((await f.call()).rows.length, 0)
})

test('the comparison does not access Binance on approach to a live order', async t => {
  const f = fixture(t)
  const [plan] = await f.arm(maximum)
  const calls = f.traffic.slice()
  const result = await f.call(undefined, undefined, '?profitLimits=1')
  assert.equal(result.status, 409)
  assert.deepEqual(f.traffic, calls)
  const [after] = (await f.call()).rows
  assert.deepEqual([after.id, after.version, after.state], [plan.id, plan.version, 'waiting'])
})

test('rotation skips nonzero hedge legs and selects the highest flat symbol even with both kinds of resting orders', async t => {
  const rates = { HELDUSDT: -.015, NEWUSDT: -.013, LIMITUSDT: .012, STOPUSDT: -.01 }
  const opts = { market: rotationMarket(rates), symbols: Object.keys(rates), hedge: true, ws: true,
    positions: [{ symbol: 'HELDUSDT', positionAmt: '-2', positionSide: 'SHORT', notional: '-200' },
      { symbol: 'HELDUSDT', positionAmt: '2', positionSide: 'LONG', notional: '200' },
      { symbol: 'LIMITUSDT', positionAmt: '0.000', notional: '0' }],
    orders: [{ symbol: 'LIMITUSDT', clientOrderId: 'my-limit' }],
    triggers: [{ symbol: 'LIMITUSDT', clientAlgoId: 'my-trigger' }] }
  const f = fixture(t, opts)
  assert.equal((await f.call(undefined, 'bad-token', '?occupied=1')).status, 401)
  const preview = await f.call(undefined, undefined, '?occupied=1')
  assert.deepEqual(preview.symbols, [{ symbol: 'HELDUSDT', reason: '仓位' }])
  // A fill after the UI snapshot has to be picked up at execution.
  opts.positions.push({ symbol: 'NEWUSDT', positionAmt: '-1', positionSide: 'SHORT', notional: '-100' })
  const [task] = await f.arm({ ...maximum, amount: 5, orderChannel: 'ws' })
  for (const ms of [-11000, -3000, -2000, 400]) await f.at(ms)
  const rounds = f.db.fundingLive.history(task.owner).filter(r => !r.task)
  assert.equal(rounds.length, 1)
  const [row] = rounds
  assert.equal(row.state, 'closed', row.reason)
  assert.deepEqual([row.symbol, row.side, row.entryRate, row.leverage, row.entryChannel], ['LIMITUSDT', 'SHORT', .012, 20, 'ws'])
  assert.deepEqual(row.skippedSymbols, [{ symbol: 'HELDUSDT', reason: '仓位' }, { symbol: 'NEWUSDT', reason: '仓位' }])
  assert.deepEqual(f.leverages, [['LIMITUSDT', 20]])
  assert.deepEqual(f.sent.map(p => [p.symbol, p.side, p.positionSide]), [['LIMITUSDT', 'SELL', 'SHORT'], ['LIMITUSDT', 'BUY', 'SHORT']])
  assert.deepEqual(f.sent.map(p => p.selfTradePreventionMode), ['EXPIRE_TAKER', 'EXPIRE_TAKER'])
  assert.deepEqual(f.sent.map(p => p.newClientOrderId), [row.openId, row.closeId])
  assert.deepEqual(f.traffic.filter(s => !s.startsWith('GET ') && s !== 'WS ticker.book'),
    ['POST /fapi/v1/leverage', 'WS order.place', 'WS order.place'])
  assert.ok(!f.reads.some(s => /open(Algo)?Orders/.test(s)))
  assert.equal(f.db.fundingLive.read(task.owner, task.id).scheduledAt, due + hour)
})

for (const kind of ['orders', 'triggers']) {
  test('REST rotation keeps the leader with ' + kind + ' and closes only the filled part of its own entry', async t => {
    const rates = { ABCUSDT: -.01, NEXTUSDT: .009 }
    const opts = { market: rotationMarket(rates), symbols: Object.keys(rates),
      open: { partial: '3', status: 'EXPIRED_IN_MATCH' } }
    const f = fixture(t, opts)
    const [task] = await f.arm(rotating)
    await f.at(-11000)
    opts[kind] = [{ symbol, clientOrderId: 'resting', clientAlgoId: 'conditional' }]
    for (const ms of [-3000, -2000, 400]) await f.at(ms)
    const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
    assert.equal(row.state, 'closed', row.reason)
    assert.equal(row.skippedSymbols, undefined)
    assert.deepEqual(f.sent.map(p => [p.symbol, p.side, p.quantity, p.reduceOnly, p.selfTradePreventionMode]),
      [[symbol, 'BUY', '10', undefined, 'EXPIRE_TAKER'], [symbol, 'SELL', '3', 'true', 'EXPIRE_TAKER']])
    assert.deepEqual(f.sent.map(p => p.newClientOrderId), [row.openId, row.closeId])
    assert.deepEqual(f.traffic.filter(s => !s.startsWith('GET ')),
      ['POST /fapi/v1/leverage', 'POST /fapi/v1/order', 'POST /fapi/v1/order'])
    assert.ok(!f.reads.some(s => /open(Algo)?Orders/.test(s)))
  })
}

test('a conditional order that fills during preparation reselects with a fresh client ID, direction, leverage and order book', async t => {
  const rates = { ABCUSDT: .01, NEXTUSDT: -.009 }
  const books = []
  const opts = { market: rotationMarket(rates), symbols: Object.keys(rates), hedge: true, triggers: [{ symbol }],
    brackets: name => [{ initialLeverage: name === symbol ? 10 : 35, notionalCap: 10000, notionalFloor: 0 }],
    openSocket(url) {
      const ws = { url, readyState: 1, close() { this.readyState = 3 } }
      books.push(ws)
      return ws
    } }
  const f = fixture(t, opts)
  const [task] = await f.arm({ ...maximum, amount: 5 })
  await f.at(-11000)
  const original = f.db.fundingLive.history(task.owner).find(r => !r.task)
  assert.equal(original.symbol, symbol)
  opts.triggers = []
  opts.positions = [{ symbol, positionSide: 'LONG', positionAmt: '1', notional: '100' }]
  for (const ms of [-3000, -2000, 400]) await f.at(ms)
  const [row] = f.db.fundingLive.history(task.owner).filter(r => !r.task)
  assert.equal(row.state, 'closed', row.reason)
  assert.equal(row.id, original.id)
  assert.notEqual(row.openId, original.openId)
  assert.equal(f.sent[0].newClientOrderId, row.openId)
  assert.deepEqual([row.symbol, row.leverage, row.notional, row.side], ['NEXTUSDT', 35, 175, 'LONG'])
  assert.deepEqual(f.sent.map(p => [p.symbol, p.side, p.quantity]), [['NEXTUSDT', 'BUY', '1.75'], ['NEXTUSDT', 'SELL', '1.75']])
  assert.deepEqual(row.skippedSymbols, [{ symbol, reason: '仓位' }])
  assert.equal(books.length, 2)
  assert.equal(books[0].readyState, 3)
  assert.match(books[1].url, /nextusdt@depth/)
})

test('a self-match expiring the entire entry does not cancel the resting order or start a second entry', async t => {
  const rates = { ABCUSDT: -.01, NEXTUSDT: .009 }
  const f = fixture(t, { market: rotationMarket(rates), symbols: Object.keys(rates),
    orders: [{ symbol, clientOrderId: 'resting' }], open: { partial: '0', status: 'EXPIRED_IN_MATCH' } })
  const [task] = await f.arm(rotating)
  for (const ms of [-11000, -3000, -2000, 400, 7000]) await f.at(ms)
  const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
  assert.equal(row.state, 'failed')
  assert.match(row.reason, /EXPIRED_IN_MATCH/)
  assert.deepEqual(f.sent.map(p => [p.symbol, p.newClientOrderId, p.selfTradePreventionMode]),
    [[symbol, row.openId, 'EXPIRE_TAKER']])
  assert.deepEqual(f.traffic.filter(s => !s.startsWith('GET ')), ['POST /fapi/v1/leverage', 'POST /fapi/v1/order'])
})

test('reconciliation distinguishes unrelated resting orders from the missing rotation exit before any retry', async t => {
  const opts = { orders: [{ symbol, clientOrderId: 'resting' }], closes: ['missing'], notFound: true }
  const f = fixture(t, opts)
  const [task] = await f.arm(rotating)
  const round = () => f.db.fundingLive.history(task.owner).find(r => !r.task)
  for (const ms of [-11000, -3000, -2000, 400, 7000]) await f.at(ms)
  const id = round().closeId
  opts.orders.push({ symbol, clientOrderId: id })
  await f.at(9000)
  assert.equal(round().state, 'closing')
  assert.equal(f.sent.length, 2)
  opts.orders.pop()
  await f.at(11000)
  assert.equal(round().state, 'closed')
  assert.notEqual(round().closeId, id)
  assert.deepEqual(f.sent.map(p => p.newClientOrderId), [round().openId, id, round().closeId])
  assert.ok(f.sent.every(p => p.selfTradePreventionMode === 'EXPIRE_TAKER'))
  assert.deepEqual(f.commands, ['/fapi/v1/leverage', '/fapi/v1/order', '/fapi/v1/order', '/fapi/v1/order'])
})

test('rotation review verifies flatness and its own orders without requiring cancellation of other orders', async t => {
  const opts = { orders: [{ symbol, clientOrderId: 'resting' }], triggers: [{ symbol, clientAlgoId: 'conditional' }],
    closes: ['missing'], notFound: true }
  const f = fixture(t, opts)
  const [task] = await f.arm(rotating)
  for (const ms of [-11000, -3000, -2000, 400]) await f.at(ms)
  f.setPosition({ symbol, positionSide: 'BOTH', positionAmt: '20' })
  await f.at(7000)
  await f.at(9000)
  const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
  assert.equal(row.state, 'review')
  const resolve = () => f.call({ action: 'resolve', id: row.id, confirmFlat: true })
  assert.equal((await resolve()).status, 409)
  f.setPosition(null)
  opts.orders.push({ symbol, clientOrderId: row.closeId })
  assert.equal((await resolve()).status, 409)
  opts.orders.pop()
  assert.equal((await resolve()).status, 200)
  assert.equal(f.db.fundingLive.read(task.owner, row.id).state, 'resolved')
  assert.deepEqual(f.commands, ['/fapi/v1/leverage', '/fapi/v1/order', '/fapi/v1/order'])
})

test('a resting order filling after entry never authorizes more than the rotation fill on exit', async t => {
  const opts = { orders: [{ symbol, clientOrderId: 'resting' }] }
  const f = fixture(t, opts)
  const [task] = await f.arm(rotating)
  for (const ms of [-11000, -3000, -2000]) await f.at(ms)
  opts.orders = []
  f.setPosition({ symbol, positionSide: 'BOTH', positionAmt: '14' })
  for (const ms of [400, 2500, 11000]) await f.at(ms)
  const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
  assert.equal(row.state, 'verifying')
  assert.deepEqual(f.sent.map(p => [p.side, p.quantity]), [['BUY', '10'], ['SELL', '10']])
  assert.deepEqual(f.commands, ['/fapi/v1/leverage', '/fapi/v1/order', '/fapi/v1/order'])
})

test('rotation skips the round if all qualifying symbols are occupied, and clears exclusions next hour', async t => {
  const rates = { ABCUSDT: -.01, LOWUSDT: .00499 }
  const opts = { market: rotationMarket(rates), symbols: Object.keys(rates),
    positions: [{ symbol, positionAmt: '-1', notional: '-100' }] }
  const f = fixture(t, opts)
  const [task] = await f.arm(rotating)
  await f.at(-11000)
  const skipped = f.db.fundingLive.history(task.owner).find(r => !r.task)
  assert.equal(skipped.state, 'skipped')
  assert.match(skipped.reason, /费率门槛/)
  assert.deepEqual(f.commands, [])
  opts.positions = []
  await f.restart(due + hour - 12500)
  for (const ms of [-11000, -3000, -2000, 400]) await f.at(hour + ms)
  assert.deepEqual(f.sent.map(p => p.symbol), [symbol, symbol])
  assert.deepEqual(f.leverages, [[symbol, rotating.leverage]])
})

test('a slow account snapshot journals exactly one rotation and malformed data never authorizes a lower rank', async t => {
  const rates = { ABCUSDT: -.01, NEXTUSDT: .009 }
  let release, reads = 0
  const f = fixture(t, { market: rotationMarket(rates), symbols: Object.keys(rates), riskSnapshot() {
    reads++
    return new Promise(resolve => { release = resolve })
  } })
  const [task] = await f.arm(rotating)
  await f.at(-11000)
  await f.at(-7000)
  assert.equal(reads, 1)
  release(Response.json([{ symbol, positionAmt: 'invalid' }]))
  await setImmediate()
  await f.at(-2000)
  assert.deepEqual(f.commands, [])
  const rounds = f.db.fundingLive.history(task.owner).filter(r => !r.task)
  assert.equal(rounds.length, 1)
  assert.equal(rounds[0].state, 'skipped')
  assert.match(rounds[0].reason, /格式/)
})

test('even after a busy leader is excluded the remaining winner must keep its rank until send', async t => {
  const rates = { ABCUSDT: -.01, NEXTUSDT: .009, NEXTTWOUSDT: -.008 }
  const f = fixture(t, { market: rotationMarket(rates), symbols: Object.keys(rates),
    positions: [{ symbol, positionAmt: '1', notional: '100' }] })
  const [task] = await f.arm(rotating)
  await f.at(-11000)
  await f.at(-3000)
  rates.NEXTTWOUSDT = -.0095
  await f.at(-2000)
  const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
  assert.equal(row.state, 'skipped')
  assert.match(row.reason, /最高/)
  assert.deepEqual(f.leverages, [['NEXTUSDT', rotating.leverage]])
  assert.deepEqual(f.sent, [])
})

for (const plan of [continuous, { ...manual, mode: 'auto', rankBy: 'rate', rounds: 1 }]) {
  test(plan.mode + ' without rotation never substitutes another contract when the first has an order', async t => {
    const rates = { ABCUSDT: -.01, NEXTUSDT: .009 }
    const f = fixture(t, { market: rotationMarket(rates), symbols: Object.keys(rates), orders: [{ symbol }] })
    const [task] = await f.arm(plan)
    for (const ms of [-11000, -3000, -2000]) await f.at(ms)
    const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
    assert.equal(row.state, 'skipped')
    assert.match(row.reason, /挂单/)
    assert.deepEqual(f.commands, [])
  })
}

for (const scenario of ['reject', 'unknown', 'missing tiers']) {
  test('rotation cannot switch on ' + scenario + ' after selecting a free contract', async t => {
    const rates = { ABCUSDT: -.01, NEXTUSDT: .009, OTHERUSDT: -.007 }
    const f = fixture(t, { market: rotationMarket(rates), symbols: Object.keys(rates),
      positions: [{ symbol, positionAmt: '1', notional: '100' }], triggers: [{ symbol: 'NEXTUSDT' }],
      open: scenario === 'reject' ? 'reject' : undefined, unknown: scenario === 'unknown',
      brackets: scenario === 'missing tiers' ? () => [] : undefined })
    const [task] = await f.arm(maximum)
    for (const ms of [-11000, -3000, -2000, -1000]) await f.at(ms)
    const row = f.db.fundingLive.history(task.owner).find(r => !r.task)
    assert.equal(row.symbol, 'NEXTUSDT')
    assert.equal(row.state, scenario === 'reject' ? 'failed' : scenario === 'unknown' ? 'open' : 'skipped', row.reason)
    assert.deepEqual(f.sent.map(p => p.symbol), scenario === 'missing tiers' ? [] : ['NEXTUSDT'])
    if (scenario === 'unknown') assert.ok(f.reads.includes('/fapi/v1/order'))
  })
}

test('continuous rotation ranks only contracts due this hour across 1h, 4h and 8h cycles', async t => {
  const symbols = [symbol, 'FOURUSDT', 'EIGHTUSDT']
  const periods = [1, 4, 8]
  const socket = { readyState: 1, close() {} }
  const market = createFundingMonitor({
    clocks: { binance: { now: () => Date.now() } },
    openMarkStream: () => socket,
    fetchBinance(address) {
      if (address.pathname.endsWith('exchangeInfo')) return Response.json({
        symbols: symbols.map(symbol => ({ symbol, status: 'TRADING', contractType: 'PERPETUAL' })),
      })
      if (address.pathname.endsWith('fundingInfo')) {
        return Response.json(symbols.map((symbol, i) => ({ symbol, fundingIntervalHours: periods[i] })))
      }
      return Response.json([{ symbol, lastFundingRate: '-0.005', markPrice: '100', nextFundingTime: due, time: Date.now() }])
    },
  })
  t.after(() => market.close())
  const limits = { [symbol]: 20, FOURUSDT: 50, EIGHTUSDT: 75 }
  const f = fixture(t, { market, symbols, multiRound: true,
    brackets: name => [{ initialLeverage: limits[name], notionalCap: 10000, notionalFloor: 0 }] })
  const [task] = await f.arm({ ...maximum, amount: 5 })
  assert.equal(task.scheduledAt, due)
  assert.equal(task.symbol, undefined)
  assert.equal(task.rounds, null)
  const live = f.db.fundingLive
  await setImmediate()
  // Only the initial hour has all three settlements. A higher future
  // rate must not block the 1h winner or the subsequent 4h winner.
  for (const [i, expected] of ['EIGHTUSDT', symbol, null, null, 'FOURUSDT', symbol].entries()) {
    const offset = i * hour
    const rates = [i === 2 || i === 3 ? '-0.0049' : '-0.005', '0.009', '-0.012']
    const publish = () => socket.onmessage({ data: JSON.stringify(symbols.map((s, k) => ({
      e: 'markPriceUpdate', s, E: Date.now(), T: due + Math.ceil(i / periods[k]) * periods[k] * hour,
      r: rates[k], p: '100',
    }))) })
    await f.restart(due + offset - 12500)
    publish()
    await f.at(offset - 11000)
    await f.at(offset - 3000)
    publish()
    await f.at(offset - 2000)
    await f.at(offset + 400)
    await setImmediate()
    const round = live.history(task.owner).find(r => r.roundNumber === i + 1)
    assert.equal(round.state, expected ? 'closed' : 'skipped', round.reason)
    assert.equal(round.seriesId, task.seriesId)
    assert.equal(round.selection, 'auto')
    assert.equal(round.scheduledAt, due + offset)
    const next = live.read(task.owner, task.id)
    assert.equal(next.scheduledAt, due + offset + hour)
    assert.equal(next.symbol, undefined)
    assert.deepEqual([next.leverageMode, next.leverage, next.margin, next.notional], ['max', null, 5, null])
    if (!expected) {
      assert.match(round.reason, /门槛/)
      continue
    }
    assert.equal(round.symbol, expected)
    assert.deepEqual([round.leverage, round.margin, round.notional], [limits[expected], 5, 5 * limits[expected]])
    saveRoundFills(f, round, 0)
    live.recordIncome(task.owner, due + offset, [], due + offset + 61000)
  }
  assert.deepEqual(f.sent.map(o => [o.symbol, o.side]), [
    ['EIGHTUSDT', 'BUY'], ['EIGHTUSDT', 'SELL'], [symbol, 'BUY'], [symbol, 'SELL'],
    ['FOURUSDT', 'SELL'], ['FOURUSDT', 'BUY'], [symbol, 'BUY'], [symbol, 'SELL'],
  ])
  assert.deepEqual(f.leverages, [['EIGHTUSDT', 75], [symbol, 20], ['FOURUSDT', 50], [symbol, 20]])
  assert.deepEqual(f.sent.map(o => o.quantity), ['3.75', '3.75', '1', '1', '2.5', '2.5', '1', '1'])
  assert.equal((await f.call()).rows[0].limit.netUsdt, -4)
  assert.equal((await f.call({ action: 'stopContinuous', seriesId: task.seriesId })).status, 200)
  assert.deepEqual(live.active(), [])
})

const accountBrackets = () => [
  { initialLeverage: 75, notionalFloor: 0, notionalCap: 1000 },
  { initialLeverage: 10, notionalFloor: 1000, notionalCap: 20000 },
]
test('automatic leverage accounts for the margin-size bracket before placing an order', async t => {
  const f = fixture(t, { brackets: accountBrackets })
  const task = await openOnce(f, { ...maximum, amount: 25 })
  const round = f.db.fundingLive.history(task.owner).find(r => r.roundNumber === 1)
  assert.deepEqual([round.leverage, round.margin, round.notional, round.quantity], [40, 25, 1000, '10'])
  assert.deepEqual(f.leverages, [[symbol, 40]])
  assert.equal(f.reads.filter(p => p.endsWith('leverageBracket')).length, 1)
})

test('automatic leverage preserves fixed notional and records the resulting margin', async t => {
  const f = fixture(t, { brackets: accountBrackets })
  const plan = { ...maximum, sizingMode: 'notional', amount: 1200 }
  const preview = await f.call(plan)
  assert.deepEqual([preview.leverage, preview.margin, preview.notional], [null, null, 1200])
  const round = await closeWithFills(f, plan, 0)
  assert.deepEqual([round.leverage, round.margin, round.notional, round.quantity], [10, 120, 1200, '12'])
  assert.deepEqual(f.leverages, [[symbol, 10]])
})

test('maximum leverage requires rotation and valid account tiers, without a fallback multiple', async t => {
  const f = fixture(t, { brackets: () => [] })
  for (const invalid of [{ ...continuous, leverageMode: 'max', leverage: null },
    { ...maximum, leverage: 75 }, { ...maximum, leverageMode: 'invalid' }, { ...maximum, leverageMode: 'fixed' }]) {
    assert.equal((await f.call(invalid)).status, 409)
  }
  const [task] = await f.arm(maximum)
  await f.at(-11000)
  await f.at(-2000)
  const skipped = f.db.fundingLive.history(task.owner).find(r => r.state === 'skipped')
  assert.match(skipped.reason, /杠杆档位/)
  assert.deepEqual(f.commands, [])
  assert.equal(f.db.fundingLive.read(task.owner, task.id).scheduledAt, due + hour)
})

test('automatic leverage checks the selected amount against the available margin before changing leverage', async t => {
  const f = fixture(t, { brackets: () => [{ initialLeverage: 20, notionalFloor: 0, notionalCap: 100000 }] })
  const [task] = await f.arm({ ...maximum, amount: 1001 })
  await f.at(-11000)
  await f.at(-2000)
  const skipped = f.db.fundingLive.history(task.owner).find(r => r.state === 'skipped')
  assert.match(skipped.reason, /可用余额/)
  assert.deepEqual(f.commands, [])
})

test('editing between fixed and maximum clears stale sizes and a confirmed fixed multiple remains fixed', async t => {
  const f = fixture(t)
  const [fixed] = await f.arm({ ...continuous, amount: 5, leverage: 75 })
  const [auto] = await f.arm({ ...maximum, amount: 5, edit: editRef(fixed) })
  assert.deepEqual([auto.leverageMode, auto.leverage, auto.notional], ['max', null, null])
  const [restored] = await f.arm({ ...continuous, edit: editRef(auto) })
  assert.deepEqual([restored.leverageMode, restored.leverage, restored.notional], [undefined, 10, 1000])
  await f.arm({ ...rotating, leverageMode: 'fixed', leverage: 7, edit: editRef(restored) })
  await f.at(-11000)
  await f.at(-3000)
  await f.at(-2000)
  assert.deepEqual(f.leverages, [[symbol, 7]])
  assert.equal(f.sent[0].quantity, '7')
})

test('switching a continuous task between fixed and ranked requires confirmation and preserves its loss budget', async t => {
  const f = fixture(t)
  for (const invalid of [{ symbol }, { scheduledAt: due }, { rounds: 2 }, { selection: 'unknown' }, { maxLossUsdt: 0 }]) {
    assert.equal((await f.call({ ...rotating, ...invalid })).status, 409)
  }
  const round = await closeWithFills(f, continuous, -3)
  f.db.fundingLive.recordIncome(round.owner, due, [], due + 61000)
  f.quote.nextFundingTime = due + 8 * hour
  const task = await f.at(62000)
  const draft = await f.call({ ...rotating, edit: editRef(task) })
  assert.equal(draft.previousSymbol, symbol)
  assert.equal(draft.symbol, undefined)
  assert.equal(draft.scheduledAt, due + hour)
  const confirm = { action: 'confirm', challenge: draft.challenge, confirmLive: true }
  assert.equal((await f.call(confirm)).status, 409)
  assert.equal(f.db.fundingLive.read(round.owner, task.id).symbol, symbol)
  const result = await f.call({ ...confirm, confirmContinuous: true, symbol, selection: 'fixed' })
  const auto = result.rows[0]
  assert.deepEqual([auto.id, auto.selection, auto.automatic, auto.symbol, auto.limit.netUsdt],
    [task.id, 'auto', true, undefined, -4])
  assert.equal((await f.call({ action: 'stopAuto' })).status, 409)
  const back = { ...continuous, selection: 'fixed', scheduledAt: due + 8 * hour, edit: editRef(auto) }
  assert.equal((await f.call({ ...back, maxLossUsdt: 4 })).status, 409)
  assert.equal((await f.call(back)).previousSelection, 'auto')
  const [fixed] = await f.arm(back)
  assert.deepEqual([fixed.id, fixed.seriesId, fixed.symbol, fixed.automatic, fixed.scheduledAt, fixed.limit.netUsdt],
    [task.id, task.seriesId, symbol, false, due + 8 * hour, -4])
  assert.equal(fixed.roundCount, 1)
})

test('a continuous winner change skips that entry and a long restart never replays missed windows', async t => {
  const opts = {}
  const f = fixture(t, opts)
  const [task] = await f.arm(rotating)
  await f.at(-11000)
  await f.at(-3000)
  opts.winner = 'OTHERUSDT'
  await f.at(-2000)
  const live = f.db.fundingLive
  const skipped = live.history(task.owner).find(r => r.state === 'skipped')
  assert.match(skipped.reason, /最高/)
  await f.restart(due + 27 * hour + 3000)
  t.mock.timers.tick(1000)
  await setImmediate()
  const [next] = live.active()
  assert.equal(next.scheduledAt, due + 28 * hour)
  assert.equal(next.roundCount, 2)
  assert.equal(next.id, task.id)
  assert.deepEqual(f.sent, [])
  assert.equal(live.history(task.owner).length, 3)
})

test('timing review requires checked bills, is scoped by owner and task, and replays only public prices', async t => {
  const f = fixture(t)
  const round = await closeWithFills(f, continuous, 3)
  const prices = '?entryWindow=' + round.id
  const exits = '?exitWindow=' + round.id
  const history = '?review=1&series=' + round.seriesId
  const read = (query, token) => f.call(undefined, token, query)
  assert.deepEqual((await read(history)).rows, [])
  assert.equal((await read(prices)).status, 404)
  await f.at(61000)
  f.db.fundingLive.recordIncome(round.owner, due, [], due + 61000)
  const other = f.db.accounts.bind('live', { issuer: 'live', uid: '456', apiKey: 'other', apiSecret: 'fake', markets: ['futures'] })
  assert.equal((await read(history, 'invalid')).status, 401)
  assert.deepEqual((await read(history, other.token)).rows, [])
  assert.deepEqual((await read(history + '&symbol=OTHERUSDT')).rows, [])
  assert.deepEqual((await read('?review=1&series=other')).rows, [])
  const report = await read(history)
  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0].net, 2)
  assert.equal(report.rows[0].exitMs, 400)
  assert.equal(report.rows[0].owner, undefined)
  assert.equal(report.rows[0].archive, undefined)
  assert.equal((await read('?pnl=' + round.id)).settlement.canEstimate, true)
  const archive = await read(prices)
  assert.deepEqual(archive.prices, { 5000: 101 })
  assert.equal((await read(exits))[0].floating, 10)
  assert.equal((await read(history)).rows[0].archive.high, 101)
  assert.equal((await read(prices, other.token)).status, 404)
  assert.equal((await read(exits, other.token)).status, 404)
  assert.deepEqual((await read('?pnl=' + round.id)).settlement.continuation, [])
  assert.equal(f.reads.filter(r => r.endsWith('aggTrades')).length, 2)
  assert.equal(f.sent.length, 2)
})

test('two filled settlements share one task but keep distinct replay, fills and realized results after editing', async t => {
  const f = fixture(t, { multiRound: true, winner: 'OTHERUSDT' })
  const live = f.db.fundingLive
  const first = await closeWithFills(f, continuous, 3)
  live.recordIncome(first.owner, due, [], due + 61000)
  f.quote.nextFundingTime = due + hour
  f.quote.rate = .006
  const task = await f.at(62000)
  assert.equal(task.limit.netUsdt, 2)
  const [updated] = await f.arm({ ...continuous, edit: editRef(task), scheduledAt: due + hour, closeAfterMs: 110 })
  assert.equal(updated.id, task.id)
  await f.restart(due + hour - 12000)
  for (const ms of [-11000, -3000, -2000, -300, 110]) await f.at(hour + ms)
  await setImmediate()
  const second = live.history(first.owner).find(r => r.roundNumber === 2)
  assert.equal(second.state, 'closed')
  assert.equal(second.seriesId, first.seriesId)
  assert.notEqual(second.id, first.id)
  assert.equal(live.active().length, 1)
  assert.deepEqual(f.sent.map(p => [p.symbol, p.side, p.at - due]),
    [[symbol, 'BUY', -2000], [symbol, 'SELL', 400], [symbol, 'SELL', hour - 2000], [symbol, 'BUY', hour + 110]])
  saveRoundFills(f, second, -6)
  live.recordIncome(second.owner, due + hour, [], due + hour + 61000)
  const one = live.detail(first.owner, first.id)
  const two = live.detail(second.owner, second.id)
  assert.deepEqual([one.totals[0].net, two.totals[0].net], [2, -7])
  assert.deepEqual(one.trades.map(trade => trade.time - due), [-2000, 400])
  assert.deepEqual(two.trades.map(trade => trade.time - due), [hour - 2000, hour + 110])
  assert.deepEqual(one.points.map(p => p.time - due), [400, -2000])
  assert.deepEqual(two.points.map(p => p.time - due), [hour + 110, hour - 2000])
  await f.at(hour + 62000)
  assert.equal(live.read(task.owner, task.id).netUsdt, -5)
  assert.equal(live.read(task.owner, task.id).stoppedByLoss, true)
  assert.deepEqual(live.active(), [])
})

test('an explicitly confirmed edit changes the same running task and stale edits cannot replace it or undo a stop', async t => {
  const alternate = 'XYZUSDT'
  const f = fixture(t, { otherQuote: name => name === alternate ? {
    symbol: alternate, time: Date.now(), markPrice: '200', rate: .002, nextFundingTime: due + 8 * hour,
  } : undefined })
  const [task] = await f.arm(continuous)
  const changes = { ...continuous, edit: editRef(task), symbol: alternate, scheduledAt: due + 8 * hour,
    amount: 40, leverage: 3, minimumPercent: .9, maxLossUsdt: 12, orderChannel: 'ws', openBeforeMs: 3000, closeAfterMs: 110 }
  const preview = await f.call(changes)
  assert.equal(preview.editing, true)
  assert.equal(preview.previousSymbol, symbol)
  assert.equal(preview.symbol, alternate)
  assert.equal(f.db.fundingLive.active()[0].symbol, symbol)
  const confirm = { action: 'confirm', challenge: preview.challenge, confirmLive: true, confirmContinuous: true }
  assert.equal((await f.call({ ...confirm, confirmContinuous: false })).status, 409)
  const other = f.db.accounts.bind('live', { issuer: 'live', uid: '456', apiKey: 'other', apiSecret: 'fake', markets: ['futures'] })
  assert.equal((await f.call(changes, other.token)).status, 409)
  const result = await f.call({ ...confirm, amount: 999, symbol })
  assert.equal(result.status, 200)
  await f.restart()
  const rows = f.db.fundingLive.active()
  assert.equal(rows.length, 1)
  const [updated] = rows
  assert.deepEqual([updated.id, updated.seriesId, updated.confirmedAt], [task.id, task.seriesId, task.confirmedAt])
  assert.deepEqual([updated.symbol, updated.amount, updated.leverage, updated.notional, updated.minimumPercent,
    updated.maxLossUsdt, updated.orderChannel, updated.openAt, updated.closeAt],
    [alternate, 40, 3, 120, .9, 12, 'ws', due + 8 * hour - 3000, due + 8 * hour + 110])
  assert.equal((await f.call(changes)).status, 409)
  const retry = await f.call({ ...changes, edit: editRef(updated) })
  assert.equal(retry.status, 200)
  await f.call({ action: 'stopContinuous', seriesId: updated.seriesId })
  assert.equal((await f.call({ ...confirm, challenge: retry.challenge })).status, 409)
  assert.deepEqual(f.db.fundingLive.active(), [])
  assert.deepEqual(f.commands, [])
})

test('editing the task retains closed round accounting, the original loss series and the preflight snapshot', async t => {
  const f = fixture(t)
  const first = await closeWithFills(f, continuous, -3)
  f.db.fundingLive.recordIncome(first.owner, due, [], due + 61000)
  f.quote.nextFundingTime = due + hour
  const current = await f.at(63000)
  const edit = { ...continuous, scheduledAt: due + hour, edit: editRef(current), minimumPercent: .4, amount: 75 }
  assert.equal((await f.call({ ...edit, maxLossUsdt: 4 })).status, 409)
  const [updated] = await f.arm(edit)
  assert.equal(updated.limit.netUsdt, -4)
  assert.equal(updated.limit.settledRounds, 1)
  assert.equal(updated.seriesId, first.seriesId)
  assert.equal(updated.id, current.id)
  assert.equal(f.db.fundingLive.read(first.owner, first.id).amount, 100)
  await f.restart(due + hour - 12000)
  await f.at(hour - 11000)
  assert.equal((await f.call({ ...edit, edit: editRef(updated) })).status, 409)
  const preparing = f.db.fundingLive.active().find(r => r.state === 'preparing')
  assert.equal(preparing.amount, 75)
  assert.equal(preparing.roundNumber, 2)
  assert.notEqual(preparing.openId, first.openId)
  f.quote.rate = -.0039
  await f.at(hour - 3000)
  await f.at(hour - 2000)
  assert.equal(f.db.fundingLive.read(first.owner, preparing.id).state, 'skipped')
  assert.equal(f.sent.length, 2)
})

test('a legacy unbound continuous task waits for explicit selection instead of submitting a ranked contract', async t => {
  const f = fixture(t)
  f.db.fundingLive.add([{ ...continuous, symbol: undefined, automatic: true, continuous: true, version: 0, id: 'old',
    state: 'waiting', owner: 'uid:123', seriesId: 'old-series', openAt: due - 2000, closeAt: due + 400 }])
  await f.at(-11000)
  await f.at(-2000)
  assert.deepEqual(f.sent, [])
  f.quote.nextFundingTime = due + hour
  const [updated] = await f.arm({ ...continuous, scheduledAt: due + hour, edit: { id: 'old', version: 0 } })
  assert.equal(updated.seriesId, 'old-series')
  assert.equal(updated.automatic, false)
  assert.equal(updated.symbol, symbol)
})

test('a verified net loss at the limit cancels only subsequent rounds, with no reopen after restart', async t => {
  const f = fixture(t)
  const first = await closeWithFills(f, continuous, -6)
  const pending = await f.at(3300)
  assert.match(pending.limit.pending, /账单/)
  f.db.fundingLive.recordIncome(first.owner, due,
    [{ symbol, time: due + 5, incomeType: 'FUNDING_FEE', asset: 'USDT', income: '2' }], due + 61000)
  await f.at(62000)
  const stop = (await f.call()).rows.find(r => r.task)
  assert.equal(stop.state, 'cancelled')
  assert.equal(stop.stoppedByLoss, true)
  assert.equal(stop.netUsdt, -5)
  assert.match(stop.reason, /5 USDT/)
  assert.equal(f.db.fundingLive.read(first.owner, first.id).state, 'closed')
  await f.restart(due + hour - 12000)
  f.quote.nextFundingTime = due + hour
  await f.at(hour - 11000)
  assert.deepEqual(f.db.fundingLive.active(), [])
  assert.equal(f.sent.length, 2)
})

test('missing funding is recovered after restart, and a late bill can stop every remaining fixed round', async t => {
  const f = fixture(t)
  const first = await closeWithFills(f, { ...continuous, mode: 'auto', rankBy: 'rate', rounds: 4 }, -3)
  await f.restart()
  await f.at(93000)
  assert.equal(f.reads.filter(p => p.endsWith('income')).length, 1)
  const next = await f.at(96000)
  assert.equal(next.limit.netUsdt, -4)
  assert.equal(next.limit.settledRounds, 1)
  assert.equal(next.limit.pending, undefined)
  const bill = [{ symbol, time: due + 150, incomeType: 'FUNDING_FEE', asset: 'USDT', income: '-1.5' }]
  for (let n = 0; n < 2; n++) f.db.fundingLive.recordIncome(first.owner, due, bill, due + 97000)
  await f.at(100000)
  const rows = (await f.call()).rows
  assert.ok(rows.slice(0, 3).every(r => r.stoppedByLoss && r.netUsdt === -5.5))
  assert.deepEqual(f.db.fundingLive.active(), [])
})

test('a corrected bill crossing the limit during preflight blocks the send and cancels the next waiting round', async t => {
  const f = fixture(t)
  const first = await closeWithFills(f, continuous, -3)
  f.db.fundingLive.recordIncome(first.owner, due, [], due + 61000)
  assert.equal((await f.at(63000)).limit.netUsdt, -4)
  f.quote.nextFundingTime = due + hour
  await f.restart(due + hour - 12000)
  await f.at(hour - 11000)
  await f.at(hour - 3000)
  assert.ok(f.db.fundingLive.active().some(r => r.state === 'preparing'))
  f.db.fundingLive.recordIncome(first.owner, due,
    [{ symbol, time: due + 500, incomeType: 'FUNDING_FEE', asset: 'USDT', income: '-1' }], Date.now())
  await f.at(hour - 2000)
  assert.equal(f.sent.length, 2)
  const rows = (await f.call()).rows
  assert.deepEqual(rows.map(r => r.state).sort(), ['cancelled', 'closed', 'skipped'])
  assert.equal(rows.find(r => r.task).stoppedByLoss, true)
  assert.match(rows.find(r => r.state === 'skipped').reason, /达到/)
  assert.deepEqual(f.db.fundingLive.active(), [])
})

test('unconverted fees block the next opening instead of treating unknown costs as zero', async t => {
  const f = fixture(t)
  const first = await closeWithFills(f, continuous, 5, 'BNB')
  f.db.fundingLive.recordIncome(first.owner, due, [], due + 61000)
  assert.match((await f.at(62000)).limit.pending, /非 USDT/)
  f.quote.nextFundingTime = due + hour
  await f.restart(due + hour - 12000)
  await f.at(hour - 11000)
  assert.equal(f.sent.length, 2)
  const rows = (await f.call()).rows
  assert.equal(rows[1].state, 'skipped')
  assert.match(rows[1].reason, /非 USDT/)
  assert.equal(rows[0].state, 'waiting')
})

test('the loss limit offsets profits outside the last 100 records and isolates unrelated plans and owners', async t => {
  const f = fixture(t)
  const [plan] = await f.arm(continuous)
  const live = f.db.fundingLive
  function settled(hoursAgo, net, owner = plan.owner, seriesId = plan.seriesId) {
    const scheduledAt = due - hoursAgo * hour
    const row = { id: owner + ':' + hoursAgo, owner, symbol, seriesId, scheduledAt, state: 'closed',
      entrySentAt: scheduledAt - 1000, entry: { executedQty: '1' } }
    live.add([row])
    const trade = { quantity: '1', price: '1', feeAsset: 'USDT', realizedAsset: 'USDT', fee: 0 }
    live.pnl.recordMatchedExit(row, { orderId: row.id, time: scheduledAt + 100, price: '1', quantity: '1',
      trades: [{ ...trade, event: 'entry', realized: 0 }, { ...trade, event: 'exit', realized: net }] })
    live.recordIncome(owner, scheduledAt, [], scheduledAt + 61000)
  }
  settled(103, -100, plan.owner, 'unrelated')
  settled(102, -100, 'uid:456')
  settled(102, 6)
  for (let h = 101; h > 1; h--) settled(h, 0)
  settled(1, -9)
  assert.equal(live.history(plan.owner).length, 101)
  assert.deepEqual([(await f.call()).rows[0].limit.netUsdt, live.limit.status(plan).settledRounds], [-3, 102])
  // A fresh computation from the SQLite journal must agree with the cache.
  live.limit.retain([])
  assert.equal(live.limit.status(plan).netUsdt, -3)
  live.recordIncome(plan.owner, due - hour,
    [{ symbol, time: due - hour, incomeType: 'FUNDING_FEE', asset: 'USDT', income: '-2' }], due - 1000)
  const stopped = await f.at(-11000)
  assert.equal(stopped.stoppedByLoss, true)
  assert.equal(stopped.netUsdt, -5)
  assert.deepEqual(f.commands, [])
  assert.equal((await f.call()).storageError, false)
})

test('repeated explicit rejections stop once a manual close has left the account flat', async t => {
  const f = fixture(t, { closes: ['reject', 'reject', 'reject'] })
  await openOnce(f)
  assert.equal((await f.at(400)).state, 'retrying')
  f.setPosition(null)
  const row = await f.at(4000)
  assert.equal(row.state, 'closed')
  assert.equal(row.exit, null)
  assert.equal(row.remainingQty, '0')
  assert.equal(row.attempts, 3)
  await f.at(20000)
  assert.equal(f.sent.length, 4)
})

test('a lost order with contradictory position evidence must never close a replacement position', async t => {
  const f = fixture(t, { closes: ['missing'], notFound: true })
  await openOnce(f)
  assert.equal((await f.at(400)).state, 'closing')
  f.setPosition({ symbol, positionSide: 'BOTH', positionAmt: '20' })
  await f.at(7000)
  const row = await f.at(9000)
  assert.equal(row.state, 'review')
  assert.equal(f.sent.length, 2)
  assert.equal((await f.call({ action: 'resolve', id: row.id, confirmFlat: true })).status, 409)
})

test('lost rate direction skips a confirmed plan without an order or leverage change', async t => {
  const f = fixture(t)
  await f.arm()
  f.quote.rate = .01
  assert.equal((await f.at(-9500)).state, 'skipped')
  assert.deepEqual(f.commands, [])
})

test('a working order, unsynced clock, expired preview or missed opening window blocks activation or execution', async t => {
  const opts = { noClock: true }
  const f = fixture(t, opts)
  assert.equal((await f.call(manual)).status, 409)
  opts.noClock = false
  opts.orders = [{ symbol }]
  assert.match((await f.call(manual)).message, /挂单/)
  opts.orders = []
  opts.triggers = [{ symbol }]
  assert.match((await f.call(manual)).message, /条件单/)
  opts.triggers = []
  const check = await f.call(manual)
  await f.at(-12500)
  await f.arm()
  assert.equal((await f.at(-1400)).state, 'skipped')
  assert.equal((await f.call({ action: 'confirm', challenge: check.challenge, confirmLive: true })).status, 409)
  assert.deepEqual(f.commands, [])
})

test('real auto plans recheck the winner, reject duplicates and do not replace a changed symbol', async t => {
  const opts = {}
  const f = fixture(t, opts)
  const auto = { ...manual, mode: 'auto', rankBy: 'rate', rounds: 1 }
  for (const rounds of [0, 25, 1.5]) assert.equal((await f.call({ ...auto, rounds })).status, 409)
  assert.equal((await f.call({ ...auto, rounds: 2, openBeforeMs: 3599999 })).status, 409)
  await f.arm(auto)
  const duplicate = await f.call(manual)
  assert.equal((await f.call({ action: 'confirm', challenge: duplicate.challenge, confirmLive: true })).status, 409)
  await f.at(-11000)
  await f.at(-3000)
  opts.winner = 'OTHERUSDT'
  const row = await f.at(-2000)
  assert.equal(row.state, 'skipped')
  assert.match(row.reason, /最高/)
  assert.equal(f.sent.length, 0)
})

test('positive funding opens short and recovers a lost close response on restart', async t => {
  const f = fixture(t, { unknownClose: true })
  f.quote.rate = .008
  await f.arm({ ...manual, mode: 'auto', rankBy: 'rate', rounds: 1 })
  await f.at(-11500)
  await f.at(-2800)
  await f.at(-2000)
  await f.at(-300)
  await f.at(-100)
  assert.equal((await f.at(400)).state, 'closing')
  await f.restart()
  assert.equal((await f.at(1000)).state, 'closed')
  assert.deepEqual(f.sent.map(r => [r.side, r.reduceOnly, r.quantity]), [['SELL', undefined, '10'], ['BUY', 'true', '10']])
})

test('funding ledger uses only actual signed income for this contract and settlement and preserves it on a later empty read', async t => {
  const opts = {}
  const f = fixture(t, opts)
  await f.arm()
  await f.at(-11000)
  await f.at(-3000)
  await f.at(-2000)
  const row = await f.at(400)
  const action = { action: 'income', id: row.id }
  assert.equal((await f.call(action)).status, 409)
  await f.at(60500)
  assert.deepEqual((await f.call(action)).rows[0].income.entries, [])
  const item = { symbol, asset: 'USDT', income: '-0.01230000', time: due + 1, incomeType: 'FUNDING_FEE' }
  opts.income = [item, { ...item, symbol: 'OTHERUSDT' }, { ...item, time: due - 1 }, { ...item, incomeType: 'COMMISSION' }]
  const result = (await f.call(action)).rows[0]
  assert.equal(result.state, 'closed')
  assert.deepEqual(result.income.entries, [{ asset: 'USDT', income: item.income, time: item.time }])
  opts.income = []
  await f.restart()
  assert.deepEqual((await f.call(action)).rows[0].income.entries, result.income.entries)
  assert.equal(f.sent.length, 2)
})
