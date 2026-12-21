import { createHash } from 'node:crypto'

export const announcementTopic = 'com_announcement_en'
export const instrumentTypes = ['SPOT', 'SWAP']
const epoch = value => (typeof value === 'number' || typeof value === 'string') &&
  Number.isSafeInteger(+value) && +value > 0 && +value < 8.63e15 ? +value : null
const beijing = at => new Date(at + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ') + ' 北京时间'
const clean = (text, limit) => typeof text === 'string' ? text.trim().slice(0, limit) : ''
const symbolPattern = /^[\p{L}0-9_.-]{2,72}$/u
const categories = { 48: '上架与交易对', 49: '币安动态', 51: 'API 更新', 157: '维护更新', 161: '下架与调整' }

function item(channel, category, title, body, publishedAt, receivedAt) {
  const source = channel === 'instruments' ? 'okx' : 'binance'
  const id = createHash('sha256').update(JSON.stringify([channel, publishedAt ?? receivedAt, title,
    channel === 'announcements' ? null : body])).digest('hex').slice(0, 32)
  return { id, channel, source, category, title, body, publishedAt, receivedAt }
}

function announcementCategory(title, catalogId) {
  if (/\b(delist(?:s|ing)?|remov(?:e|al) .*trading pairs)\b/i.test(title)) return '下架'
  if (/\b(will list|will launch .*perpetual|new (?:spot )?trading pairs)\b/i.test(title)) return '上架'
  if (/\b(?:leverage|margin tiers?|funding rate|tick size|contract specifications?)\b/i.test(title)) return '交易调整'
  return (typeof catalogId === 'number' || typeof catalogId === 'string') && Object.hasOwn(categories, catalogId)
    ? categories[catalogId] : '币安公告'
}

export function parseAnnouncement(message, at) {
  if (message?.type !== 'DATA' || message.topic !== announcementTopic) return
  let data = message.data
  if (typeof data === 'string') {
    try { data = JSON.parse(data) } catch { return }
  }
  const title = clean(data?.title, 600).replace(/\s+/g, ' ')
  const published = epoch(data?.publishDate)
  if (!title || !published || published > at + 60_000) return
  // The signed stream supplies the body directly, without an article URL.
  const body = clean(data.body, 64_000).replace(/\r\n?/g, '\n')
  return item('announcements', announcementCategory(title, data.catalogId), title, body, published, at)
}

const contractStates = {
  PENDING_TRADING: '待上线', PRE_TRADING: '待上线', TRADING: '交易中', PRE_DELIVERING: '待交割',
  DELIVERING: '交割中', DELIVERED: '已交割', PRE_SETTLE: '待结算', SETTLING: '结算中', CLOSE: '已关闭',
}

export function parseContract(frame, at) {
  const data = frame?.data ?? frame
  if (data?.e !== 'contractInfo' || !symbolPattern.test(clean(data.s, 80))) return
  const published = epoch(data.E)
  if (!published || published > at + 60_000) return
  const state = clean(data.cs, 40)
  const brackets = Array.isArray(data.bks) ? data.bks.filter(row => row &&
    [row.bs, row.bnf, row.bnc, row.mi, row.ma, row.mmr].every(Number.isFinite)).slice(0, 100) : []
  const listing = epoch(data.ot)
  const delivery = epoch(data.dt)
  const upcoming = listing && listing >= published - 60_000
  // Binance uses a far-future delivery date on perpetuals without a settlement date.
  const settling = delivery && delivery < at + 366 * 86400_000 && delivery > at - 86400_000
  const event = brackets.length ? '风险档位调整' : upcoming ? '上线时间更新'
    : settling ? '交割时间更新' : '合约状态更新'
  const details = []
  if (upcoming) details.push('上线时间 ' + beijing(listing))
  if (settling) details.push('交割时间 ' + beijing(delivery))
  for (const row of brackets) {
    const ratio = Number((row.mmr * 100).toFixed(8)) + '%'
    details.push(`第 ${row.bs} 档 · 名义价值 ${row.bnf}–${row.bnc} · 杠杆 ${row.mi}–${row.ma} 倍 · 维持保证金率 ${ratio}`)
  }
  if (state) details.push('合约状态 ' + (Object.hasOwn(contractStates, state) ? contractStates[state] : state))
  if (!details.length) return
  const headline = brackets.length ? brackets.length + ' 个风险档位调整' : details.shift()
  return item('contracts', event, data.s + ' · ' + headline, details.join('\n'), published, at)
}

const params = { tickSz: '最小价格变动', lotSz: '下单步长', minSz: '最小下单量', maxMktSz: '市价单上限', lever: '最大杠杆' }
const states = { preopen: '待上线', live: '交易中', suspend: '暂停交易', post_only: '仅限挂单', settling: '结算中' }
const label = key => params[key] ?? key

// Instruments updates can be partial or an entire market. Seed silently, then compare
// only changing trading rules. A late HTTP seed must never replace a newer WS row.
export function createInstrumentTracker() {
  const previous = new Map()
  function apply(type, row, at, seed, bulk) {
    if (!instrumentTypes.includes(type) || (row?.instType && row.instType !== type)
      || !symbolPattern.test(clean(row?.instId, 80))) return
    const key = type + ':' + row.instId
    const old = previous.get(key)
    if (old && seed) return
    const next = { ...old }
    for (const name of ['state', 'listTime', 'expTime', 'contTdSwTime', ...Object.keys(params)]) {
      if (typeof row[name] === 'string' && (row[name] || name === 'expTime')) next[name] = row[name].slice(0, 64)
    }
    if (Array.isArray(row.upcChg)) {
      next.planned = row.upcChg.flatMap(change => {
        const time = epoch(change?.effTime)
        if (!time || typeof change.param !== 'string' || !Object.hasOwn(params, change.param) || !clean(change.newValue, 64)) return []
        return [label(change.param) + ' 将调整为 ' + clean(change.newValue, 64) + ' · ' + beijing(time)]
      }).sort().join('\n')
    }
    previous.set(key, next)
    if (seed || (!old && bulk)) return
    const changes = []
    const delist = epoch(next.expTime)
    const list = epoch(next.listTime)
    const opens = epoch(next.contTdSwTime)
    if (delist && next.expTime !== old?.expTime) changes.push('下线时间 ' + beijing(delist))
    if (old?.expTime && !next.expTime) changes.push('已清除原下线时间')
    if (list && next.listTime !== old?.listTime && (old?.listTime || list >= at - 60_000 || next.state === 'preopen')) {
      changes.push('上线时间 ' + beijing(list))
    }
    if (opens && next.contTdSwTime !== old?.contTdSwTime && opens > at) changes.push('连续交易 ' + beijing(opens))
    if (next.state && next.state !== old?.state && (old?.state || next.state !== 'live')) {
      changes.push('状态 ' + (Object.hasOwn(states, next.state) ? states[next.state] : next.state))
    }
    if (next.planned && next.planned !== old?.planned) changes.push(next.planned)
    for (const name of Object.keys(params)) {
      if (old?.[name] && next[name] !== old[name]) changes.push(label(name) + ' ' + old[name] + ' → ' + next[name])
    }
    if (!changes.length && !old) {
      // If the initial reference request failed, still expose the first incremental change.
      for (const name of Object.keys(params)) if (next[name]) changes.push(label(name) + ' ' + next[name])
    }
    if (!changes.length) return
    const category = changes[0].startsWith('下线') ? '下架' : changes[0].startsWith('上线') ? '上架' : '交易调整'
    const [headline, ...details] = changes.join('\n').split('\n')
    const title = row.instId + (type === 'SWAP' ? ' 永续' : ' 现货') + ' · ' + headline
    // Neither listTime nor expTime is a publication time.
    return item('instruments', category, title, details.join('\n'), null, at)
  }
  return {
    seed(type, rows) { for (const row of rows) apply(type, row, 0, true, false) },
    update(type, rows, at) {
      return rows.map(row => apply(type, row, at, false, rows.length > 100)).filter(Boolean)
    },
  }
}
