import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { jsonResponse } from '../worker/trading.js'
import { subscribeNews } from './news-subscriptions.js'

export const newsStreamPath = '/api/monitor/market-news/stream'
export const newsAlertsPath = '/api/monitor/market-news/alerts'
const encoder = new TextEncoder()
const encode = (value, prefix = '') => encoder.encode(prefix + 'data: ' + JSON.stringify(value) + '\n\n')
const limit = 100
const retention = 14 * 86400_000

function openHistory(databaseFile) {
  if (databaseFile !== ':memory:') mkdirSync(dirname(databaseFile), { recursive: true })
  const db = new DatabaseSync(databaseFile === ':memory:' ? databaseFile : join(dirname(databaseFile), 'market-news.sqlite'))
  try {
    // This is a bounded public-news cache. Keep its writes off the orders database
    // and avoid a synchronous disk flush on every message in the trading process.
    db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS news (id TEXT PRIMARY KEY, received INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL)`)
    const insert = db.prepare('INSERT OR IGNORE INTO news VALUES (?, ?, ?)')
    const prune = db.prepare('DELETE FROM news WHERE received < ? OR rowid IN (SELECT rowid FROM news ORDER BY rowid DESC LIMIT -1 OFFSET ?)')
    return {
      recent: since => db.prepare('SELECT payload FROM news WHERE received >= ? ORDER BY rowid DESC LIMIT ?')
        .all(since, limit).map(row => JSON.parse(row.payload)),
      subscribed: () => !!db.prepare("SELECT enabled FROM preferences WHERE name='mail'").get()?.enabled,
      saveMail: enabled => db.prepare("INSERT OR REPLACE INTO preferences VALUES ('mail', ?)").run(Number(enabled)),
      record(items, since) {
        db.exec('BEGIN')
        try {
          for (const item of items) insert.run(item.id, item.receivedAt, JSON.stringify(item))
          prune.run(since, limit)
          db.exec('COMMIT')
        } catch (error) { db.exec('ROLLBACK'); throw error }
      },
      close: () => db.close(),
    }
  } catch (error) { db.close(); throw error }
}

function newsEmail(items) {
  const [first] = items
  const source = first.source === 'binance' ? '币安' : '欧易'
  const more = items.length > 1 ? ' 等 ' + items.length + ' 条' : ''
  const subject = ('[' + source + ' · ' + first.category + '] ' + first.title + more).replace(/[\r\n]/g, ' ')
  const text = items.map(row => [row.title, row.body, '收到时间（北京）' +
    new Date(row.receivedAt + 8 * 3600_000).toISOString().slice(0, 23).replace('T', ' ')].join('\n')).join('\n\n')
  return { subject, text }
}

export function createNewsStream({ databaseFile = ':memory:', sendMail, now = Date.now, ...options }) {
  const clients = new Set()
  const channels = { announcements: 'connecting', contracts: 'connecting', instruments: 'connecting' }
  let items = []
  let history, stop, timer
  let enabled = false, mailFailed = false, closed = false
  const status = () => ({ channels, persistent: !!history, mail: sendMail ? enabled : null, mailFailed })
  function broadcast(message) {
    if (!clients.size) return
    const bytes = encode(message)
    for (const client of clients) {
      // Bound a stalled tab's queue. EventSource reconnects with a fresh snapshot.
      if (client.desiredSize <= -16) { client.close(); clients.delete(client) }
      else client.enqueue(bytes)
    }
  }
  function setChannel(name, state) {
    if (channels[name] === state) return
    channels[name] = state
    broadcast(status())
  }
  function storageFailure() {
    history?.close()
    history = undefined
    console.warn('快讯存储不可用，本次运行仅保留内存记录。')
    broadcast(status())
  }
  async function notify(fresh) {
    let failed = false
    try { await sendMail(newsEmail(fresh)) } catch { failed = true }
    if (!closed && enabled && failed !== mailFailed) {
      mailFailed = failed
      broadcast(status())
    }
  }
  function publish(batch) {
    if (closed) return
    const at = now()
    const ids = new Set(items.map(item => item.id))
    const fresh = []
    for (const item of batch) {
      if (ids.has(item.id) || (item.publishedAt && at - item.publishedAt > retention)) continue
      ids.add(item.id)
      fresh.push(item)
    }
    if (!fresh.length) return
    items = [...fresh.slice().reverse(), ...items].slice(0, limit)
    // Fan out first. No translation, archive lookup or SMTP round-trip before delivery.
    broadcast({ events: fresh.slice(-limit).reverse() })
    try { history?.record(fresh, at - retention) } catch { storageFailure() }
    if (enabled && sendMail) {
      const current = fresh.filter(item => at - (item.publishedAt ?? item.receivedAt) < 300_000)
      if (current.length) void notify(current)
    }
  }
  function start() {
    if (stop || closed) return
    try {
      history = openHistory(databaseFile)
      items = history.recent(now() - retention)
      enabled = !!sendMail && history.subscribed()
    } catch { storageFailure() }
    stop = subscribeNews({ ...options, now, status: setChannel, publish })
    timer = setInterval(() => broadcast(status()), 15_000)
    timer.unref()
  }
  function stream(request) {
    if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405)
    if (closed) return jsonResponse({ message: '快讯订阅已关闭。' }, 503)
    start()
    let client
    const body = new ReadableStream({
      start(controller) {
        client = controller
        clients.add(client)
        controller.enqueue(encode({ ...status(), items: items.filter(row => now() - row.receivedAt < retention) }, 'retry: 1000\n'))
      },
      cancel() { clients.delete(client) },
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' } })
  }
  async function alerts(request) {
    if (request.method !== 'PUT') return jsonResponse({ message: '请求方法无效。' }, 405)
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return jsonResponse({ message: '请使用 JSON。' }, 415)
    const input = await request.json().catch(() => null)
    if (typeof input?.enabled !== 'boolean') return jsonResponse({ message: '快讯邮件设置无效。' }, 400)
    if (!sendMail || closed) return jsonResponse({ message: '快讯邮件不可用。' }, 503)
    start()
    if (history) {
      try { history.saveMail(input.enabled) } catch { storageFailure() }
    }
    if (!history && input.enabled) return jsonResponse({ message: '暂时无法保存邮件设置。' }, 503)
    enabled = input.enabled
    mailFailed = false
    broadcast(status())
    return jsonResponse({ enabled })
  }
  function close() {
    if (closed) return
    closed = true
    clearInterval(timer)
    stop?.()
    for (const client of clients) client.close()
    clients.clear()
    history?.close()
  }
  return { start, stream, alerts, close }
}
