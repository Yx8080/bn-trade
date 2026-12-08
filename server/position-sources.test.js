import assert from 'node:assert/strict'
import test from 'node:test'
import { isPlatformManualPosition, positionSources, tracePosition } from './position-sources.js'

const position = (quantity, entryPrice = '100') => ({ symbol: 'BTCUSDT', positionSide: 'BOTH', quantity, entryPrice, updateTime: 20 })
const fill = (side, quantity, source, time, options = {}) => ({ symbol: 'BTCUSDT', positionSide: 'BOTH',
  side, quantity, source, time, price: '100', ...options })

test('separates the current leg from previous positions and the opposite hedge side', () => {
  const short = position('-1', '90')
  const rows = [fill('SELL', '3', 'manual', 20, { price: '90' }), fill('BUY', '2', 'copy', 18)]
  assert.deepEqual(tracePosition(short, rows), { complete: true, sources: [{ kind: 'manual' }], manualOnly: true, partialClose: null })
  assert.deepEqual(tracePosition({ ...short, entryPrice: '91' }, rows).sources, [])
  assert.equal(tracePosition({ ...short, updateTime: 21 }, rows).complete, false)
  const hedge = { ...position('2'), positionSide: 'LONG' }
  const legs = [fill('SELL', '5', 'manual', 20, { positionSide: 'SHORT' }),
    fill('BUY', '2', 'untracked', 20, { positionSide: 'LONG' })]
  assert.deepEqual(tracePosition(hedge, legs).sources, [{ kind: 'external' }])
})

test('mixed openings keep portfolio identity and reductions do not pretend to select a specific contributor', () => {
  const added = [fill('BUY', '2', 'copy', 20, { portfolioId: '90071992547409931', price: '110' }),
    fill('BUY', '2', 'manual', 18)]
  assert.deepEqual(tracePosition(position('4', '105'), added), { complete: true, manualOnly: false, partialClose: null,
    sources: [{ kind: 'manual' }, { kind: 'copy', portfolioId: '90071992547409931' }] })
  const reduced = [fill('SELL', '2', 'manual', 20), ...added]
  assert.deepEqual(tracePosition(position('2', '105'), reduced), { sources: [], complete: false, manualOnly: false, partialClose: null })
  const smallerReduction = [fill('SELL', '1', 'untracked', 20), ...added]
  assert.equal(tracePosition(position('3', '105'), smallerReduction).sources.length, 2)
})

test('incomplete history can verify an addition without assigning the pre-existing balance to it', () => {
  assert.deepEqual(tracePosition(position('3'), [fill('BUY', '1', 'manual', 20)]),
    { sources: [{ kind: 'unknown' }, { kind: 'manual' }], complete: false, manualOnly: false, partialClose: null })
  const trimmed = [fill('SELL', '1', 'untracked', 20), fill('BUY', '2', 'manual', 18)]
  assert.deepEqual(tracePosition(position('1'), trimmed),
    { sources: [{ kind: 'manual' }], complete: true, manualOnly: true, partialClose: null })
})

