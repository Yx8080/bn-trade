import Decimal from 'decimal.js'

const hour = 3600000
const group = at => at % (4 * hour) === 0 ? 'fourHour' : 'other'

export function median(sorted) {
  const mid = Math.floor(sorted.length / 2)
  if (!sorted.length) return null
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function stats(values) {
  values.sort((a, b) => a - b)
  return { count: values.length, p50: median(values), p95: values[Math.ceil(values.length * 0.95) - 1] ?? null }
}

function delay(at, scheduledAt) {
  return Number.isSafeInteger(at) && Number.isSafeInteger(scheduledAt) && scheduledAt > 0
    && at >= scheduledAt && at < scheduledAt + 60_000 ? at - scheduledAt : null
}

function completedAt(order, fills, sent) {
  if (order?.status !== 'FILLED' || !fills?.length || !Number.isSafeInteger(sent)) return
  let quantity = new Decimal(0), last = 0
  for (const fill of fills) {
    if (!Number.isSafeInteger(fill.time) || fill.time < sent || !(Number(fill.quantity) > 0)) return
    quantity = quantity.plus(fill.quantity)
    last = Math.max(last, fill.time)
  }
  if (quantity.eq(order.executedQty)) return last
}

function offsets(channel, target, sent, last) {
  if (!Number.isSafeInteger(target) || !last || sent < target) return
  return { channel, sent: sent - target, filled: last - target }
}

// Require a complete, single-attempt automatic exit and an entry before the
// deadline. Unchecked bills, debits and unrelated exits aren't missed payments.
function execution({ plan, checkedAt, entries, fills, entryFills }) {
  const { scheduledAt, entry, exit, exitSentAt, exitChannel } = plan
  if (plan.attempts !== 1 || plan.retries || !Number.isSafeInteger(entry?.exchangeAt)
    || entry.exchangeAt >= scheduledAt || !Number.isSafeInteger(exitSentAt) || exitSentAt < scheduledAt
    || exit?.status !== 'FILLED' || !(Number(entry.executedQty) > 0)
    || !new Decimal(entry.executedQty).eq(exit.executedQty)) return
  const last = completedAt(exit, fills, exitSentAt)
  if (!last) return
  const opened = completedAt(entry, entryFills, plan.entrySentAt)
  const checked = checkedAt >= scheduledAt + 60_000 && Array.isArray(entries)
  const paid = checked && entries.length === 1 && entries[0].asset === 'USDT'
    && Number(entries[0].income) > 0 && delay(entries[0].time, scheduledAt) != null
  return { at: scheduledAt, channel: exitChannel, travel: last - exitSentAt,
    entry: offsets(plan.entryChannel, plan.openAt, plan.entrySentAt, opened),
    exit: offsets(exitChannel, plan.closeAt, exitSentAt, last),
    offset: last - scheduledAt, paid: paid ? true : checked && !entries.length ? false : null }
}

// Compare each leg with its own configured deadline before taking a median.
// The actual channels may differ if WS was unavailable for one of the orders.
function orderTimings(exits) {
  const orders = {}
  for (const channel of ['ws', 'rest']) {
    for (const leg of ['entry', 'exit']) {
      const rows = exits.map(e => e[leg]).filter(r => r?.channel === channel)
      if (!rows.length) continue
      orders[channel] ??= {}
      orders[channel][leg] = { count: rows.length,
        sent: stats(rows.map(r => r.sent)).p50, filled: stats(rows.map(r => r.filled)).p50 }
    }
  }
  return orders
}

function summarize(samples, exits) {
  const events = samples.filter(s => s.event != null)
  const posted = samples.filter(s => s.income != null)
  const bills = exits.filter(e => e.paid != null)
  const received = bills.filter(e => e.paid)
  const empty = bills.filter(e => !e.paid)
  return {
    ...stats(events.map(s => s.event)), periods: new Set(events.map(s => s.at)).size,
    arrival: stats(samples.flatMap(s => s.arrival == null ? [] : [s.arrival])),
    orders: orderTimings(exits),
    ledger: { ...stats(posted.map(s => s.income)), periods: new Set(posted.map(s => s.at)).size },
    bills: { count: bills.length, received: received.length,
      earliestPaid: received.length ? Math.min(...received.map(e => e.offset)) : null,
      latestEmpty: empty.length ? Math.max(...empty.map(e => e.offset)) : null },
  }
}

function breakdown(samples, exits) {
  const at = key => summarize(samples.filter(s => group(s.at) === key), exits.filter(e => group(e.at) === key))
  return { all: summarize(samples, exits), fourHour: at('fourHour'), other: at('other') }
}

// Earlier versions kept the income time only on reconciled live plans.
// Recover it by account, contract and period without manufacturing a WS T.
export function withLedgerTimes(rows, plans) {
  const income = new Map()
  for (const { plan, entries } of plans) {
    if (entries?.length === 1) income.set(plan.symbol + '/' + plan.scheduledAt, entries[0].time)
  }
  return rows.map(row => {
    const at = row.incomeAt ?? income.get(row.symbol + '/' + row.scheduledAt)
    return { ...row, incomeAt: delay(at, row.scheduledAt) == null ? null : at }
  })
}

export function fundingTiming(rows, plans) {
  const samples = [], exits = [], symbols = new Map()
  function contract(symbol) {
    if (!symbols.has(symbol)) symbols.set(symbol, { samples: [], exits: [] })
    return symbols.get(symbol)
  }
  for (const record of plans) {
    const { symbol } = record.plan
    const exit = execution(record)
    if (!exit) continue
    exits.push(exit)
    contract(symbol).exits.push(exit)
  }
  for (const row of rows) {
    const { symbol, scheduledAt: at, transactionAt, eventAt, receivedAt } = row
    if (!symbol || !at) continue
    const event = receivedAt != null && eventAt >= transactionAt ? delay(transactionAt, at) : null
    const bill = delay(row.incomeAt, at)
    if (event == null && bill == null) continue
    const sample = { at, event, income: bill, arrival: row.fromSchedule }
    samples.push(sample)
    contract(symbol).samples.push(sample)
  }
  const channel = type => stats(exits.filter(e => e.channel === type).map(e => e.travel))
  return { ...breakdown(samples, exits), ws: channel('ws'), rest: channel('rest'),
    symbols: Object.fromEntries([...symbols].map(([symbol, s]) => [symbol, breakdown(s.samples, s.exits)])) }
}
