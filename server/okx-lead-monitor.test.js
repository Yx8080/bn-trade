import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { okxLeadUrl, parseOkxLeadId } from '../shared/lead-portfolios.js'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createMonitorApi, okxPositionsPath, okxStatusPath } from './monitor-api.js'
import { createOkxLeadMonitor } from './okx-lead-monitor.js'

const code = 'Ab0123456789cDeF'
const id = `okx:${code}`
const start = 1_800_000_000_000
const large = 9_007_199_254_740_992n
const filled = (subPosId, fields = {}) => ({ subPosId: String(subPosId), uniqueCode: code, instType: 'SWAP',
  instId: 'BTC-USDT-SWAP', posSide: 'net', subPos: '-2.25', openTime: String(start - 2_000),
  openAvgPx: '3.5e4', markPx: '36000', upl: '-2.25', ccy: 'USDT', ...fields })
const ok = data => Response.json({ code: '0', data })

test('OKX profile links and raw IDs preserve case and namespace numeric codes', () => {
  assert.equal(parseOkxLeadId(okxLeadUrl(id)), id)
  assert.equal(parseOkxLeadId(code), id)
  assert.equal(parseOkxLeadId('381749205163847291'), 'okx:381749205163847291')
  assert.equal(parseOkxLeadId('https://okx.com/zh-hant/copy-trading/account/' + code + '?tab=trade'), id)
  for (const input of ['https://www.okx.com/orbit/user/381749205163847291', 'https://www.okx.com.evil.test/copy-trading/account/' + code,
    'https://www.binance.com/zh-CN/copy-trading/lead-details/381749205163847291', 'okx:short', code + '0']) {
    assert.equal(parseOkxLeadId(input), undefined)
  }
})

test('a complete OKX sample replaces current subpositions and persists separately from closing history', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const dir = mkdtempSync(join(tmpdir(), 'bn-okx-leads-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'orders.sqlite')
  let now = start
  const db = createLocalOrderDb(file)
  const paths = []
  const protectedRow = filled(large + 1n, { instId: '', subPos: '', openTime: '', openAvgPx: '', markPx: '', upl: '' })
  const fetchOkx = async (url, init) => {
    assert.equal(url.origin, 'https://www.okx.com')
    assert.equal(url.searchParams.get('instType'), 'SWAP')
    assert.equal(url.searchParams.get('uniqueCode'), code)
    assert.equal(init.headers.Authorization, undefined)
    paths.push(url.pathname)
    if (url.pathname.endsWith('public-subpositions-history')) {
      return ok([filled(large, { closeTime: String(start - 1_000), closeAvgPx: '34000', pnl: '0' })])
    }
    if (now === start) {
      const json = JSON.stringify({ code: '0', data: [filled(large), protectedRow] })
      return new Response(json.replace(/("subPosId":)"(\d+)"/g, '$1$2'))
    }
    if (now === start + 8_000) return Response.json({ code: '50011', data: [] })
    return ok([])
  }
  const monitor = createOkxLeadMonitor({ now: () => now, getPortfolioIds: () => [id], getStore: () => db.okxLeads, fetchOkx })
  const read = (store, kind, other) => store.page({ portfolioIds: [id], kind, ...other })
  try {
    await monitor.poll()
    const current = read(db.okxLeads, 'current')
    assert.equal(current.total, 2)
    assert.deepEqual(current.rows.map(row => [row.positionId, row.direction, row.quantity, row.pnl, row.symbol]), [
      [String(large + 1n), null, null, null, null], [String(large), 'short', 2.25, -2.25, 'BTC-USDT-SWAP'],
    ])
    assert.equal(read(db.okxLeads, 'current', { symbol: ' btcusdt ' }).total, 1)
    now += 1_000
    await monitor.poll()
    assert.equal(read(db.okxLeads, 'closed').rows[0].pnl, 0)
    assert.equal(read(db.okxLeads, 'current').total, 2)
    assert.equal(paths.length, 2)
    now = start + 8_000
    await monitor.poll()
    assert.equal(read(db.okxLeads, 'current').total, 2)
    assert.match(monitor.status([id])[0].current.error, /限流/)
    assert.equal(monitor.status([id])[0].current.lastSuccessAt, start)
    now = start + 67_999
    await monitor.poll()
    assert.equal(paths.length, 3)
    now++
    await monitor.poll()
    now += 1_000
    await monitor.poll()
    assert.equal(read(db.okxLeads, 'current').total, 0)
    assert.equal(read(db.okxLeads, 'closed').total, 1)
    assert.equal(db.copySignals.status(id), undefined)
  } finally {
    await monitor.close()
    db.close()
  }
  const reopened = createLocalOrderDb(file)
  try {
    assert.equal(read(reopened.okxLeads, 'closed').rows[0].observedAt, start + 1_000)
    assert.equal(reopened.okxLeads.status(id).current.error, '')
  } finally { reopened.close() }
})

test('a repeated OKX history page preserves the archive and never publishes an incomplete snapshot', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  let now = start
  let repeated = true
  const rows = Array.from({ length: 100 }, (_, index) => filled(200 - index, { closeTime: String(start - 1_000 - index) }))
  const requests = []
  const monitor = createOkxLeadMonitor({ now: () => now, getPortfolioIds: () => [id], getStore: () => db.okxLeads,
    fetchOkx: async url => {
      if (url.pathname.endsWith('public-current-subpositions')) return ok([])
      requests.push(url.searchParams.get('after'))
      if (!url.searchParams.has('after') || repeated) return ok(rows)
      return ok([filled(9, { closeTime: String(start) })])
    },
  })
  try {
    await monitor.poll()
    now += 1_000
    await monitor.poll()
    assert.equal(monitor.status([id])[0].closed.lastSuccessAt, null)
    now += 1_000
    await monitor.poll()
    assert.match(monitor.status([id])[0].closed.error, /格式异常/)
    assert.equal(db.okxLeads.page({ portfolioIds: [id], kind: 'closed' }).total, 0)
    repeated = false
    now += 5_000
    await monitor.poll()
    now += 1_000
    await monitor.poll() // Current positions are due again while history has more pages.
    now += 1_000
    await monitor.poll()
    assert.deepEqual(requests, [null, '101', null, '101'])
    const first = db.okxLeads.page({ portfolioIds: [id], kind: 'closed', pageSize: 1 })
    assert.equal(first.total, 101)
    assert.equal(first.rows[0].positionId, '9')
    assert.equal(first.rows[0].observedAt, now)
    const next = db.okxLeads.page({ portfolioIds: [id], kind: 'closed', pageNumber: 2, pageSize: 1 })
    assert.equal(next.rows[0].observedAt, now - 2_000)
  } finally {
    await monitor.close()
    db.close()
  }
})

