import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import nodemailer from 'nodemailer'
import { defaultLeadPortfolios } from '../shared/lead-portfolios.js'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { createApiMiddleware } from './api.js'
import { createCloseMailService } from './close-mail.js'
import { hyperliquidFills } from './hyperliquid-source.js'

const epoch = 1_800_000_000_000
const env = {
  MONITOR_EMAIL_TO: 'recipient@example.test',
  MONITOR_EMAIL_SMTP_HOST: 'smtp.example.test',
  MONITOR_EMAIL_SMTP_PORT: '587',
  MONITOR_EMAIL_SMTP_USER: 'trades@example.test',
  MONITOR_EMAIL_SMTP_PASSWORD: 'test password',
}

const record = (db, portfolioId, time, orderId, overrides) => db.observedTrades.record(portfolioId, {
  startTime: time, endTime: time,
  rows: [{ symbol: 'BTCUSDT', side: 'SELL', positionSide: 'LONG', orderId, executedQty: 0.3,
    avgPrice: 42000, totalPnl: 0, orderUpdateTime: time, ...overrides }],
})

test('trade alerts retain closing deliveries and skip pre-upgrade openings for an existing mailbox', async t => {
  assert.equal(createCloseMailService({ env: {}, getStore() { assert.fail('SMTP is disabled') } }), undefined)
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-mail-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const database = join(directory, 'mail.sqlite')
  let now = epoch
  const outbox = []
  const fetchBinance = t.mock.fn(url => Response.json({ code: '000000', data: {
    nickname: url.searchParams.get('portfolioId') === '42' ? '  公开交易员  ' : null,
  } }))
  const start = db => createCloseMailService({
    env, now: () => now, getStore: () => db.closeMail, getPortfolioIds: () => db.monitorWatchlists.ids(), fetchBinance,
    createTransport(options) {
      assert.equal(options.requireTLS, true)
      assert.equal(options.secure, false)
      return { async sendMail(mail) { outbox.push(mail) } }
    },
  })
  let db = createLocalOrderDb(database)
  db.monitorWatchlists.save(undefined, ['42'])
  const legacy = new DatabaseSync(database)
  try {
    const mailbox = createHash('sha256').update(JSON.stringify(env.MONITOR_EMAIL_TO)).digest('hex')
    legacy.prepare('INSERT INTO monitor_mail_sources (mailbox, portfolio_id, since) VALUES (?, ?, ?)').run(mailbox, '42', now - 5000)
  } finally { legacy.close() }
  record(db, '42', now - 6000, 'older-close')
  record(db, '42', now - 2, 'legacy-open', { side: 'BUY' })
  record(db, '42', now - 1, 'pending-close', { symbol: 'ETHUSDT' })
  let service = start(db)
  await service.poll()
  assert.deepEqual(outbox.map(item => item.subject), ['公开交易员 平多 ETHUSDT'])
  now += 1000
  record(db, '42', now, 'open-long', { side: 'BUY', quoteQuantity: 12600 })
  record(db, '42', now, 'open-short', { side: 'SELL', positionSide: 'SHORT' })
  record(db, '42', now, 'long')
  record(db, '42', now, 'short', { side: 'BUY', positionSide: 'SHORT' })
  record(db, '43', now, 'unwatched')
  record(db, '42', now, 'unknown', { positionSide: 'BOTH' })
  await service.poll()
  assert.deepEqual(outbox.map(item => item.subject), ['公开交易员 平多 ETHUSDT',
    '公开交易员 加多 BTCUSDT', '公开交易员 开空 BTCUSDT', '公开交易员 减多 BTCUSDT', '公开交易员 平空 BTCUSDT'])
  assert.equal(fetchBinance.mock.callCount(), 1)
  assert.match(outbox[1].text, /成交额　12600 USDT/)
  assert.doesNotMatch(outbox[1].text, /披露盈亏/)
  assert.match(outbox[3].text, /披露盈亏　0 USDT/)
  assert.match(outbox[3].text, /lead-details\/42/)
  assert.equal(outbox[3].to, env.MONITOR_EMAIL_TO)
  assert.equal(new Set(outbox.map(item => item.messageId)).size, 5)
  await service.close()
  db.close()

  now += 60_000
  db = createLocalOrderDb(database)
  service = start(db)
  try {
    record(db, '42', now, 'long', { executedQty: 0.4 })
    record(db, '42', now, 'open-long', { side: 'BUY', executedQty: 0.4 })
    await service.poll()
    assert.equal(outbox.length, 5)
    db.monitorWatchlists.save(undefined, ['42', '43'])
    await service.poll()
    assert.equal(outbox.length, 5)
    now += 1000
    record(db, '43', now, 'watched')
    await service.poll()
    assert.equal(outbox.length, 6)
    assert.equal(outbox[5].subject, '43 平多 BTCUSDT')
  } finally {
    await service.close()
    db.close()
  }
})

