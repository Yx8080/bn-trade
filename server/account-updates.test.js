import assert from 'node:assert/strict'
import test from 'node:test'
import { createAccountUpdates } from './account-updates.js'

const url = 'http://localhost/api/futures/account/stream'
const owner = id => ({ id, name: id, token: id + '-token', apiKey: id + '-key', apiSecret: id + '-secret' })
const request = token => new Request(url, { headers: { Authorization: 'Bearer ' + token } })
const next = async reader => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))

test('background listeners get only funding timing captured at callback entry and shut down with the service', async t => {
  const at = 1_800_000_000_180
  t.mock.timers.enable({ apis: ['Date'], now: at })
  const socket = { readyState: 1, close() { this.readyState = 3 } }
  const service = createAccountUpdates({ openMarkStream: () => socket }, {
    request: () => ({ listenKey: 'fixture' }),
  })
  t.after(() => service.close())
  const observations = []
  const stop = service.subscribe(owner('alpha'), (status, timing) => {
    if (status.update) observations.push(timing)
  })
  await new Promise(resolve => setImmediate(resolve))
  const event = JSON.stringify({ e: 'ACCOUNT_UPDATE', E: at - 100, T: at - 130,
    a: { m: 'FUNDING_FEE', S: 'BTCUSDT', B: [{ a: 'USDT', wb: '123.45' }], P: [{ s: 'BTCUSDT', pa: '5' }] } })
  socket.onmessage({ get data() { t.mock.timers.tick(5); return event } })
  assert.deepEqual(observations, [{ symbol: 'BTCUSDT', transactionAt: at - 130, eventAt: at - 100, receivedAt: at }])
  service.close()
  assert.equal(socket.readyState, 3)
  stop()
})

test('private account events reach only the signed account and both tabs share its user stream', { timeout: 3000 }, async t => {
  const a = owner('alpha'), b = owner('beta')
  const sockets = new Map()
  const controls = []
  const service = createAccountUpdates({
    BINANCE_FUTURES_USERS: JSON.stringify([a, b]),
    fetchBinance() { throw new Error('unexpected listen key REST fallback') },
    openMarkStream(address) {
      const socket = {
        readyState: 1,
        emit(body) { this.onmessage?.({ data: JSON.stringify(body) }) },
        close() { this.readyState = 3 },
      }
      sockets.set(address, socket)
      return socket
    },
  }, { request(method, params) {
    controls.push({ method, params })
    return Promise.resolve({ listenKey: 'fixture-' + params.apiKey })
  } })
  t.after(() => service.close())
  assert.equal((await service.handle(new Request(url))).status, 401)
  const [first, second, other] = await Promise.all([a, a, b].map(user => service.handle(request(user.token))))
  const [readerA, sameAccount, readerB] = [first, second, other].map(response => {
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    return response.body.getReader()
  })
  for (const reader of [readerA, sameAccount, readerB]) {
    assert.deepEqual(await next(reader), { state: 'connecting' })
    assert.deepEqual(await next(reader), { state: 'live' })
  }
  assert.deepEqual(controls.map(c => c.method), ['userDataStream.start', 'userDataStream.start'])
  const socketA = sockets.get('wss://fstream.binance.com/private/ws/fixture-alpha-key')
  const socketB = sockets.get('wss://fstream.binance.com/private/ws/fixture-beta-key')
  const time = Date.now()
  const common = { E: time, T: time }
  socketA.emit({ ...common, e: 'ACCOUNT_UPDATE', a: { m: 'FUNDING_FEE', B: [{ a: 'USDT', bc: '15.20' }] } })
  socketB.emit({ ...common, e: 'ORDER_TRADE_UPDATE', o: { s: 'BTCUSDT', rp: '2.0' } })
  assert.deepEqual(await next(readerA), { state: 'live', update: 'funding' })
  assert.deepEqual(await next(sameAccount), { state: 'live', update: 'funding' })
  assert.deepEqual(await next(readerB), { state: 'live', update: 'account' })

  await readerA.cancel()
  assert.equal(socketA.readyState, 1)
  socketA.emit({ e: 'listenKeyExpired' })
  assert.deepEqual(await next(sameAccount), { state: 'reconnecting' })
  await sameAccount.cancel()
  assert.equal(socketA.readyState, 3)
  assert.equal(socketB.readyState, 1)
  service.close()
  assert.equal((await readerB.read()).done, true)
  assert.equal(socketB.readyState, 3)
})
