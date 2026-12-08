import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ApiError, jsonResponse } from '../worker/trading.js'
import { advancePaperRun, breakoutDirection, lastClosedOpenTime, newPaperState, paperChannel, paperConfig,
  paperDefaults, paperIntervals, paperMaxLeverage, paperValuation, warmupBars } from './paper-futures-engine.js'
import { createPaperFuturesMarket } from './paper-futures-market.js'
import { createPaperMarketStream } from './paper-market-stream.js'
import { createPaperFuturesStore } from './paper-futures-store.js'

export const paperFuturesPath = '/api/paper-futures'
export const paperCandlesPath = '/api/paper-futures/candles'
export const paperWorkspaceHeader = 'x-paper-workspace'
const historyPage = 20
const tradesPage = 25

function queryId(value, fallback = null) {
  if (value == null) return fallback
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new ApiError(400, 'INVALID_PAPER_CURSOR', '记录编号无效。')
  }
  return Number(value)
}

function orderedCandles(candles, from, through, interval) {
  const sequence = []
  let expected = from
  for (const candle of candles.toSorted((a, b) => a.openTime - b.openTime)) {
    if (candle.openTime < expected) continue
    if (candle.openTime > expected || expected > through) break
    sequence.push(candle)
    expected += interval
  }
  return sequence
}

function summarize(run) {
  return { id: run.id, phase: run.phase, config: run.config, startedAt: run.startedAt, endedAt: run.endedAt,
    ...paperValuation(run.state) }
}

function withEntryBasis(db, run, position) {
  if (!position || position.entry.basis || !Number.isSafeInteger(position.entry.signalAt)) return position
  const { signalAt } = position.entry
  const { interval, entryBars } = run.config
  const step = paperIntervals[interval]
  const candles = db.recentCandles(run.id, entryBars + 1, signalAt - step)
  if (candles.at(-1)?.closeTime !== signalAt - 1) return position
  const basis = paperChannel(candles, entryBars, step)
  return breakoutDirection(basis) === position.direction ? { ...position, entry: { ...position.entry, basis } } : position
}

function activeConflict() {
  return new ApiError(409, 'PAPER_RUN_ACTIVE', '已有一轮模拟盘在运行，请先结束当前轮次。')
}

function missingRun() {
  return new ApiError(404, 'PAPER_RUN_NOT_FOUND', '找不到此模拟轮次。')
}

