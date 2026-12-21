import { openFundingBook, settlementReplayMs } from './funding-simulation-book.js'

// Observation is deliberately one-way. It never initiates an account read,
// changes an execution state or waits for storage on the order path.
export function createFundingLivePnl({ store, openSocket, now }) {
  const watching = new Map()
  const markError = row => {
    try { store().markError(row) } catch { /* The execution journal remains independent. */ }
  }

  function stop(id) {
    const feed = watching.get(id)
    watching.delete(id)
    clearTimeout(feed?.timer)
    feed?.stop?.()
  }

  function replay(feed, book) {
    if (book.time > feed.end) return stop(feed.row.id)
    if (book.time > feed.since) store().record(feed.row, 'replay', book)
  }

  function onBook(feed, book) {
    const { row } = feed
    if (watching.get(row.id) !== feed || book.time < (feed.since ?? row.openAt)) return
    if (feed.end) return replay(feed, book)
    if (row.state === 'opening' || row.state === 'closing') {
      // Briefly retain books that arrive before the exchange's response.
      // Cap memory if the connection remains in an indeterminate state.
      if (feed.pending.length >= 600) {
        feed.pending.shift()
        markError(row)
      }
      feed.pending.push(book)
    } else if (row.entry && Number(row.remainingQty ?? row.entry.executedQty) > 0) {
      store().record(row, 'book', book)
    }
  }

  function update(row) {
    if (!row.symbol || row.state === 'waiting') return
    let feed = watching.get(row.id)
    // A final flatness check can disqualify the first pick before submission.
    if (feed && feed.row.symbol !== row.symbol) {
      stop(row.id)
      feed = undefined
    }
    const active = ['preparing', 'opening', 'open', 'closing', 'retrying'].includes(row.state)
    if (!feed && !active) return
    if (feed?.row.version === row.version) return
    if (!feed) {
      feed = { pending: [], row: { ...row } }
      watching.set(row.id, feed)
      if (openSocket) feed.stop = openFundingBook(openSocket, row.symbol, now, book => {
        try { onBook(feed, book) } catch { markError(row) }
      })
    }
    const old = feed.row
    feed.row = { ...row }
    if (row.entry && !feed.entered) {
      feed.entered = true
      feed.since = row.entry.exchangeAt ?? row.entryAckAt
      store().record(row, 'entry')
    }
    const pending = row.state === 'opening' || row.state === 'closing'
    if (!pending) {
      const exit = row.exit && Number(row.exit.executedQty) > 0 && feed.exit !== row.exit.clientOrderId
      const boundary = exit ? row.exit.exchangeAt ?? row.exitAckAt : null
      const books = feed.pending.splice(0)
      if (exit) {
        for (const book of books) if (book.time < boundary) store().record(old, 'book', book)
        store().record(row, 'exit')
        feed.exit = row.exit.clientOrderId
        feed.since = boundary
        if (Number(row.remainingQty) === 0 && boundary < row.scheduledAt + settlementReplayMs) {
          feed.end = row.scheduledAt + settlementReplayMs
          // Allow the same transport lag as parseFundingBook. The exchange
          // timestamp, not the receipt time, limits the observations.
          feed.timer = setTimeout(() => stop(row.id), Math.max(0, feed.end + 1500 - now()))
          feed.timer.unref()
          for (const book of books) replay(feed, book)
        }
      }
      if (row.entry && Number(row.remainingQty ?? row.entry.executedQty) > 0) {
        for (const book of books) if (book.time >= feed.since) store().record(row, 'book', book)
      }
    }
    if (!active && !feed.end) stop(row.id)
  }

  return {
    observe(row) {
      try { update(row) } catch { markError(row) }
    },
    close() {
      for (const id of watching.keys()) stop(id)
    },
  }
}
