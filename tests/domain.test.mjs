import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchObservedTrades, fetchClosedPositions, fetchObservationStatus, fetchPositionAdjustmentFills, formatAdjustmentCount, saveMonitoredPortfolios, formatAmount, formatFee, formatNumber, formatTradeAmount, TradeRequestError } from '../src/trades.ts'
import { formatReturnRate, linearPnl, linearPnlFromMargin, marginReturn, reportedPnl } from '../src/pnl.ts'
import { loadWatchlist, saveWatchlist } from '../src/portfolios.ts'

test('成交金额按绝对值选择显示精度，逐笔盈亏保留两位小数', () => {
  assert.equal(formatTradeAmount(841.810292), '841.81')
  assert.equal(formatTradeAmount(170087.7694986), '170,087.77')
  assert.equal(formatTradeAmount(-1560), '-1,560.00')
  assert.equal(formatTradeAmount(1), '1')
  assert.equal(formatTradeAmount(0), '0')
  assert.equal(formatTradeAmount(0.0000001), '0.0000001')
  assert.equal(formatTradeAmount(0.0000000012), '0.0000000012')
  assert.equal(formatTradeAmount(null), '—')

  const close = { positionSide: 'LONG', side: 'SELL', executedQty: 1, quoteAsset: 'USDT', totalPnl: 3.004 }
  assert.equal(formatAmount(reportedPnl(close), true), '+3.00')
})

test('盈亏和手续费以固定小数位显示，价格保留原有精度', () => {
  assert.equal(formatAmount(4.13655999, true), '+4.14')
  assert.equal(formatAmount(-0.6917235), '-0.69')
  assert.equal(formatAmount(0.48883072), '0.49')
  assert.equal(formatAmount(-0.001, true), '0.00')
  assert.equal(formatAmount(-0.001), '0.00')
  assert.equal(formatAmount(1), '1.00')
  assert.equal(formatAmount(null), '—')
  assert.equal(formatFee(0.05319146), '0.053')
  assert.equal(formatFee(0.05), '0.050')
  assert.equal(formatFee(Number.NaN), '—')
  assert.equal(formatNumber(0.00093765), '0.00093765')
})

test('公开查询保留服务端错误说明和限流时间，纯文本错误回退到 HTTP 状态', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    Response.json({ message: '服务端连接币安超时。' }, { status: 504, headers: { 'Retry-After': '12' } }))
  await assert.rejects(fetchClosedPositions(['1']), error =>
    error instanceof TradeRequestError && error.message === '服务端连接币安超时。'
      && error.status === 504 && error.retryAfterMs === 12_000)
  fetch.mock.mockImplementation(() => new Response('<html>Bad gateway</html>', { status: 502 }))
  await assert.rejects(fetchObservedTrades({ portfolioId: '1', startTime: 0, endTime: 1 }), {
    status: 502, message: '查询接口返回 HTTP 502，请稍后重试。',
  })
})

test('逐笔披露平仓盈亏保留零，排除缺失值、开仓和未成交订单', async t => {
  const close = { positionSide: 'LONG', side: 'SELL', executedQty: '0.001', quoteAsset: 'USDT', totalPnl: '1.50' }
  const rows = [
    close,
    { ...close, positionSide: 'SHORT', side: 'BUY', totalPnl: '-2.25' },
    { ...close, totalPnl: '0' },
    { ...close, totalPnl: ' ' },
    { ...close, totalPnl: null },
    { ...close, side: 'BUY', totalPnl: '50' },
    { ...close, positionSide: 'BOTH' },
    { ...close, executedQty: '0' },
    { ...close, quoteAsset: 'USDC' },
  ]
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/monitor/trades?portfolioId=1&startTime=0&endTime=1&pageSize=10&cursor=next')
    assert.equal(init.body, undefined)
    return Response.json({ list: rows.map((row, i) => ({ ...row, observedId: String(i) })), total: rows.length })
  })
  const page = await fetchObservedTrades({ portfolioId: '1', startTime: 0, endTime: 1 }, 'next')
  assert.equal(page.cursor, undefined)
  assert.deepEqual(page.list.map(reportedPnl), [1.5, -2.25, 0, null, null, null, null, null, 1.5])
})