test('mail failures retry after a delay and another worker cannot send a reserved job', async t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const ids = ['42']
  db.closeMail.claim('mailbox', ids, epoch)
  record(db, ids[0], epoch + 10, 'close')
  const when = epoch + 100
  const first = db.closeMail.claim('mailbox', ids, when)
  assert.equal(first.attempts, 1)
  assert.equal(db.closeMail.claim('mailbox', ids, when + 1), undefined)
  assert.equal(db.closeMail.retry(first, when), true)
  assert.equal(db.closeMail.claim('mailbox', ids, when + 14_999), undefined)
  const second = db.closeMail.claim('mailbox', ids, when + 15_000)
  assert.equal(second.attempts, 2)
  assert.equal(second.tradeId, first.tradeId)
  db.closeMail.sent(second, when + 15_000)
  assert.equal(db.closeMail.claim('mailbox', ids, when + 1_000_000), undefined)

  const tradedAt = when + 1_000_000
  record(db, ids[0], tradedAt, 'nearly-expired')
  const failedAt = tradedAt + 4 * 60_000 + 50_000
  const expiring = db.closeMail.claim('mailbox', ids, failedAt)
  assert.equal(expiring.attempts, 1)
  assert.equal(db.closeMail.retry(expiring, failedAt), false)
  assert.equal(db.closeMail.claim('mailbox', ids, failedAt + 120_000), undefined)
})

test('a restart sends fresh trades and keeps hours-old fills in the archive without emailing them', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-mail-freshness-'))
  const database = join(directory, 'mail.sqlite')
  t.after(async () => { await rm(database, { force: true }); await rmdir(directory) })
  const { id } = defaultLeadPortfolios[0]
  const sent = []
  let now = epoch
  async function withService(check) {
    const db = createLocalOrderDb(database)
    const service = createCloseMailService({ env, now: () => now, getStore: () => db.closeMail,
      getPortfolioIds: () => [id], createTransport: () => ({ async sendMail(mail) { sent.push(mail.subject) } }) })
    try {
      await service.poll()
      await check(db, service)
    }
    finally { await service.close(); db.close() }
  }

  await withService(async (db, service) => {
    now += 1000
    record(db, id, now, 'already-sent', { symbol: 'BTCUSDT' })
    await service.poll()
    now += 1000
    record(db, id, now, 'stale-after-restart', { symbol: '1000PEPEUSDT' })
  })
  now += 4 * 60 * 60_000
  await withService(async (db, service) => {
    record(db, id, now - 1000, 'new-close', { symbol: 'ETHUSDT' })
    await service.poll()
    assert.deepEqual(sent, ['熬鹰 平多 BTCUSDT', '熬鹰 平多 ETHUSDT'])
    const archive = db.observedTrades.page({ portfolioId: id, startTime: epoch, endTime: now })
    assert.deepEqual(archive.list.map(trade => trade.symbol), ['ETHUSDT', '1000PEPEUSDT', 'BTCUSDT'])
  })
})

test('an alert stops after two attempts and stays exhausted after the service reopens SQLite', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-mail-limit-'))
  const database = join(directory, 'mail.sqlite')
  t.after(async () => { await rm(database, { force: true }); await rmdir(directory) })
  const { id } = defaultLeadPortfolios[0]
  let now = epoch
  const sendMail = t.mock.fn(async mail => {
    if (mail.subject.endsWith('BTCUSDT')) throw Object.assign(Error('delivery failed'), { code: 'EENVELOPE' })
  })
  async function run(check) {
    const db = createLocalOrderDb(database)
    const service = createCloseMailService({ env, now: () => now, getStore: () => db.closeMail,
      getPortfolioIds: () => [id], createTransport: () => ({ sendMail }) })
    try { await check(db, service) }
    finally { await service.close(); db.close() }
  }

  await run(async (db, service) => {
    await service.poll()
    now += 1000
    record(db, id, now, 'failing-close')
    await service.poll()
    assert.equal(sendMail.mock.callCount(), 1)
    now += 14_999
    await service.poll()
    assert.equal(sendMail.mock.callCount(), 1)
    now++
    await service.poll()
    assert.equal(sendMail.mock.callCount(), 2)
    const [first, second] = sendMail.mock.calls.map(({ arguments: [mail] }) => mail.messageId)
    assert.equal(first, second)
  })

  now += 180_000
  await run(async (db, service) => {
    await service.poll()
    assert.equal(sendMail.mock.callCount(), 2)
    now++
    record(db, id, now, 'new-close', { symbol: 'ETHUSDT' })
    await service.poll()
    assert.deepEqual(sendMail.mock.calls.map(({ arguments: [mail] }) => mail.subject),
      ['熬鹰 平多 BTCUSDT', '熬鹰 平多 BTCUSDT', '熬鹰 平多 ETHUSDT'])
  })
})

