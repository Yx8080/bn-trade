import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { manualPositionBasis, platformPnl } from './platform-pnl.js'
import { createPlatformStore, ledgerIdentity } from './platform-store.js'

test('manual futures basis respects additions, reductions, reversals and distinct hedge sides', () => {
  const fill = (side, quantity, price, positionSide = 'BOTH') => ({ symbol: 'BTCUSDT', side, quantity, price, positionSide })
  const buys = [fill('BUY', 1, 100), fill('BUY', 1, 110), fill('SELL', 1, 120)]
  assert.equal(manualPositionBasis(buys)[0].entryPrice, 105)
  assert.deepEqual(manualPositionBasis([...buys, fill('SELL', 3, 95), fill('SELL', 1, 500, 'LONG')]), [
    { symbol: 'BTCUSDT', positionSide: 'BOTH', quantity: -2, entryPrice: 95, firstTradeId: undefined, unrealized: null }
  ])
})

test('stored P&L reads need no exchange call; mismatched holdings and external spot sales cannot inflate valuation', async () => {
  const user = { id:'me', name:'desk', token:'fixture', apiKey:'key', apiSecret:'secret', spotApiKey:'spot', spotApiSecret:'secret' }
  const api = path => new Request('http://local/api/platform/' + path, { headers: { Authorization:'Bearer fixture' } })
  const calls = []
  let externalSale = true
  let liveFuturesQuantity = '3'
  let externalReopen = true
  const spot = [{ symbol:'BTCUSDT', quantity:1, cost:100, firstBuyTime:50, keyIdentity:'private-hash' }]
  const env = { BINANCE_FUTURES_USERS: JSON.stringify([user]),
    orderStore: { copy: {read: () => null}, platform: {
      report: () => ({ total:1, totals:[], rows:[], spot }),
      spotInventory: () => spot,
      futuresFills: () => [{ symbol:'ETHUSDT', positionSide:'BOTH', quantity:2, side:'BUY', price:100, tradeId:'101' }] } },
    fetchBinance: url => {
      calls.push(url.pathname)
      if (url.pathname === '/fapi/v3/positionRisk') return Response.json([{ symbol:'ETHUSDT', positionSide:'BOTH', positionAmt:liveFuturesQuantity,
        entryPrice:'100', markPrice:'200', unRealizedProfit:String(Number(liveFuturesQuantity)*100), marginAsset:'USDT', updateTime:100 }])
      if (url.pathname === '/fapi/v1/userTrades') return Response.json((externalReopen ? ['101','102','103'] : ['101'])
        .map(id => ({ id, symbol:'ETHUSDT', positionSide:'BOTH' })))
      if (url.pathname === '/api/v3/account') return Response.json({ balances:[{asset:'BTC',free:'1',locked:'0'}] })
      if (url.pathname === '/api/v3/myTrades') return Response.json([{symbol:'BTCUSDT',isBuyer:!externalSale,time:55}])
      return Response.json({symbol:'BTCUSDT',price:'120'})
    } }
  assert.equal((await (await platformPnl(api('pnl'), env)).json()).total, 1)
  assert.equal(calls.length, 0)
  const mixed = await (await platformPnl(api('valuation'), env)).json()
  assert.equal(mixed.spot[0].unrealized, null)
  assert.equal(mixed.manualPositions[0].unrealized, null)
  assert(!JSON.stringify(mixed).includes('private-hash'))
  const since = calls.length
  const account = await (await platformPnl(api('valuation?view=account'), env)).json()
  assert.equal(account.accountPositions.state, 'ready')
  assert.equal(account.accountPositions.rows[0].quantity, '3')
  assert.equal(account.accountPositions.rows[0].unrealizedPnl, '300')
  assert.equal(account.spot[0].unrealized, null)
  assert.equal(account.valuationError, '部分历史现货买入无法与当前余额单独匹配。')
  assert(!Object.hasOwn(account, 'manualPositions'))
  assert(!calls.slice(since).includes('/fapi/v1/userTrades'))
  assert(!JSON.stringify(account).includes('private-hash'))
  externalSale = false
  liveFuturesQuantity = '2'
  const equalSize = await (await platformPnl(api('valuation'), env)).json()
  assert.equal(equalSize.spot[0].unrealized, 20)
  assert.equal(equalSize.manualPositions[0].unrealized, null)
  externalReopen = false
  assert.equal((await (await platformPnl(api('valuation'), env)).json()).manualPositions[0].unrealized, 200)
})