test('journaled copy round trips leave the verified manual base eligible at the combined exchange entry', () => {
  const copy = (kind, quantity, price, time, owner = '1') => fill(kind === 'open' ? 'BUY' : 'SELL', quantity, 'copy', time,
    { price, portfolioId: owner, copyKind: kind, copyDirection: 'LONG' })
  const cycle = [copy('close', '0.03', '120', 20), copy('open', '0.03', '110', 18),
    fill('BUY', '0.10', 'manual', 17)]
  const expected = { complete: true, sources: [{ kind: 'manual' }], manualOnly: true, partialClose: null }
  assert.deepEqual(tracePosition(position('0.1', '102.30769231'), cycle), expected)
  const hedge = { ...position('0.1', '102.30769231'), positionSide: 'LONG' }
  const hedgeFills = [fill('SELL', '0.5', 'untracked', 20, { positionSide: 'SHORT' }),
    ...cycle.map(row => ({ ...row, positionSide: 'LONG' }))]
  assert.deepEqual(tracePosition(hedge, hedgeFills), expected)
  const second = [copy('close', '0.02', '95', 22, '2'), copy('open', '0.02', '90', 21, '2'), ...cycle]
  assert.deepEqual(tracePosition({ ...position('0.1', '100.25641026'), updateTime: 22 }, second), expected)
  for (const mismatch of [{ portfolioId: '2' }, { copyDirection: 'SHORT' }, { copyKind: null }]) {
    assert.equal(tracePosition(position('0.1', '102.30769231'), [{ ...cycle[0], ...mismatch }, ...cycle.slice(1)]).manualOnly, false)
  }
  // An intervening unallocated sell can have consumed some of the copy lot.
  const uncertain = [copy('close', '0.03', '120', 20), fill('SELL', '0.01', 'untracked', 19), ...cycle.slice(1)]
  assert.equal(tracePosition(position('0.09', '102.30769231'), uncertain).manualOnly, false)
})

test('account read shares one history per symbol and manual adoption verifies scope without rereading inventory', async () => {
  const asOf = Date.now()
  const user = { id: 'mock-owner', name: 'mock-owner', token: 'test-token', apiKey: 'fixture', apiSecret: 'fixture-secret' }
  const fills = [{ symbol: 'BTCUSDT', positionSide: 'BOTH', orderId: '90071992547409931', id: '1', time: 20,
    qty: '2', price: '100', commission: '0', commissionAsset: 'USDT', side: 'BUY', realizedPnl: '0' }]
  let calls = []
  const env = { BINANCE_FUTURES_USERS: JSON.stringify([user]), orderStore: {
    platform: { orderIds(environment, owner, key, market, symbol, ids) {
      assert.equal(environment, 'live')
      assert.equal(owner, user.id)
      assert.equal(market, 'futures')
      assert.equal(symbol, 'BTCUSDT')
      return new Set(ids)
    } },
    copy: { orderPortfolios: () => [] },
  }, fetchBinance(url, init) {
    assert.equal(init.method, 'GET')
    calls.push(url.pathname)
    if (url.pathname === '/fapi/v1/income') return Response.json([])
    if (url.pathname.endsWith('/positionRisk')) return Response.json([{ positionAmt: '2', entryPrice: '100', symbol: 'BTCUSDT',
      positionSide: 'BOTH', markPrice: '101', unRealizedProfit: '2', marginAsset: 'USDT', updateTime: 20 }])
    assert.equal(url.pathname, '/fapi/v1/userTrades')
    assert.ok(['20', '21'].includes(url.searchParams.get('endTime')))
    return Response.json(fills)
  } }
  const req = new Request('http://fixture/api/futures/position-sources', { headers: { authorization: 'Bearer test-token' } })
  assert.equal((await positionSources(new Request(req.url), env)).status, 401)
  assert.equal((await positionSources(new Request(req.url, { method: 'POST' }), env)).status, 405)
  const { positions } = await (await positionSources(req, env)).json()
  const [{ settledFunding, ...row }] = positions
  assert.deepEqual(row, { ...position('2'), complete: true, sources: [{ kind: 'manual' }],
    partialClose: { quantity: '0', realizedPnl: '0', asset: 'USDT', openedAt: 20 } })
  assert.equal(settledFunding.scope, 'symbol')
  assert.deepEqual(settledFunding.amounts, [])
  assert.ok(settledFunding.through >= asOf)
  assert.deepEqual(calls, ['/fapi/v3/positionRisk', '/fapi/v1/userTrades', '/fapi/v1/income'])
  calls = []
  const actual = { symbol: 'BTCUSDT', direction: 'LONG', quantity: 2, entryPrice: 100, updateTime: 20 }
  assert.equal(await isPlatformManualPosition(env, user, 'live', actual), true)
  assert.deepEqual(calls, ['/fapi/v1/userTrades'])
  assert.equal(await isPlatformManualPosition(env, user, 'live', { ...actual, updateTime: 21 }), false)
})