test('additional recipients start with new orders and have separate delivery and retry records', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const db = createLocalOrderDb(':memory:')
  const { id } = defaultLeadPortfolios[0]
  db.monitorWatchlists.save(undefined, [id])
  const first = env.MONITOR_EMAIL_TO
  const second = 'teammate@example.test'
  let now = epoch
  let failing
  const outbox = []
  const start = to => createCloseMailService({
    env: { ...env, MONITOR_EMAIL_TO: to }, now: () => now,
    getStore: () => db.closeMail, getPortfolioIds: () => db.monitorWatchlists.ids(),
    createTransport: () => ({ async sendMail(mail) {
      if (mail.to === failing) throw Object.assign(Error('recipient refused'), { code: 'EENVELOPE' })
      outbox.push(mail)
    } }),
  })
  let service = start(first)
  t.after(async () => { await service.close(); db.close() })
  await service.poll()
  now += 1000
  record(db, id, now, 'existing')
  await service.poll()
  assert.deepEqual(outbox.map(mail => mail.to), [first])
  await service.close()

  now += 1000
  service = start(`${first}, ${first}，${second}`)
  await service.poll()
  assert.deepEqual(outbox.map(mail => mail.to), [first])
  now += 1000
  record(db, id, now, 'new-open', { side: 'BUY' })
  failing = second
  await service.poll()
  assert.deepEqual(outbox.map(mail => mail.to), [first, first])
  assert.equal(outbox[1].subject, '熬鹰 开多 BTCUSDT')
  assert.match(outbox[1].text, /组合　熬鹰资本/)
  assert.deepEqual(await service.sendTest(), { sent: 1, failed: 1 })
  assert.match(outbox[2].subject, /\[测试\]/)

  failing = undefined
  now += 15_000
  await service.poll()
  assert.equal(outbox.length, 4)
  assert.equal(outbox[3].to, second)
  assert.equal(outbox[3].subject, outbox[1].subject)
  assert.equal(outbox[3].text, outbox[1].text)
  assert.notEqual(outbox[3].messageId, outbox[1].messageId)
  assert.ok(outbox.every(mail => mail.cc === undefined && mail.bcc === undefined))
  await service.poll()
  assert.equal(outbox.length, 4)
})

test('Binance and OKX use each portfolio mode and send the operations available from that source', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: epoch })
  const db = createLocalOrderDb(':memory:')
  const binance = '42'
  const okx = 'okx:ABCDEFGHIJKLMNOP'
  const ids = [binance, okx]
  const names = { [okx]: '欧易带单员' }
  db.monitorWatchlists.replace(undefined, ids, names, { [binance]: 'open-close' })
  const outbox = []
  const service = createCloseMailService({ env, getStore: () => db.closeMail,
    getPortfolioIds: () => db.monitorWatchlists.ids(), getPortfolioName: id => db.monitorWatchlists.name(id),
    createTransport: () => ({ async sendMail(mail) { outbox.push(mail) } }) })
  t.after(async () => { await service.close(); db.close() })
  await service.poll()

  function recordCycle(offset, positionId) {
    const base = epoch + offset
    record(db, binance, base + 1000, `${offset}-open`, { side: 'BUY', executedQty: 2 })
    record(db, binance, base + 2000, `${offset}-add`, { side: 'BUY', executedQty: 1 })
    record(db, binance, base + 3000, `${offset}-reduce`, { executedQty: 1 })
    record(db, binance, base + 4000, `${offset}-close`, { executedQty: 2 })
    const position = { positionId, symbol: 'AVAX-USDT-SWAP', direction: 'short', asset: 'USDT',
      openedAt: base + 1100, openPrice: 42 }
    for (const [delta, quantity] of [[1100, 4], [2100, 6], [3100, 5]]) {
      const at = base + delta
      db.okxLeads.record({ portfolioId: okx, current: { lastSuccessAt: at } }, 'current', new Map([[positionId,
        { ...position, quantity, observedAt: at }]]))
    }
    const closedAt = base + 4100
    db.okxLeads.record({ portfolioId: okx, closed: { lastSuccessAt: closedAt } }, 'closed', new Map([[positionId,
      { ...position, closedAt, quantity: 5, otherPrice: 40, pnl: 10, observedAt: closedAt }]]))
  }
  async function pollAt(at) {
    t.mock.timers.setTime(at)
    await service.poll()
    await service.poll()
  }

  recordCycle(0, '1001')
  await pollAt(epoch + 5000)
  assert.deepEqual(outbox.map(mail => mail.subject), [
    '42 开多 BTCUSDT', '[OKX] 欧易带单员 开空 AVAX-USDT-SWAP', '[OKX] 欧易带单员 加空 AVAX-USDT-SWAP',
    '[OKX] 欧易带单员 减空 AVAX-USDT-SWAP', '42 平多 BTCUSDT', '[OKX] 欧易带单员 平空 AVAX-USDT-SWAP',
  ])
  assert.match(outbox[2].text, /仓位数量　4 → 6 张\n观察时间/)
  assert.match(outbox[5].text, /披露平仓盈亏　10 USDT/)

  db.monitorWatchlists.replace(undefined, ids, names, { [binance]: 'all', [okx]: 'open-close' })
  await pollAt(epoch + 6000)
  assert.equal(outbox.length, 6)
  recordCycle(10_000, '1002')
  await pollAt(epoch + 15_000)
  assert.deepEqual(outbox.slice(6).map(mail => mail.subject), [
    '42 开多 BTCUSDT', '[OKX] 欧易带单员 开空 AVAX-USDT-SWAP', '42 加多 BTCUSDT',
    '42 减多 BTCUSDT', '42 平多 BTCUSDT', '[OKX] 欧易带单员 平空 AVAX-USDT-SWAP',
  ])
})