test('线性合约的多空方向相反，按数量和价差计算毛盈亏', () => {
  assert.equal(linearPnl('LONG', 100, 110, 3), 30)
  assert.equal(linearPnl('SHORT', 100, 110, 3), -30)
  assert.equal(linearPnl('SHORT', 100, 90, 3), 30)
  assert.equal(linearPnl('LONG', 100, 100, 3), 0)
  assert.equal(linearPnl('LONG', 100, 0, 3), null)
  assert.equal(linearPnl('LONG', 100, 90, -3), null)
  assert.equal(linearPnl('LONG', NaN, 90, 3), null)
})

test('按保证金和杠杆试算线性合约盈亏及回报率', () => {
  assert.deepEqual(linearPnlFromMargin('LONG', 100, 110, 100, 5), { pnl: 50, roi: 0.5 })
  assert.deepEqual(linearPnlFromMargin('LONG', 100, 110, 200, 5), { pnl: 100, roi: 0.5 })
  assert.deepEqual(linearPnlFromMargin('SHORT', 100, 110, 100, 5), { pnl: -50, roi: -0.5 })
  assert.deepEqual(linearPnlFromMargin('SHORT', 100, 90, 100, 5), { pnl: 50, roi: 0.5 })
  assert.deepEqual(linearPnlFromMargin('LONG', 100, 1000, 20, 50), { pnl: 9000, roi: 450 })
  assert.deepEqual(linearPnlFromMargin('LONG', 100, 100, 100, 5), { pnl: 0, roi: 0 })
  assert.equal(linearPnlFromMargin('LONG', 100, 110, 0, 5), null)
  assert.equal(linearPnlFromMargin('LONG', 100, 0, 100, 5), null)
  assert.equal(linearPnlFromMargin('LONG', 0, 110, 100, 5), null)
  assert.equal(linearPnlFromMargin('LONG', 100, 110, 100, 1.5), null)
  assert.equal(linearPnlFromMargin('LONG', 100, 110, Number.MAX_VALUE, 5), null)
})

test('保证金收益率按比例显示并保留正负方向，缺少有效保证金时留空', () => {
  assert.equal(formatReturnRate(marginReturn(5, 10)), '50%')
  assert.equal(formatReturnRate(marginReturn(10, 10)), '100%')
  assert.equal(formatReturnRate(marginReturn(-5, 10)), '-50%')
  assert.equal(formatReturnRate(marginReturn(0, 10)), '0%')
  assert.equal(formatReturnRate(marginReturn(10, 0)), '—')
  assert.equal(formatReturnRate(marginReturn(10, NaN)), '—')
})

test('已平仓位一次读取所选组合，保留组合、结算币种与未披露盈亏', async t => {
  const position = { symbol: 'ETHUSDT', positionId: '1173503880041443328', asset: 'USDT',
    side: 'Long', closed: 1795445614673, roi: 0.03, portfolioId: '123' }
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url, '/api/monitor/positions')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), { portfolioIds: ['123', '456'], all: true })
    return Response.json({ total: 2, rows: [
      { ...position, closingPnl: -14523.75111698 },
      { ...position, positionId: '2', closingPnl: null, portfolioId: '456' },
    ] })
  })
  const result = await fetchClosedPositions(['123', '456'])
  assert.equal(result.total, 2)
  assert.deepEqual(result.rows.map(row => [row.positionId, row.closingPnl, row.asset, row.portfolioId]),
    [['1173503880041443328', -14523.75111698, 'USDT', '123'], ['2', null, 'USDT', '456']])
})

