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
    '公开交易员 开多 BTCUSDT', '公开交易员 开空 BTCUSDT', '公开交易员 平多 BTCUSDT', '公开交易员 平空 BTCUSDT'])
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