test('Hyperliquid sends openings, full closes and reversals without waiting and applies future mode changes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const address = '0x' + '1'.repeat(40)
  const id = 'hyperliquid:' + address
  db.monitorWatchlists.replace(undefined, [id], {})
  assert.equal(db.monitorWatchlists.getRecord().portfolioMailModes[id], 'open-close')
  db.hyperliquidMail.sync(['mailbox'], [address], epoch)
  const fill = (id, time, start, side, quantity) => ({ id, time, start, side, quantity })
  const add = fill('add', epoch + 2000, 1, 'B', 1)
  for (const event of [fill('open', epoch + 1000, 0, 'B', 1), add, fill('reduce', epoch + 3000, 2, 'A', 1),
    fill('close', epoch + 4000, 1, 'A', 1), fill('reverse', epoch + 5000, -1, 'B', 2)]) {
    db.hyperliquidMail.enqueue(address, event, event.time)
  }
  const first = db.hyperliquidMail.claim('mailbox', epoch + 5000)
  assert.deepEqual(first.fills.map(({ fill }) => fill.id), ['open', 'close', 'reverse'])
  db.hyperliquidMail.sent(first, epoch + 5000)

  t.mock.timers.setTime(epoch + 40_000)
  db.monitorWatchlists.replace(undefined, [id], {}, { [id]: 'all' })
  db.hyperliquidMail.enqueue(address, add, epoch + 41_000)
  db.hyperliquidMail.enqueue(address, fill('fresh-add', epoch + 41_000, 1, 'B', 1), epoch + 41_000)
  assert.equal(db.hyperliquidMail.status(['mailbox']).pending, 1)
  t.mock.timers.setTime(epoch + 50_000)
  db.monitorWatchlists.replace(undefined, [id], {}, { [id]: 'open-close' })
  assert.equal(db.hyperliquidMail.status(['mailbox']).pending, 0)
})

test('the workbench retains Hyperliquid retry details and sends fresh fills during retry backoff', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: epoch })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-hyperliquid-mail-'))
  const databaseFile = join(directory, 'orders.sqlite')
  const db = createLocalOrderDb(databaseFile)
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const address = '0x' + '1'.repeat(40)
  const unmonitored = '0x' + '2'.repeat(40)
  const portfolioId = 'hyperliquid:' + address
  db.monitorWatchlists.replace(undefined, [], {})
  db.monitorWatchlists.replace('account', [portfolioId], { [portfolioId]: '月91%巨鲸' }, { [portfolioId]: 'all' })
  db.hyperliquid.claim('collector', epoch, epoch + 900_000)
  const fill = (tid, time, overrides) => ({ tid, time, coin: 'PNUT', side: 'A', dir: 'Close Long',
    startPosition: '500226', sz: '813', px: '0.02455', closedPnl: '-1.1', ...overrides })
  const save = (wallet, at, fills) => db.hyperliquid.record('collector', wallet, {}, hyperliquidFills(fills, 0, at), at)
  const mailbox = createHash('sha256').update(JSON.stringify(env.MONITOR_EMAIL_TO)).digest('hex')
  const attempts = []
  t.mock.method(nodemailer, 'createTransport', () => ({ async sendMail(mail) {
    attempts.push(mail)
    if (attempts.length === 1) throw Object.assign(Error('try again'), { code: 'EENVELOPE', responseCode: 451 })
  } }))
  async function restartAt(at) {
    t.mock.timers.setTime(at)
    const api = createApiMiddleware({ databaseFile, env })
    try { await new Promise(resolve => setImmediate(resolve)) }
    finally { await api.close() }
  }

  save(address, epoch, [fill('1', epoch - 2000)])
  await restartAt(epoch)
  save(address, epoch + 100, [fill('5', epoch - 5000)])
  assert.equal(db.hyperliquidMail.status([mailbox]).pending, 0)

  const partial = fill('2', epoch + 1000)
  const nextPartial = fill('6', epoch + 2000, { startPosition: '499413', sz: '187', px: '0.02555', closedPnl: '0.1' })
  const flip = fill('3', epoch + 3000, { side: 'B', dir: 'Short > Long', startPosition: '-120' })
  save(address, epoch + 3000, [partial, flip, nextPartial, partial])
  save(unmonitored, epoch + 3000, [partial])
  await restartAt(epoch + 4000)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].subject, '[Hyperliquid] 月91%巨鲸 3 笔成交')
  assert.match(attempts[0].text, /2027-01-15 16:00:02　减多 PNUT（2 笔）\n成交数量　1,000 PNUT\n成交均价　0\.024737 USDC\n成交额　24\.737 USDC\n平仓盈亏　-1 USDC/)
  assert.equal(attempts[0].text.match(/减多 PNUT/g)?.length, 1)
  const [, closedShort, openedLong] = attempts[0].text.split('\n\n').slice(-3)
  assert.match(closedShort, /16:00:03　平空 PNUT\n成交数量　120 PNUT\n成交价　0\.02455 USDC\n成交额　2\.946 USDC\n平仓盈亏　-1\.1 USDC/)
  assert.match(openedLong, /16:00:03　开多 PNUT\n成交数量　693 PNUT\n成交价　0\.02455 USDC\n成交额　17\.01315 USDC$/)
  assert.doesNotMatch(attempts[0].text, /空转多|多转空/)
  assert.ok(attempts[0].text.includes('/explorer/address/' + address))
  assert.deepEqual(db.hyperliquidMail.status([mailbox]), { pending: 3, retrying: true, authFailed: false, lastAcceptedAt: null })

  save(address, epoch + 5000, [partial, fill('4', epoch + 5000, { side: 'B', dir: 'Open Long', startPosition: '0' })])
  await restartAt(epoch + 5000)
  assert.equal(attempts[1].subject, '[Hyperliquid] 月91%巨鲸 开多 PNUT')
  assert.deepEqual(db.hyperliquidMail.status([mailbox]), { pending: 3, retrying: true, authFailed: false, lastAcceptedAt: epoch + 5000 })
  await restartAt(epoch + 33_999)
  assert.equal(attempts.length, 2)
  await restartAt(epoch + 34_000)
  assert.deepEqual(attempts[2], attempts[0])
  assert.deepEqual(db.hyperliquidMail.status([mailbox]), { pending: 0, retrying: false, authFailed: false, lastAcceptedAt: epoch + 34_000 })
  save(address, epoch + 391_000, [flip])
  await restartAt(epoch + 450_000)
  assert.equal(attempts.length, 3)

  db.monitorWatchlists.replace('account', [portfolioId], { [portfolioId]: '月91%巨鲸' }, { [portfolioId]: 'open-close' })
  const reverse = fill('7', epoch + 451_000, { dir: 'Long > Short', startPosition: '1000', sz: '1000.0001', px: '2', closedPnl: '12' })
  save(address, epoch + 451_000, [reverse])
  await restartAt(epoch + 451_000)
  assert.equal(attempts.length, 4)
  assert.equal(attempts[3].subject, '[Hyperliquid] 月91%巨鲸 平多 / 开空 PNUT')
  const [closedLong, openedShort] = attempts[3].text.split('\n\n').slice(-2)
  assert.match(closedLong, /16:07:31　平多 PNUT\n成交数量　1,000 PNUT\n成交价　2 USDC\n成交额　2,000 USDC\n平仓盈亏　12 USDC/)
  assert.match(openedShort, /16:07:31　开空 PNUT\n成交数量　0\.0001 PNUT\n成交价　2 USDC\n成交额　0\.0002 USDC$/)
})