test('account position valuation distinguishes verified empty positions, failure and missing futures access', async () => {
  const futures = { id: 'futures', name: 'Futures', token: 'futures-token', apiKey: 'key', apiSecret: 'secret' }
  const spot = { id: 'spot', name: 'Spot', token: 'spot-token', spotApiKey: 'spot-key', spotApiSecret: 'secret' }
  let response = []
  let calls = 0
  const env = {
    BINANCE_FUTURES_USERS: JSON.stringify([futures, spot]),
    orderStore: { platform: { spotInventory: () => [] } },
    fetchBinance: url => {
      assert.equal(url.pathname, '/fapi/v3/positionRisk')
      calls++
      return Response.json(response)
    },
  }
  const read = token => platformPnl(new Request('http://local/api/platform/valuation?view=account',
    { headers: { Authorization: 'Bearer ' + token } }), env).then(result => result.json())
  const empty = (await read(futures.token)).accountPositions
  assert.equal(empty.state, 'ready')
  assert.deepEqual(empty.rows, [])
  assert.ok(Number.isSafeInteger(empty.asOf))
  response = { invalid: true }
  assert.deepEqual((await read(futures.token)).accountPositions, { state: 'unavailable', rows: [], asOf: null })
  assert.deepEqual((await read(spot.token)).accountPositions, { state: 'unconfigured', rows: [], asOf: null })
  assert.equal(calls, 2)
})