test('older manual base requires exchange history covering both the ledger anchor and the current snapshot', async () => {
  const user = { id: 'uid:21', apiKey: 'fixture', apiSecret: 'test' }
  const row = (id, side, qty, price, time) => ({ id, orderId: id, side, qty, price, time, positionSide: 'BOTH', symbol: 'BTCUSDT',
    commissionAsset: 'USDT', commission: '0', realizedPnl: '0' })
  const history = [row('201', 'BUY', '0.10', '100', 1), row('205', 'BUY', '0.03', '110', 18), row('209', 'SELL', '0.03', '120', 20)]
  const portfolios = [{ orderId: '205', portfolioId: '42', copyKind: 'open', copyDirection: 'LONG' },
    { orderId: '209', portfolioId: '42', copyKind: 'close', copyDirection: 'LONG' }]
  let older = history
  const cursors = []
  const env = { orderStore: { platform: {
    orderIds: (_env, _id, _key, _market, _symbol, ids) => new Set(ids.filter(id => id === '201')),
    futuresFills(environment, id, keys) {
      assert.deepEqual([environment, id, keys], ['live', 'uid:21', { futures: 'uid:21', spot: null }])
      return [{ symbol: 'BTCUSDT', positionSide: 'BOTH', side: 'BUY', quantity: 0.1, price: 100, tradeId: '201' }]
    },
  }, copy: { orderPortfolios: () => portfolios } }, fetchBinance(url) {
    const fromId = url.searchParams.get('fromId')
    cursors.push(fromId)
    assert.equal(url.pathname, '/fapi/v1/userTrades')
    return Response.json(fromId ? older : history.slice(1))
  } }
  const live = { symbol: 'BTCUSDT', direction: 'LONG', quantity: 0.1, entryPrice: 102.30769231, updateTime: 20 }
  assert.equal(await isPlatformManualPosition(env, user, 'live', live), true)
  assert.deepEqual(cursors, [null, '201'])
  older = history.slice(0, -1)
  assert.equal(await isPlatformManualPosition(env, user, 'live', live), false)
})

test('partial-close P&L uses actual reductions in the current round and ignores the opposite hedge leg', () => {
  const long = { ...position('0.5'), positionSide: 'LONG', marginAsset: 'USDT' }
  const hedge = (side, quantity, time, realizedPnl, positionSide = 'LONG') =>
    fill(side, quantity, 'untracked', time, { positionSide, realizedPnl, marginAsset: 'USDT' })
  const rows = [
    hedge('SELL', '0.1', 20, '-2.01'),
    hedge('BUY', '0.2', 19, '70', 'SHORT'),
    hedge('SELL', '0.3', 18, '10.1'),
    hedge('SELL', '0.1', 16, '0'),
    hedge('BUY', '1', 15, '0'),
    hedge('SELL', '2', 13, '100'),
  ]
  assert.deepEqual(tracePosition(long, rows).partialClose, { quantity: '0.5', realizedPnl: '8.09', asset: 'USDT', openedAt: 15 })
  assert.equal(tracePosition(long, rows.slice(0, 4)).partialClose, null)
  assert.equal(tracePosition(long, [{ ...rows[0], marginAsset: 'USDC' }, ...rows.slice(1)]).partialClose, null)
  assert.equal(tracePosition(long, [{ ...rows[0], realizedPnl: undefined }, ...rows.slice(1)]).partialClose, null)

  const breakevenRows = [hedge('SELL', '0.5', 20, '0'), hedge('BUY', '1', 19, '0')]
  assert.deepEqual(tracePosition(long, breakevenRows).partialClose, { quantity: '0.5', realizedPnl: '0', asset: 'USDT', openedAt: 19 })
  assert.equal(tracePosition({ ...long, updateTime: 21 }, rows).partialClose, null)
  assert.equal(tracePosition({ ...long, updateTime: 21 }, rows, true).partialClose.realizedPnl, '8.09')
  assert.equal(tracePosition({ ...long, updateTime: 22 }, rows, true).partialClose, null)
})