test('Hyperliquid retries expire by fill time across restarts and keep fresh entries in the same batch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-hyperliquid-expiry-'))
  const file = join(directory, 'orders.sqlite')
  const address = '0x' + '1'.repeat(40)
  const mailboxes = ['first', 'second']
  let db = createLocalOrderDb(file)
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
  const at = epoch + 300_000
  const enqueue = (id, time) => db.hyperliquidMail.enqueue(address, { id, time, start: 0, side: 'B', quantity: 1 }, at)
  db.hyperliquidMail.sync(mailboxes, [address], epoch - 1000)
  enqueue('backfill', epoch - 1)
  enqueue('boundary', epoch)
  enqueue('recent', at)
  const first = db.hyperliquidMail.claim('first', at)
  assert.deepEqual(first.fills.map(({ fill }) => fill.id), ['boundary', 'recent'])
  assert.equal(db.hyperliquidMail.retry(first, at, 'EMESSAGE 550'), true)
  assert.equal(db.hyperliquidMail.status(['first'], at).pending, 1)
  db.close()

  db = createLocalOrderDb(file)
  const retry = db.hyperliquidMail.claim('first', at + 30_000)
  assert.deepEqual(retry.fills.map(({ fill }) => fill.id), ['recent'])
  assert.equal(db.hyperliquidMail.status(mailboxes, at + 30_000).pending, 1)
  assert.equal(db.hyperliquidMail.retry(retry, at + 30_000, 'EPROTOCOL 550'), true)
  const tonight = at + 16 * 60 * 60_000
  assert.equal(db.hyperliquidMail.status(mailboxes, tonight).pending, 0)
  for (const mailbox of mailboxes) assert.equal(db.hyperliquidMail.claim(mailbox, tonight), undefined)
  assert.deepEqual(db.hyperliquidMail.status(mailboxes, tonight), {
    pending: 0, retrying: false, authFailed: false, lastAcceptedAt: null,
  })
  db.hyperliquidMail.enqueue(address, { id: 'late', time: tonight - 295_000, start: 0, side: 'B', quantity: 1 }, tonight)
  const late = db.hyperliquidMail.claim('first', tonight)
  assert.equal(db.hyperliquidMail.retry(late, tonight, 'EMESSAGE 550'), false)
  assert.equal(db.hyperliquidMail.status(['first'], tonight).pending, 0)
})

test('Hyperliquid skips expired short fills during aggregation and delayed USDC conversion', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const address = '0x' + '1'.repeat(40)
  const mail = db.hyperliquidMail
  mail.sync(['first'], [address], epoch - 1)
  const add = (id, time, symbol = 'BTC') => mail.enqueue(address, {
    id, time, symbol, orderId: '1', start: -1, side: 'A', quantity: 1, price: 6000, notional: 6000,
  }, time)
  add('old', epoch)
  add('dex1', epoch, 'dex:NVDA')
  add('dex2', epoch, 'dex:NVDA')
  const now = epoch + 300_001
  assert.deepEqual(mail.unvaluedSymbols(now), [])
  assert.equal(mail.valueShortOrders(new Map([['dex:NVDA', 1]]), now), false)
  add('new1', now)
  assert.equal(mail.claim('first', now), undefined)
  add('new2', now + 1000)
  const job = mail.claim('first', now + 1000)
  assert.deepEqual(job.fills.map(({ fill }) => fill.id), ['new1', 'new2'])
  mail.retry(job, now + 1000, 'EMESSAGE 550')
  assert.equal(mail.claim('first', now + 300_001), undefined)
})