test('P&L review uses Shanghai days and includes the whole range across ledger pages, sources and currencies', async t => {
  const now = Date.parse('2026-12-10T05:00:00Z')
  const cutoff = Date.parse('2026-12-03T16:00:00Z')
  const active = Date.parse('2026-12-04T16:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'))
  const user = { id: 'reviewer', name: 'Review', token: 'fixture', apiKey: 'key', apiSecret: 'secret', spotApiKey: 'spot', spotApiSecret: 'secret' }
  const futuresKey = ledgerIdentity(user.id, user.apiKey)
  const spotKey = ledgerIdentity(user.id, user.spotApiKey)
  const insertOrder = db.prepare(`INSERT INTO platform_orders
    (environment,user_id,market,client_id,key_identity,symbol,side,type,time,next_check)
    VALUES ('live',?,?,?,?,?,'BUY','MARKET',?,?)`)
  const insertFill = db.prepare(`INSERT INTO platform_fills
    (environment,user_id,market,client_id,trade_id,time,quantity,quote,price,realized,realized_asset,fee,fee_asset)
    VALUES ('live',?,?,?,CAST(? AS TEXT),?,'1',100,100,?,'USDT',?,?)`)
  const insertCopy = db.prepare(`INSERT INTO copy_executions
    (environment,user_id,client_id,order_id,portfolio_id,key_identity,symbol,direction,kind,time,quantity,price,amounts)
    VALUES ('live',?,?,?,'copy-leader',?,'ETHUSDT','LONG','close',?,1,100,?)`)
  const order = (id, at, options = {}) => insertOrder.run(
    options.owner ?? user.id, options.market ?? 'futures', id, options.key ?? futuresKey,
    options.symbol ?? 'ETHUSDT', at, options.pending ? now : null,
  )
  const fill = (id, index, at, realized, fee, { market = 'futures', asset = 'USDT', owner = user.id } = {}) =>
    insertFill.run(owner, market, id, index, at, realized, fee, asset)
  const copy = (id, at, amounts, key = futuresKey) => insertCopy.run(user.id, id, id, key, at, amounts && JSON.stringify(amounts))

  for (let i = 0; i < 24; i++) {
    order('manual-' + i, active + i)
    fill('manual-' + i, i, active + i, 2, 0.5)
  }
  order('partial', cutoff - 1, { symbol: 'BTCUSDT', pending: true })
  fill('partial', 1, cutoff - 1, 100, 2)
  fill('partial', 2, cutoff, 3, 0.004, { asset: 'BNB' })
  order('future-dated', now + 1)
  fill('future-dated', 1, now + 1, 1000, 2)
  order('former-key', active, { key: 'retired-key' })
  fill('former-key', 1, active, 1000, 0)
  order('different-owner', active, { owner: 'other' })
  fill('different-owner', 1, active, 1000, 0, { owner: 'other' })
  order('spot', active, { market: 'spot', key: spotKey, pending: true })
  fill('spot', 1, active, 0, 0.001, { market: 'spot', asset: 'ETH' })
  copy('settled-copy', active, [{ asset: 'USDT', realized: -4, fees: 1 }, { asset: 'BNB', realized: 0, fees: 0.002 }])
  copy('old-copy', Date.parse('2026-11-15T00:00:00Z'), [{ asset: 'USDT', realized: 50, fees: 1 }])
  copy('archived-copy', Date.parse('2026-01-01T00:00:00Z'), [{ asset: 'USDT', realized: 20, fees: 0 }])
  copy('retired-copy', active, [{ asset: 'USDT', realized: 999, fees: 0 }], 'retired-key')
  copy('pending-copy', active, null)
  copy('stale-pending-copy', cutoff - 1, null)

  const env = { BINANCE_FUTURES_USERS: JSON.stringify([user]), orderStore: { platform: createPlatformStore(db) },
    fetchBinance: () => assert.fail('Review must use the local ledger') }
  const read = query => platformPnl(new Request('http://local/api/platform/pnl' + query,
    { headers: { Authorization: 'Bearer ' + user.token } }), env)
  const legacy = await (await read('?page=1')).json()
  assert.equal(legacy.rows.length, 20)
  assert.equal(Object.hasOwn(legacy, 'review'), false)
  const first = await (await read('?range=7d')).json()
  const second = await (await read('?range=7d&page=2')).json()
  assert.ok(second.rows.length > 0)
  assert.deepEqual(first.review, second.review)
  assert.equal(first.review.from, cutoff)
  assert.equal(first.review.through, now)
  assert.equal(first.review.pendingCount, 3)
  const amount = (rows, source, asset, match = () => true) => rows.find(row => row.source === source && row.asset === asset && match(row))
  assert.deepEqual(amount(first.review.totals, 'manual', 'USDT'),
    { source: 'manual', asset: 'USDT', realized: 51, fees: 12, net: 39, orders: 25 })
  assert.deepEqual(amount(first.review.totals, 'copy', 'USDT'),
    { source: 'copy', asset: 'USDT', realized: -4, fees: 1, net: -5, orders: 1 })
  assert.equal(amount(first.review.totals, 'manual', 'BNB').net, -0.004)
  assert.equal(amount(first.review.totals, 'copy', 'BNB').net, -0.002)
  assert.equal(amount(first.review.totals, 'spot', 'ETH').net, -0.001)
  assert.equal(amount(first.review.symbols, 'manual', 'USDT', row => row.symbol === 'ETHUSDT').net, 36)
  assert.equal(amount(first.review.series, 'manual', 'USDT', row => row.day === '2026-12-04').net, 3)
  assert.equal(amount(first.review.series, 'copy', 'USDT', row => row.day === '2026-12-05').net, -5)

  const month = (await (await read('?range=30d')).json()).review
  assert.equal(month.from, Date.parse('2026-11-10T16:00:00Z'))
  assert.equal(amount(month.totals, 'copy', 'USDT').net, 44)
  assert.equal(amount(month.totals, 'manual', 'USDT').orders, 25)
  assert.equal(amount(month.totals, 'manual', 'USDT').net, 137)
  const all = (await (await read('?range=all')).json()).review
  assert.equal(all.from, null)
  assert.equal(amount(all.totals, 'copy', 'USDT').net, 64)
  assert.equal((await read('?range=7')).status, 400)
})