test('a reversal assigns profit on the old direction to the old round, even if remaining source attribution is uncertain', () => {
  const short = { ...position('-2'), marginAsset: 'USDT' }
  const rows = [fill('BUY', '1', 'untracked', 20, { price: '110', realizedPnl: '-10' }),
    fill('SELL', '4', 'unverified', 19, { realizedPnl: '20' }), fill('BUY', '1', 'manual', 18, { realizedPnl: '0' })]
  const traced = tracePosition(short, rows)
  assert.equal(traced.complete, false)
  assert.deepEqual(traced.partialClose, { quantity: '1', realizedPnl: '-10', asset: 'USDT', openedAt: 19 })
})

test('account partial-close history includes older Binance-side reductions and requires proof of the opening round', async () => {
  const now = Date.now()
  const week = 7 * 86_400_000
  const updatedAt = now - 50_000
  const user = { id: 'old-open', name: 'Old open', token: 'fixture-token', apiKey: 'fixture', apiSecret: 'fixture-secret' }
  const row = (id, time, side, qty, realizedPnl) => ({ id, orderId: id, time, side, qty, realizedPnl,
    symbol: 'BTCUSDT', positionSide: 'BOTH', price: '100', commission: '1', commissionAsset: 'USDT', marginAsset: 'USDT' })
  const history = [row('3', updatedAt, 'SELL', '3', '-8.5'), row('2', now - week * 1.5, 'SELL', '2', '30'),
    row('1', now - week * 2, 'BUY', '10', '0')]
  const windows = []
  const env = { BINANCE_FUTURES_USERS: JSON.stringify([user]), orderStore: {
    platform: { orderIds: () => new Set() }, copy: { orderPortfolios: () => [] }, hasUnlinkedRequests: () => false,
  }, fetchBinance(url, options) {
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.get('X-MBX-APIKEY'), user.apiKey)
    if (url.pathname.endsWith('/positionRisk')) return Response.json([{ positionAmt: '5', entryPrice: '100',
      symbol: 'BTCUSDT', positionSide: 'BOTH', markPrice: '103', unRealizedProfit: '15', marginAsset: 'USDT', updateTime: updatedAt + 1 }])
    if (url.pathname === '/fapi/v1/income') {
      assert.equal(url.searchParams.get('incomeType'), 'FUNDING_FEE')
      return new Response('[{"tranId":90071992547409931,"time":' + (now - week / 2) + ',"symbol":"BTCUSDT","incomeType":"FUNDING_FEE","asset":"USDT","income":"15.2"}]')
    }
    assert.equal(url.pathname, '/fapi/v1/userTrades')
    assert.equal(url.searchParams.get('symbol'), 'BTCUSDT')
    const start = Number(url.searchParams.get('startTime') ?? now - week)
    const end = Number(url.searchParams.get('endTime') ?? now)
    assert.ok(end - start <= week)
    windows.push([start, end])
    return Response.json(history.filter(fill => fill.time >= start && fill.time <= end))
  } }
  const req = new Request('http://fixture/api/futures/position-sources', { headers: { authorization: 'Bearer fixture-token' } })
  const read = async () => {
    const response = await positionSources(req, env)
    assert.equal(response.status, 200)
    const { positions: [row] } = await response.json()
    return row
  }
  const confirmed = await read()
  assert.deepEqual(confirmed.partialClose, { quantity: '5', realizedPnl: '21.5', asset: 'USDT', openedAt: now - week * 2 })
  assert.equal(confirmed.settledFunding.scope, 'position')
  assert.deepEqual(confirmed.settledFunding.amounts, [{ asset: 'USDT', amount: '15.2' }])
  assert.equal(windows[1][1], updatedAt + 1)
  assert.ok(windows[2][1] < windows[1][0])
  history.pop()
  const incomplete = await read()
  assert.equal(incomplete.partialClose, null)
  assert.equal(incomplete.settledFunding.scope, 'symbol')
})