test('a Hyperliquid SMTP auth failure pauses all recipients without dropping their fills', t => {
  const db = createLocalOrderDb(':memory:')
  t.after(() => db.close())
  const mailboxes = ['first', 'second']
  const address = '0x' + '1'.repeat(40)
  const queuedAt = epoch + 1000
  db.hyperliquidMail.sync(mailboxes, [address], epoch)
  db.hyperliquidMail.enqueue(address, { id: 'BTC:1:B', time: queuedAt, start: 0, side: 'B', quantity: 1 }, queuedAt)
  const at = queuedAt + 30_000
  const first = db.hyperliquidMail.claim('first', at)
  db.hyperliquidMail.retry(first, at, 'EAUTH 535')
  assert.equal(db.hyperliquidMail.claim('second', at + 30_000), undefined)
  assert.equal(db.hyperliquidMail.status(mailboxes, at + 30_000).authFailed, true)
  const resumedAt = at + 120_000
  const resumed = db.hyperliquidMail.claim('first', resumedAt)
  assert.equal(resumed.batchId, first.batchId)
  db.hyperliquidMail.sent(resumed, resumedAt)
  const second = db.hyperliquidMail.claim('second', resumedAt)
  assert.deepEqual(second.fills, first.fills)
  db.hyperliquidMail.sent(second, resumedAt)
  assert.deepEqual(db.hyperliquidMail.status(mailboxes, resumedAt), { pending: 0, retrying: false, authFailed: false, lastAcceptedAt: resumedAt })
})

test('Hyperliquid WebSocket fills wake SMTP and apply separate notional and P&L thresholds to short orders', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: epoch })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-hyperliquid-ws-mail-'))
  const databaseFile = join(directory, 'orders.sqlite')
  const address = '0x' + 'a'.repeat(40)
  const id = 'hyperliquid:' + address
  const db = createLocalOrderDb(databaseFile)
  db.monitorWatchlists.replace(undefined, [id], { [id]: 'WS 钱包' })
  db.close()
  const outbox = []
  t.mock.method(nodemailer, 'createTransport', () => ({ async sendMail(mail) { outbox.push(mail) } }))

  const socket = { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)) },
    close() { this.readyState = 3 } }
  const api = createApiMiddleware({ databaseFile, env, async openWebSocket(url) {
    assert.equal(url, 'wss://api.hyperliquid.xyz/ws')
    return socket
  } })
  t.after(async () => { await api.close(); await rm(directory, { recursive: true, force: true }) })
  const yieldToMail = () => new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(3000)
  await yieldToMail()
  assert.ok(socket.sent.some(message => message.subscription?.type === 'userFills'))

  const fill = (tid, offset, overrides) => ({ tid, time: epoch + offset, coin: 'BTC', px: '1000',
    side: 'A', startPosition: '-1', sz: '4', closedPnl: '0', ...overrides })
  async function receive(offset, fills, isSnapshot = false) {
    t.mock.timers.setTime(epoch + offset)
    socket.onmessage({ data: JSON.stringify({ channel: 'userFills', data: { user: address, isSnapshot, fills } }) })
    await yieldToMail()
  }

  const opening = fill('2', 3002, { startPosition: '0', sz: '1', px: '0.01' })
  await receive(3001, [fill('1', 0, { startPosition: '0' })], true)
  assert.equal(outbox.length, 0)
  await receive(3002, [opening])
  assert.equal(outbox[0].subject, '[Hyperliquid] WS 钱包 开空 BTC')
  assert.match(outbox[0].text, /成交额　0\.01 USDC/)

  const largeOrderId = JSON.rawJSON('9007199254740993')
  const first = fill('3', 3003, { oid: largeOrderId })
  const otherOrder = fill('4', 3004, { oid: JSON.rawJSON('9007199254740992'), sz: '6', startPosition: '-5' })
  await receive(3003, [first])
  await receive(3004, [first, otherOrder])
  assert.equal(outbox.length, 1)

  const crossing = fill('5', 3005, { oid: largeOrderId, sz: '6', startPosition: '-11' })
  await receive(3005, [crossing])
  assert.equal(outbox[1].subject, '[Hyperliquid] WS 钱包 加空 BTC · 2 笔')
  assert.match(outbox[1].text, /成交数量　10 BTC\n成交均价　1,000 USDC\n成交额　10,000 USDC/)

  await receive(3006, [fill('6', 3006, { oid: largeOrderId, sz: '30', startPosition: '-17' }),
    fill('7', 3006, { side: 'B', sz: '30', startPosition: '1' })])
  assert.equal(outbox.length, 2)
  await receive(3007, [fill('8', 3007, { oid: 41, side: 'B', startPosition: '-47', sz: '6', closedPnl: '160' })])
  assert.equal(outbox.length, 2)
  await receive(3008, [fill('9', 3008, { oid: 41, side: 'B', startPosition: '-41', closedPnl: '240' })])
  assert.equal(outbox.length, 2)
  await receive(3009, [fill('10', 3009, { oid: 41, side: 'B', startPosition: '-37', sz: '1', closedPnl: '9600' })])
  assert.equal(outbox.length, 2)
  const gain = fill('11', 3010, { oid: 41, side: 'B', startPosition: '-36', sz: '1', closedPnl: '200' })
  await receive(3010, [gain])
  assert.equal(outbox[2].subject, '[Hyperliquid] WS 钱包 减空 BTC · 4 笔')
  assert.match(outbox[2].text, /成交额　12,000 USDC\n平仓盈亏　10,200 USDC/)

  await receive(3011, [fill('12', 3011, { oid: 42, side: 'B', startPosition: '-35', px: '2500', sz: '6', closedPnl: '-10000' })])
  assert.equal(outbox.length, 3)
  const loss = fill('13', 3012, { oid: 42, side: 'B', startPosition: '-29', sz: '1', closedPnl: '-1' })
  await receive(3012, [loss])
  assert.equal(outbox[3].subject, '[Hyperliquid] WS 钱包 减空 BTC · 2 笔')
  assert.match(outbox[3].text, /平仓盈亏　-10,001 USDC/)

  const closing = fill('14', 3013, { side: 'B', px: '0.01', startPosition: '-28', sz: '28' })
  await receive(3013, [closing])
  assert.equal(outbox[4].subject, '[Hyperliquid] WS 钱包 平空 BTC')
  assert.match(outbox[4].text, /成交额　0\.28 USDC/)
  await receive(3014, [opening, first, crossing, gain, loss, closing], true)
  assert.equal(outbox.length, 5)
})

