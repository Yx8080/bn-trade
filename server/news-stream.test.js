import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBinanceTransport } from './binance-transport.js'
import { announcementTopic, createInstrumentTracker, parseAnnouncement, parseContract } from './news-events.js'
import { subscribeNews } from './news-subscriptions.js'
import { createNewsStream, newsAlertsPath, newsStreamPath } from './news-stream.js'

const now = 1_800_000_000_000
const env = { BINANCE_API_KEY: 'fixture-key', BINANCE_API_SECRET: 'fixture-secret' }
const flush = () => new Promise(resolve => setImmediate(resolve))
const article = (title, at = now - 50) => ({ type: 'DATA', topic: announcementTopic,
  data: JSON.stringify({ catalogId: 161, title, publishDate: at, body: 'Terms\nFull announcement text.' }) })
function sockets() {
  const opened = []
  function openSocket(url, key) {
    const ws = { url: new URL(url), key, readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)) },
      receive(data) { this.onmessage({ data: JSON.stringify(data) }) }, close() { this.readyState = 3 } }
    opened.push(ws)
    return ws
  }
  return { opened, openSocket }
}
const ack = subType => ({ type: 'COMMAND', subType, code: '00000000', data: 'SUCCESS' })
const subscribeRequest = () => new Request('http://localhost' + newsStreamPath)
const alertRequest = enabled => new Request('http://localhost' + newsAlertsPath, { method: 'PUT',
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) })
async function frame(reader) {
  const { value } = await reader.read()
  return JSON.parse(new TextDecoder().decode(value).replace(/^retry: \d+\n/, '').replace(/^data: /, ''))
}

test('公告签名仅交给官方公告连接，等待确认后上线，私钥不出服务端', async t => {
  const { opened, openSocket } = sockets()
  const states = {}
  const events = []
  const stop = subscribeNews({ env, openSocket, now: () => now, status: (name, state) => { states[name] = state },
    publish: batch => events.push(...batch) })
  t.after(stop)
  await flush()
  const [cms, futures, okx] = opened
  assert.equal(cms.url.origin + cms.url.pathname, 'wss://api.binance.com/sapi/wss')
  assert.equal(cms.key, env.BINANCE_API_KEY)
  const params = cms.url.searchParams
  assert.equal(params.get('topic'), announcementTopic)
  assert.equal(+params.get('timestamp'), now)
  const signature = params.get('signature')
  params.delete('signature')
  params.sort()
  assert.equal(signature, createHmac('sha256', env.BINANCE_API_SECRET).update(params.toString()).digest('hex'))
  assert.ok(!cms.url.href.includes('fixture-'))
  for (const ws of [futures, okx]) assert.equal(ws.key, undefined)
  assert.deepEqual(futures.sent[0].params, ['!contractInfo'])
  assert.deepEqual(okx.sent[0].args.map(arg => arg.instType), ['SPOT', 'SWAP'])
  cms.receive(ack('REGISTER'))
  assert.deepEqual(cms.sent, [{ command: 'SUBSCRIBE', value: announcementTopic }])
  assert.equal(states.announcements, undefined)
  cms.receive(ack('SUBSCRIBE'))
  futures.receive({ id: 1, result: null })
  okx.receive({ event: 'subscribe', arg: okx.sent[0].args[0] })
  assert.equal(states.instruments, undefined)
  okx.receive({ event: 'subscribe', arg: okx.sent[0].args[1] })
  assert.deepEqual(states, { announcements: 'live', contracts: 'live', instruments: 'live' })
  cms.receive(article('Binance Will Delist ABC'))
  futures.receive({ stream: '!contractInfo', data: { e: 'contractInfo', s: 'ABCUSDT', E: now, cs: 'TRADING' } })
  okx.receive({ arg: okx.sent[0].args[1], data: [{ instId: 'ABC-USDT-SWAP', expTime: String(now + 60_000) }] })
  assert.deepEqual(events.map(event => event.category), ['下架', '合约状态更新', '下架'])
  assert.doesNotMatch(JSON.stringify(events), /signature|fixture-/)
  const transport = createBinanceTransport({ NO_PROXY: '*' })
  await assert.rejects(transport.websocket('wss://example.invalid/sapi/wss', cms.key), /公告密钥/)
  await assert.rejects(transport.websocket('wss://api.binance.com/ws', cms.key), /公告密钥/)
  await transport.close()
})