export function createPaperFutures({ filename, fetchBinance, openSocket, now = Date.now, pollMs = 3000 }) {
  const lifecycle = new AbortController()
  const market = createPaperFuturesMarket(fetchBinance, lifecycle.signal, now)
  const stream = createPaperMarketStream(openSocket, now)
  let store
  let timer
  let inFlight

  function database() {
    if (!store) {
      if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
      store = createPaperFuturesStore(filename)
    }
    return store
  }

  function schedule(delay = pollMs) {
    if (timer || lifecycle.signal.aborted) return
    timer = setTimeout(() => {
      timer = undefined
      if (inFlight) { schedule(); return }
      inFlight = poll().catch(() => {
        if (!lifecycle.signal.aborted) console.warn('合约模拟盘暂无法更新，将在下一次轮询重试。')
        return true
      }).then(keepPolling => {
        inFlight = undefined
        if (keepPolling) schedule()
      })
    }, delay)
    timer.unref()
  }

  async function poll() {
    const db = database()
    const runs = db.allActive()
    stream?.update(runs.map(run => run.config))
    const quotes = new Map()
    const histories = new Map()
    const outcomes = await Promise.allSettled(runs.map(async run => {
      const { config, state } = run
      const interval = paperIntervals[config.interval]
      const target = Math.max(state.candlesThrough, lastClosedOpenTime(now(), interval))
      const from = state.candlesThrough + interval
      if (!quotes.has(config.symbol)) quotes.set(config.symbol, stream?.quote(config.symbol) ?? market.quote(config.symbol))
      let candleRequest = []
      if (from <= target) {
        const last = Math.min(target, from + (999 * interval))
        const key = [config.symbol, config.interval, from, last].join(':')
        if (!histories.has(key)) {
          histories.set(key, stream?.candles(config, from, last) ?? market.candles(config, (last - from) / interval + 1, {
            startTime: from, endTime: last + interval - 1,
          }))
        }
        candleRequest = histories.get(key)
      }
      const [quoteResult, candleResult] = await Promise.allSettled([quotes.get(config.symbol), candleRequest])
      if (lifecycle.signal.aborted) return
      const evaluatedAt = now()
      const quote = quoteResult.status === 'fulfilled' &&
        Math.min(quoteResult.value.bookTime, quoteResult.value.markTime) >= evaluatedAt - 15_000 ? quoteResult.value : null
      const additions = candleResult.status === 'fulfilled'
        ? orderedCandles(candleResult.value, from, target, interval) : []
      const through = additions.at(-1)?.openTime ?? state.candlesThrough
      const barsNeeded = Math.max(config.entryBars, config.exitBars) + 1
      const candles = run.phase === 'running' && through === target && target > state.lastSignalOpen
        ? [...db.recentCandles(run.id, Math.max(0, barsNeeded - additions.length)), ...additions.slice(-barsNeeded)] : []
      const { next, trade } = advancePaperRun(run, { quote, candles, through, target, now: evaluatedAt })
      db.update(next, additions, trade)
    }))
    const failure = outcomes.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
    return runs.length > 0
  }

  function snapshot(workspace, localAccess, params = new URLSearchParams()) {
    const db = database()
    const historyWorkspace = localAccess ? null : workspace
    const active = db.active(workspace)
    const before = queryId(params.get('runsBefore'), Number.MAX_SAFE_INTEGER)
    const runs = db.listRuns(historyWorkspace, before, historyPage + 1)
    const requested = queryId(params.get('run'))
    const run = requested ? db.findRun(historyWorkspace, requested) : active ?? (before === Number.MAX_SAFE_INTEGER
      ? runs[0] : db.listRuns(historyWorkspace, Number.MAX_SAFE_INTEGER, 1)[0])
    if (requested && !run) throw missingRun()
    const tradesBefore = queryId(params.get('tradesBefore'), Number.MAX_SAFE_INTEGER)
    const trades = run ? db.trades(run.id, tradesBefore, tradesPage + 1) : []
    const first = run ? db.firstCandle(run.id) : null
    const interval = run ? paperIntervals[run.config.interval] : 0
    return {
      defaults: paperDefaults, intervals: Object.keys(paperIntervals), warmupBars, pollMs, maxLeverage: paperMaxLeverage,
      active: active ? { id: active.id, phase: active.phase, config: active.config } : null,
      run: run ? {
        ...summarize(run), feed: run.state.feed, market: run.state.market, position: withEntryBasis(db, run, run.state.position),
        data: first == null ? null : { first, last: run.state.candlesThrough + interval - 1,
          count: (run.state.candlesThrough - first) / interval + 1 },
      } : null,
      runs: runs.slice(0, historyPage).map(summarize), nextRunsBefore: runs.length > historyPage ? runs[historyPage - 1].id : null,
      trades: trades.slice(0, tradesPage).map(trade => withEntryBasis(db, run, trade)),
      nextTradesBefore: trades.length > tradesPage ? trades[tradesPage - 1].id : null,
    }
  }

  async function start(workspace, input, localAccess) {
    const config = paperConfig(input)
    if (database().active(workspace)) throw activeConflict()
    await market.contract(config.symbol)
    const interval = paperIntervals[config.interval]
    const target = lastClosedOpenTime(now(), interval)
    const rows = (await market.candles(config, warmupBars, { endTime: target + interval - 1 }))
      .filter(candle => candle.openTime <= target).sort((a, b) => a.openTime - b.openTime)
    let first = rows.length - 1
    while (first > 0 && rows[first - 1].openTime === rows[first].openTime - interval) first -= 1
    const candles = rows.slice(Math.max(first, 0))
    if (candles.at(-1)?.openTime !== target || candles.length < Math.max(config.entryBars, config.exitBars)) {
      throw new ApiError(502, 'PAPER_HISTORY_UNAVAILABLE', '连续已收盘的历史 K 线不足或尚未更新，请稍后重试。')
    }
    const startedAt = now()
    const state = newPaperState(config, candles)
    state.lastSignalOpen = Math.max(state.lastSignalOpen, lastClosedOpenTime(startedAt, interval))
    if (lifecycle.signal.aborted) throw new ApiError(503, 'PAPER_SERVICE_CLOSING', '模拟服务正在重启，请稍后重试。')
    if (!database().create(workspace, config, state, startedAt, candles)) throw activeConflict()
    schedule(0)
    return jsonResponse(snapshot(workspace, localAccess), 201)
  }

  function stop(workspace, id, localAccess) {
    const db = database()
    const run = db.findRun(localAccess ? null : workspace, queryId(id))
    if (!run) throw missingRun()
    if (run.phase === 'running') {
      if (!db.update({ ...run, phase: 'stopping' }, [])) {
        throw new ApiError(409, 'PAPER_RUN_UPDATED', '模拟轮次刚刚更新，请重试。')
      }
      schedule(0)
    }
    return jsonResponse(snapshot(workspace, localAccess, new URLSearchParams({ run: String(run.id) })))
  }

  function download(workspace, params) {
    const db = database()
    const run = db.findRun(workspace, queryId(params.get('run')))
    if (!run) throw missingRun()
    const through = run.state.candlesThrough
    const encoder = new TextEncoder()
    let after = -1
    const body = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('open_time_ms,close_time_ms,open,high,low,close,volume\r\n')) },
      pull(controller) {
        const rows = db.exportPage(run.id, after, through)
        if (!rows.length) { controller.close(); return }
        after = rows.at(-1).openTime
        controller.enqueue(encoder.encode(rows.map(({ openTime, closeTime, open, high, low, close, volume }) =>
          [openTime, closeTime, open, high, low, close, volume].join(',')).join('\r\n') + '\r\n'))
      },
    })
    return new Response(body, { headers: {
      'Cache-Control': 'no-store', 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="paper-futures-' + run.id + '-klines.csv"',
    } })
  }

  async function handle(request, { localAccess = false } = {}) {
    const url = new URL(request.url)
    const workspace = request.headers.get(paperWorkspaceHeader) ?? ''
    if (!/^[a-f0-9]{32}$/.test(workspace)) {
      throw new ApiError(400, 'INVALID_PAPER_WORKSPACE', '模拟工作区不可用，请刷新页面。')
    }
    if (request.method === 'GET') {
      return url.pathname === paperCandlesPath ? download(localAccess ? null : workspace, url.searchParams)
        : jsonResponse(snapshot(workspace, localAccess, url.searchParams))
    }
    if (request.method !== 'POST' || url.pathname === paperCandlesPath) {
      return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: url.pathname === paperCandlesPath ? 'GET' : 'GET, POST' })
    }
    const body = await request.json().catch(() => null)
    if (body?.action === 'start') return start(workspace, body.config, localAccess)
    if (body?.action === 'stop') return stop(workspace, body.runId, localAccess)
    throw new ApiError(400, 'INVALID_PAPER_ACTION', '模拟盘操作无效。')
  }

  if (filename !== ':memory:' && existsSync(filename)) schedule(0)
  return { handle, async close() {
    lifecycle.abort()
    clearTimeout(timer)
    stream?.close()
    await inFlight
    store?.close()
  } }
}