test('Hyperliquid short order totals survive SQLite restarts and use each recipient cutoff and USDC conversion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-hyperliquid-short-mail-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databaseFile = join(directory, 'orders.sqlite')
  const address = '0x' + 'b'.repeat(40)
  const legacy = new DatabaseSync(databaseFile)
  legacy.exec(`CREATE TABLE hyperliquid_mail_sources (mailbox TEXT, address TEXT, since INTEGER,
    PRIMARY KEY (mailbox,address))`)
  legacy.prepare('INSERT INTO hyperliquid_mail_sources VALUES (?,?,?)').run('first', address, epoch - 10_000)
  legacy.close()

  const fill = (tid, time, px, oid = '1') => ({ tid, oid, time, coin: 'dex:NVDA', px, side: 'A',
    startPosition: '-2', sz: '1' })
  const first = fill('1', epoch + 1000, '7500')
  const second = fill('2', epoch + 45_000, '5000')
  const save = (db, at, fills) => {
    db.hyperliquid.claim('collector', at, at + 3000)
    db.hyperliquid.record('collector', address, {}, hyperliquidFills(fills, 0, at), at)
  }
  const rates = new Map([['dex:NVDA', 0.8]])
  let db = createLocalOrderDb(databaseFile)
  try {
    save(db, epoch + 1000, [fill('3', epoch - 1000, '25000', '2'), first])
    assert.equal(db.hyperliquidMail.valueShortOrders(rates, epoch + 1000), false)
    assert.equal(db.hyperliquidMail.status(['first']).pending, 0)
    db.hyperliquidMail.sync(['first', 'second'], [address], epoch + 1500)
  } finally { db.close() }

  db = createLocalOrderDb(databaseFile)
  try {
    save(db, epoch + 45_000, [first, second])
    assert.deepEqual(db.hyperliquidMail.unvaluedSymbols(), ['dex:NVDA'])
    assert.equal(db.hyperliquidMail.claim('first', epoch + 45_000), undefined)
    assert.equal(db.hyperliquidMail.valueShortOrders(rates, epoch + 45_000), true)
    const job = db.hyperliquidMail.claim('first', epoch + 45_000)
    assert.deepEqual(job.fills.map(({ fill }) => fill.tradeId), ['1', '2'])
    assert.equal(db.hyperliquidMail.claim('second', epoch + 45_000), undefined)
    db.hyperliquidMail.sent(job, epoch + 45_000)
    save(db, epoch + 46_000, [first, second])
    assert.deepEqual(db.hyperliquidMail.unvaluedSymbols(), [])
    assert.equal(db.hyperliquidMail.status(['first', 'second']).pending, 0)

    const exact = { ...fill('4', epoch + 47_000, '20000', '3'), side: 'B', closedPnl: '-12500' }
    save(db, exact.time, [exact])
    assert.equal(db.hyperliquidMail.valueShortOrders(rates, exact.time), false)
    const crossing = { ...exact, tid: '5', time: epoch + 48_000, startPosition: '-1.5', sz: '0.5', closedPnl: '-1' }
    save(db, crossing.time, [crossing])
    assert.equal(db.hyperliquidMail.valueShortOrders(rates, crossing.time), true)
    const reduction = db.hyperliquidMail.claim('first', crossing.time)
    assert.deepEqual(reduction.fills.map(({ fill }) => fill.pnl), [-12_500, -1])
  } finally { db.close() }
})