test('加减仓成交明细沿用异动类型并按时间倒序，减仓含平仓，同一订单保留逐笔成交', async t => {
  const fills = [
    { id: 'a', orderId: '1', time: 1000, action: 'reduce' },
    { id: 'b', orderId: '2', time: 2000, action: 'add' },
    { id: 'c', orderId: '2', time: 2001, action: 'add' },
    { id: 'd', orderId: '3', time: 3000, action: 'close' },
  ]
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url, 'http://localhost').searchParams.get('endTime'), '4000')
    return Response.json({ fills })
  })
  const ids = async kind => (await fetchPositionAdjustmentFills('', 'wallet', 'BTC:SHORT', new AbortController().signal, kind, 4000))
    .map(fill => fill.id)
  assert.deepEqual(await ids('added'), ['c', 'b'])
  assert.deepEqual(await ids('reduced'), ['d', 'a'])
  assert.deepEqual(await ids(''), ['d', 'c', 'b', 'a'])
  assert.deepEqual(await ids(), ['d', 'c', 'b', 'a'])
})

test('缺订单号时保留真实成交笔数，区分拆单与已识别订单', () => {
  const count = (fillCount, orderCount, fillsWithoutOrderId) =>
    formatAdjustmentCount({ fillCount, orderCount, fillsWithoutOrderId })
  assert.equal(count(2, 1, 0), '2 笔成交 · 1 单')
  assert.equal(count(5_001, 1, 4_999), '5,001 笔成交 · 已识别 1 单')
  assert.equal(count(4, 0, 4), '4 笔成交 · 订单号缺失')
})

test('组合状态只读，保存操作单独提交后台组合配置', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url.startsWith('/api/monitor/status')) return Response.json({ portfolios: [] })
    assert.equal(init.method, 'PUT')
    assert.deepEqual(JSON.parse(init.body), { portfolioIds: ['123'] })
    assert.equal(init.headers.get('Authorization'), 'Bearer session-fixture')
    return new Response(null, { status: 204 })
  })
  await fetchObservationStatus(['123'], new AbortController().signal)
  await saveMonitoredPortfolios(['123'], 'session-fixture')
  const calls = fetchMock.mock.calls.map(({ arguments: [url, init] }) => [url, init.method, init.body])
  assert.deepEqual(calls, [
    ['/api/monitor/status?portfolioId=123', undefined, undefined],
    ['/api/monitor/watchlist', 'PUT', '{"portfolioIds":["123"]}'],
  ])
})

test('不同用户的公开关注列表独立，保留原始默认值和主动清空的列表', t => {
  const records = new Map()
  const oldDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => records.get(key) ?? null,
      setItem: (key, value) => records.set(key, value),
    },
  })
  t.after(() => {
    if (oldDescriptor) Object.defineProperty(globalThis, 'localStorage', oldDescriptor)
    else delete globalThis.localStorage
  })
  const defaults = loadWatchlist('guest')
  assert.deepEqual(defaults, [
    { id: '5075281354358777856', name: '熬鹰资本' },
    { id: '4751838302089254401', name: 'Btc星辰' },
    { id: '5108371059752839168', name: '鎏渊' },
  ])
  const portfolio = { id: '12345678901234567890', name: '示例组合' }
  assert.equal(saveWatchlist('user:a', [portfolio, portfolio]), true)
  assert.deepEqual(loadWatchlist('user:a'), [portfolio])
  assert.deepEqual(loadWatchlist('user:b'), defaults)
  assert.equal(saveWatchlist('user:b', []), true)
  assert.deepEqual(loadWatchlist('user:b'), [])
  assert.deepEqual(loadWatchlist('guest'), defaults)
  const previousId = 'bound-' + 'a'.repeat(64)
  const live = 'live:owner:uid:42'
  const demo = 'testnet:owner:uid:demo:42'
  const spotTestnet = 'testnet:owner:uid:spot-testnet:42'
  assert.equal(saveWatchlist('live:user:' + previousId, [portfolio]), true)
  assert.deepEqual(loadWatchlist(live), defaults)
  assert.deepEqual(loadWatchlist(live, previousId), [portfolio])
  assert.deepEqual(loadWatchlist(live), [portfolio])
  assert.deepEqual(loadWatchlist(demo, previousId), defaults)
  assert.equal(saveWatchlist(demo, []), true)
  assert.deepEqual(loadWatchlist(spotTestnet), defaults)
  assert.deepEqual(loadWatchlist(demo), [])
})