test('the shared watchlist accepts both exchanges and routes them to separate monitor APIs', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  const api = createMonitorApi({ orderStore: db })
  const request = (path, options) => api.handle(new Request('http://localhost' + path, options))
  const write = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  try {
    const watchlist = '/api/monitor/watchlist'
    const binanceId = '123456789012345678'
    const okxId = 'okx:' + binanceId
    assert.equal((await request(watchlist, write('PUT', { portfolioIds: [binanceId] }))).status, 204)
    const added = await request(watchlist, write('PUT', { exchange: 'okx', portfolioIds: [okxId] }))
    assert.equal(added.status, 200)
    assert.deepEqual((await added.json()).portfolioIds, [binanceId, okxId])
    assert.deepEqual((await (await request(watchlist)).json()).portfolioIds, [binanceId, okxId])
    assert.deepEqual((await (await request('/api/monitor/status?portfolioId=' + binanceId)).json()).portfolios.map(row => row.portfolioId), [binanceId])
    assert.deepEqual((await (await request(okxStatusPath + '?portfolioId=' + okxId)).json()).portfolios.map(row => row.portfolioId), [okxId])
    assert.equal((await request('/api/monitor/status?portfolioId=' + okxId)).status, 400)
    assert.equal((await request(okxPositionsPath, write('POST', { portfolioIds: [binanceId], kind: 'closed' }))).status, 400)
    assert.deepEqual(await (await request(okxPositionsPath, write('POST', { portfolioIds: [okxId], kind: 'closed' }))).json(),
      { rows: [], total: 0, pageSize: 25 })
    assert.equal((await request(watchlist, write('PUT', { exchange: 'okx', portfolioIds: ['okx:short'] }))).status, 400)
    assert.equal((await request(watchlist, write('PUT', { portfolioIds: [] }))).status, 204)
    assert.deepEqual((await (await request(watchlist)).json()).portfolioIds, [okxId])
  } finally {
    await api.close()
    db.close()
  }
})