test('pending short reduction emails are checked again using realized P&L after upgrade', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = await mkdtemp(join(tmpdir(), 'bn-trade-hyperliquid-reduction-mail-'))
  let db
  t.after(async () => { db?.close(); await rm(directory, { recursive: true, force: true }) })
  const databaseFile = join(directory, 'orders.sqlite')
  const address = '0x' + 'd'.repeat(40)
  const mailbox = 'mailbox'
  createLocalOrderDb(databaseFile).close()
  const legacy = new DatabaseSync(databaseFile)
  legacy.exec('ALTER TABLE hyperliquid_mail_sources DROP COLUMN reduction_since')
  legacy.prepare('INSERT INTO hyperliquid_mail_sources VALUES (?,?,?,?)').run(mailbox, address, epoch - 10_000, epoch - 10_000)

  const oldFill = (id, side, pnl) => ({ id: 'BTC:' + id + ':' + side, orderId: id, symbol: 'BTC', side,
    time: epoch - 1000, start: -5, price: 2500, quantity: 4, notional: 10_000, pnl })
  const small = oldFill('1', 'B', 400)
  const large = oldFill('2', 'B', 12_000)
  const addition = oldFill('3', 'A', 0)
  const insert = legacy.prepare(`INSERT INTO hyperliquid_mail_events
    (mailbox,address,fill_id,time,queued_at,payload) VALUES (?,?,?,?,?,?)`)
  for (const fill of [small, large, addition]) {
    const key = 'short:' + JSON.stringify([fill.symbol, fill.side, fill.orderId, null])
    insert.run(mailbox, address, key, fill.time, fill.time, JSON.stringify({ fills: [fill] }))
  }
  legacy.close()

  db = createLocalOrderDb(databaseFile)
  const claim = (at = epoch) => db.hyperliquidMail.claim(mailbox, at)
  const addJob = claim()
  assert.deepEqual(addJob.fills.map(({ fill }) => fill.id), [addition.id])
  db.hyperliquidMail.sent(addJob, epoch)
  assert.equal(claim(), undefined)

  assert.equal(db.hyperliquidMail.valueShortOrders(new Map([['BTC', 1]]), epoch), true)
  const existing = claim()
  assert.deepEqual(existing.fills.map(({ fill }) => fill.id), [large.id])
  db.hyperliquidMail.sent(existing, epoch)

  const later = { ...small, id: 'BTC:4:B', start: -1, quantity: 0.5, notional: 1250, pnl: 9700, time: epoch + 1000 }
  const history = { ...large, id: 'BTC:5:B', orderId: '5', pnl: 20_000, time: epoch - 500 }
  db.hyperliquid.claim('collector', epoch, epoch + 10_000)
  db.hyperliquid.record('collector', address, {}, [history, small, later], later.time)
  const crossed = claim(later.time)
  assert.deepEqual(crossed.fills.map(({ fill }) => fill.id), [small.id, later.id])
  db.hyperliquidMail.sent(crossed, later.time)
  assert.equal(claim(later.time), undefined)
})

test('the local test button uses the QQ preset and configured recipient without requiring trades', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: epoch })
  const outbox = []
  const createTransport = t.mock.method(nodemailer, 'createTransport', options => {
    assert.equal(options.host, 'smtp.qq.com')
    assert.equal(options.port, 465)
    assert.equal(options.secure, true)
    assert.deepEqual(options.auth, { user: 'sender@qq.com', pass: 'fixture authorization code' })
    return { async sendMail(mail) { outbox.push(mail) } }
  })
  const api = createApiMiddleware({ databaseFile: ':memory:', env: {
    MONITOR_EMAIL_TO: 'recipient@qq.com',
    MONITOR_EMAIL_SMTP_USER: 'sender@qq.com',
    MONITOR_EMAIL_SMTP_PASSWORD: 'fixture authorization code',
  } })
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await api.close()
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const endpoint = origin + '/api/monitor/test-mail'
  assert.equal((await fetch(endpoint)).status, 405)
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 403)
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://untrusted.example' } })).status, 403)
  const local = { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } }
  assert.equal((await fetch(endpoint, { ...local, body: '{"to":"other@example.test"}' })).status, 400)
  assert.equal(outbox.length, 0)
  const result = await fetch(endpoint, local)
  assert.equal(result.status, 200)
  assert.match((await result.json()).message, /已接受/)
  assert.equal(createTransport.mock.callCount(), 1)
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].from, 'sender@qq.com')
  assert.equal(outbox[0].to, 'recipient@qq.com')
  assert.equal(outbox[0].subject, '[测试] 熬鹰 开多 BTCUSDT')
  const [testLabel, opening, closing] = outbox[0].text.split('\n\n')
  assert.match(testLabel, /^【测试】/)
  assert.match(opening, /^熬鹰 开多 BTCUSDT\n[\s\S]*成交数量　0.01 BTC[\s\S]*成交额　700 USDT/)
  assert.doesNotMatch(opening, /披露盈亏/)
  assert.match(closing, /^熬鹰 平多 BTCUSDT\n[\s\S]*成交额　701 USDT[\s\S]*披露盈亏　1 USDT/)
  for (const example of [opening, closing]) assert.match(example, /成交时间　.+（北京时间）\n组合链接　https:\/\/www.binance.com\//)
  const limited = await fetch(endpoint, local)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('Retry-After'), '30')
  assert.equal(outbox.length, 1)
})