test('行情推送与公告正文直接解析，不用交割或上线时间推断公告发布时间', () => {
  const message = article('Binance Will List ABC (ABC) on Spot')
  const news = parseAnnouncement(message, now)
  assert.equal(news.category, '上架')
  assert.equal(news.receivedAt - news.publishedAt, 50)
  assert.equal(news.body, 'Terms\nFull announcement text.')
  assert.equal(parseAnnouncement({ ...message, topic: 'other' }, now), undefined)
  assert.equal(parseAnnouncement({ ...message, data: '{' }, now), undefined)
  assert.equal(parseAnnouncement(article('Future', now + 100_000), now), undefined)
  const contract = parseContract({ e: 'contractInfo', E: now, s: 'BTCUSDT', dt: 4133404800000, cs: 'TRADING',
    bks: [{ bs: 1, bnf: 0, bnc: 5000, mmr: 0.01, mi: 21, ma: 50 }] }, now)
  assert.equal(contract.category, '风险档位调整')
  assert.match(contract.title, /风险档位调整/)
  assert.match(contract.body, /21–50/)
  assert.match(contract.body, /维持保证金率 1%/)
  assert.doesNotMatch(contract.body, /交割/)
  const tracker = createInstrumentTracker()
  const base = { instId: 'BTC-USDT', state: 'live', listTime: String(now - 86400_000), tickSz: '0.1', expTime: '' }
  tracker.seed('SPOT', [base])
  assert.deepEqual(tracker.update('SPOT', [base], now), [])
  const change = { ...base, tickSz: '0.01', upcChg: [{ param: 'minSz', newValue: '10', effTime: String(now + 5000) }] }
  const [event] = tracker.update('SPOT', [change], now)
  assert.match(event.title, /最小下单量 将调整为 10/)
  assert.match(event.body, /0\.1 → 0\.01/)
  assert.equal(event.publishedAt, null)
  tracker.seed('SPOT', [base])
  assert.deepEqual(tracker.update('SPOT', [change], now), [])
  const listing = { instId: 'NEW-USDT-SWAP', listTime: String(now + 10000), state: 'preopen' }
  assert.equal(tracker.update('SWAP', [listing], now)[0].category, '上架')
  assert.deepEqual(tracker.update('SWAP', [listing], now), [])
  assert.equal(tracker.update('SPOT', [{ ...base, expTime: String(now + 60_000) }], now)[0].category, '下架')
})

test('无公告密钥仍订阅公共频道，断线重连、心跳超时和关闭均清理旧连接', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now })
  const { openSocket, opened } = sockets()
  const states = {}
  const pings = []
  const stop = subscribeNews({ env: {}, openSocket, sendPing: ws => pings.push(ws),
    status: (name, state) => { states[name] = state }, publish: () => assert.fail() })
  t.after(stop)
  await flush()
  assert.equal(states.announcements, 'missing')
  assert.equal(opened.length, 2)
  const [first, okx] = opened
  first.onclose()
  assert.equal(states.contracts, 'reconnecting')
  t.mock.timers.tick(1000)
  await flush()
  const second = opened[2]
  assert.notEqual(first, second)
  second.receive({ id: 1, result: null })
  okx.receive({ event: 'error', code: '60012' })
  assert.equal(states.instruments, 'rejected')
  t.mock.timers.tick(20_000)
  assert.deepEqual(pings, [second])
  t.mock.timers.tick(20_000)
  assert.equal(states.contracts, 'reconnecting')
  stop()
  t.mock.timers.tick(120_000)
  await flush()
  assert.equal(opened.length, 3)
  assert.ok(opened.every(ws => ws.readyState === 3))
})

test('后台先订阅，打开工作台同步历史，不重复提醒，邮件仅在用户开启后发出', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bn-news-'))
  const outbox = []
  const { openSocket, opened } = sockets()
  const configure = () => createNewsStream({ env, openSocket, now: () => now, databaseFile: join(dir, 'orders.sqlite'),
    sendMail: mail => outbox.push(mail) })
  let service = configure()
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }) })
  service.start()
  await flush()
  const cms = opened[0]
  cms.receive(ack('SUBSCRIBE'))
  const first = article('Binance Will List ABC')
  cms.receive(first)
  const reader = service.stream(subscribeRequest()).body.getReader()
  const initial = await frame(reader)
  assert.equal(initial.items.length, 1)
  assert.equal(initial.mail, false)
  assert.equal(initial.persistent, true)
  assert.equal((await service.alerts(alertRequest('true'))).status, 400)
  assert.ok((await service.alerts(alertRequest(true))).ok)
  assert.equal((await frame(reader)).mail, true)
  cms.receive(first)
  const second = article('Binance Will Delist DEF')
  cms.receive(second)
  cms.receive(second)
  assert.equal((await frame(reader)).events[0].title, 'Binance Will Delist DEF')
  assert.equal(outbox.length, 1)
  assert.match(outbox[0].text, /Full announcement text/)
  await reader.cancel()
  cms.receive(article('Older announcement', now - 600_000))
  assert.equal(outbox.length, 1)
  service.close()
  service = configure()
  const next = service.stream(subscribeRequest()).body.getReader()
  await flush()
  assert.equal((await frame(next)).items.length, 3)
  opened[3].receive(second)
  assert.equal(outbox.length, 1)
  await next.cancel()
  opened[3].receive(article('New event with no browser open'))
  assert.equal(outbox.length, 2)
})
