import { ApiError, apiErrorResponse, jsonResponse } from '../worker/trading.js'
import { futuresBase } from '../worker/futures.js'
import { symbolRules } from '../worker/futures-sizing.js'
import { automaticSettingsError, automaticSimulationFloorPercent as automaticFloor, meetsAutomaticMinimum,
  settingsError, simulationSizing } from '../shared/funding-simulation.js'
import { fundingBookFill, openFundingBook, settlementReplayMs } from './funding-simulation-book.js'
import { createSimulationLeverage } from './funding-simulation-leverage.js'
import { fundingSignal } from './funding-strategy.js'

export const fundingSimulationsPath = '/api/monitor/funding-simulations'
const warmup = 20_000
const sampleWindow = 1000
const hour = 3_600_000

function params(input) {
  const { symbol, scheduledAt, side, openBeforeMs, closeAfterMs, sizingMode, amount, leverage, minimumPercent,
    feePercent, slippagePercent } = input ?? {}
  const settings = { sizingMode, amount, leverage, openBeforeMs, closeAfterMs, minimumPercent, feePercent, slippagePercent }
  const error = settingsError(settings)
  if (error) throw new ApiError(400, 'INVALID_SIMULATION', error)
  if (typeof symbol !== 'string' || !/^[\p{L}\p{N}_]{1,44}USDT$/u.test(symbol)
    || !['LONG', 'SHORT'].includes(side) || !Number.isSafeInteger(scheduledAt) || scheduledAt % hour !== 0) {
    throw new ApiError(400, 'INVALID_SIMULATION', '请检查币安 USDT 合约、时间、金额和费率。')
  }
  return { symbol, scheduledAt, side, ...settings, ...simulationSizing(settings),
    openAt: scheduledAt - openBeforeMs, closeAt: scheduledAt + closeAfterMs }
}

function invalidQuote(plan, quote, now) {
  if (!quote || !Number.isFinite(quote.rate) || !Number.isSafeInteger(quote.time)
    || Math.abs(now - quote.time) > 4000) return '币安资金费率缺失或过期'
  if (quote.nextFundingTime !== plan.scheduledAt) return '合约结算时间已变化'
  if (!quote.rate || (quote.rate < 0) !== (plan.side === 'LONG')) return '资金费率归零或收款方向已变化'
  const below = plan.automatic ? !meetsAutomaticMinimum(quote.rate, plan.minimumPercent)
    : Math.abs(quote.rate) + 1e-14 < plan.minimumPercent / 100
  if (below) return '当前费率低于设定门槛'
}

const automaticDefaults = { enabled: true, sizingMode: 'margin', amount: 1000,
  minimumPercent: automaticFloor, openBeforeMs: 2000, closeAfterMs: 400, feePercent: 0.05, slippagePercent: 0.05 }

function autoSettings(input) {
  const keys = Object.keys(automaticDefaults)
  const error = automaticSettingsError(input ?? {})
  if (error || typeof input.enabled !== 'boolean') throw new ApiError(400, 'INVALID_SETTINGS', error || '请指定是否开启自动记录。')
  const settings = Object.fromEntries(keys.map(k => [k, input[k]]))
  settings.minimumPercent = Math.max(automaticFloor, settings.minimumPercent)
  return { ...settings, leverageMode: 'max' }
}

// Only public market readers are injected. This engine has no account, trading
// client, private event stream or order-writing capability.
export function createFundingSimulations({ store, funding, currentClock, openSocket, fetchBinance, exchangeNow }) {
  const market = { fetchBinance }
  const active = new Map()
  const feeds = new Map()
  const now = exchangeNow ?? (() => Date.now() + (currentClock()?.offsetMs ?? 0))
  const leverage = createSimulationLeverage(market, now)
  let loaded = false, stopped = false, storageError = false
  let timer, autoTimer, automatic, lastPeriod, warmedPeriod
  let prior = []

  function restore() {
    if (loaded) return
    for (const row of store().active()) active.set(row.id, row)
    const saved = store().auto()
    automatic = autoSettings(saved ?? { ...automaticDefaults, enabled: !!funding.binanceCandidates })
    if (saved && (saved.minimumPercent !== automatic.minimumPercent || saved.leverageMode !== 'max' || 'leverage' in saved)) {
      store().setAuto(automatic)
    }
    if (active.size || automatic.enabled) funding.start()
    loaded = true
  }

  function transition(row, state, details) {
    const next = { ...row, state, ...details }
    if (!store().update(row.state, next)) {
      active.delete(row.id)
      return
    }
    if (state === 'open') active.set(row.id, next)
    else active.delete(row.id)
    if (state === 'open' || state === 'closed') store().pnl.record(next, state === 'open' ? 'entry' : 'exit')
  }

  function miss(row, reason) {
    transition(row, row.state === 'waiting' ? 'skipped' : 'incomplete', { reason })
  }

  function onBook(symbol, book, feed) {
    if (stopped || feeds.get(symbol) !== feed) return
    try {
      for (const [id, run] of feed.replays) {
        if (book.time <= run.scheduledAt + settlementReplayMs) store().pnl.record(run, 'replay', book)
        else feed.replays.delete(id)
      }
      for (const row of active.values()) {
        if (row.symbol !== symbol) continue
        const opening = row.state === 'waiting'
        const target = opening ? row.openAt : row.closeAt
        if (book.time < target) {
          if (!opening && book.time > row.entry.time) store().pnl.record(row, 'book', book)
          continue
        }
        if (book.time > target + sampleWindow || (opening && book.time >= row.scheduledAt)) {
          miss(row, opening ? '错过结算前的开仓窗口' : '平仓盘口超过取样窗口')
          continue
        }
        let quote
        if (opening) {
          quote = funding.binanceQuote(symbol)
          const reason = invalidQuote(row, quote, book.receivedAt)
          if (reason || !feed.rules) {
            miss(row, reason ?? '币安合约数量规则未就绪')
            continue
          }
        }
        let fill
        try { fill = fundingBookFill(book, row, feed.rules) }
        catch (error) {
          if (!opening) store().pnl.record(row, 'book', book)
          miss(row, error.message)
          continue
        }
        if (opening) {
          const entry = { entry: fill, entryRate: quote.rate }
          if (row.automatic) entry.signal = fundingSignal({ ...row, ...entry }, prior, book)
          transition(row, 'open', entry)
          const opened = active.get(row.id)
          if (opened) store().pnl.record(opened, 'book', book)
        } else {
          store().pnl.record(row, 'book', book)
          transition(row, 'closed', { exit: fill })
          if (book.time < row.scheduledAt + settlementReplayMs) feed.replays.set(row.id, row)
        }
      }
    } catch { storageError = true }
  }

  function ensureFeed(row, at) {
    let feed = feeds.get(row.symbol)
    if (!feed) {
      feed = { retryAt: 0, replays: new Map() }
      feeds.set(row.symbol, feed)
      feed.stop = openFundingBook(openSocket, row.symbol, now, book => onBook(row.symbol, book, feed))
    }
    if (row.state === 'waiting' && !feed.rules && !feed.loading && at >= feed.retryAt) {
      feed.loading = symbolRules(market, futuresBase, row.symbol).then(rules => { feed.rules = rules })
        .catch(() => { feed.retryAt = now() + 5000 }).finally(() => { feed.loading = undefined })
    }
  }

  // Subscribe ahead of time, but freeze the ranking only at the entry
  // deadline. A later rate cannot replace the observed winner.
  function selectAutomatic(at, needed) {
    if (!automatic.enabled) return
    // If the timer runs across the hour (short lead, OS suspension), keep
    // the missed observation instead of silently moving to the next hour.
    const scheduledAt = warmedPeriod ?? Math.ceil(at / hour) * hour
    const target = scheduledAt - automatic.openBeforeMs
    if (at < target - warmup || lastPeriod === scheduledAt || (!warmedPeriod && at >= scheduledAt)) return
    if (store().automaticAt(scheduledAt)) { lastPeriod = scheduledAt; warmedPeriod = undefined; return }
    const missed = at >= scheduledAt || at - target > sampleWindow
    const rows = missed ? [] : funding.binanceCandidates(scheduledAt, Math.min(at, target))
    if (at < target) {
      // Read previous public outcomes during warm-up, outside the entry path.
      if (warmedPeriod !== scheduledAt) prior = store().autoHistory(scheduledAt - 30 * 24 * hour)
      warmedPeriod = scheduledAt
      for (const { symbol } of rows.slice(0, 3)) {
        needed.add(symbol)
        ensureFeed({ symbol, state: 'waiting' }, at)
        leverage.warm(symbol, at, target + sampleWindow)
      }
      if (!autoTimer && target - at <= 1500) {
        autoTimer = setTimeout(() => { autoTimer = undefined; tick() }, target - at)
        autoTimer.unref()
      }
      return
    }
    const winner = rows[0]
    const skipped = missed ? '错过本轮自动选币时间'
      : !winner ? '没有可用的同轮费率行情'
      : !meetsAutomaticMinimum(winner.rate, automatic.minimumPercent) ? '最高绝对费率低于门槛' : null
    const size = skipped ? null : leverage.size(automatic, winner.symbol, at)
    const reason = skipped ?? size?.reason ?? null
    const row = store().create({ ...automatic, automatic: true,
      leverage: size?.leverage ?? null, notional: size?.notional ?? null, margin: size?.margin ?? null,
      symbol: winner?.symbol ?? '—', side: winner ? (winner.rate < 0 ? 'LONG' : 'SHORT') : null,
      rate: winner?.rate ?? 0, candidateCount: rows.length, quoteTime: winner?.time, createdAt: at,
      scheduledAt, openAt: target, closeAt: scheduledAt + automatic.closeAfterMs,
      state: reason ? 'skipped' : 'waiting', reason })
    lastPeriod = scheduledAt
    warmedPeriod = undefined
    if (!reason) active.set(row.id, row)
  }

  function nextSignal(history, at) {
    if (!automatic.enabled || !funding.binanceCandidates) return
    const scheduledAt = Math.ceil((at + automatic.openBeforeMs) / hour) * hour
    const top = funding.binanceCandidates(scheduledAt, at)[0]
    if (!top) return
    const candidate = { symbol: top.symbol, scheduledAt, rate: top.rate }
    if (!meetsAutomaticMinimum(top.rate, automatic.minimumPercent)) {
      return { ...candidate, action: 'skip',
        reason: '当轮最高绝对费率未达到 ' + automatic.minimumPercent + '% 门槛' }
    }
    leverage.warm(top.symbol, at)
    const size = leverage.size(automatic, top.symbol, at)
    if (size.loading) return { ...candidate, action: 'watch', loadingLeverage: true, reason: '正在读取杠杆档位' }
    if (size.reason) return { ...candidate, action: 'skip', reason: size.reason }
    const plan = { ...automatic, ...size, ...candidate,
      side: top.rate < 0 ? 'LONG' : 'SHORT', openAt: scheduledAt - automatic.openBeforeMs }
    return { ...candidate, leverage: size.leverage, notional: size.notional, ...fundingSignal(plan, history) }
  }

  // The timer only prepares sockets and expires missed samples. Exchange
  // transaction times, not setTimeout or the browser clock, select both fills.
  function tick() {
    if (stopped) return
    try {
      restore()
      const at = now()
      const needed = new Set()
      selectAutomatic(at, needed)
      for (const row of active.values()) {
        const opening = row.state === 'waiting'
        const target = opening ? row.openAt : row.closeAt
        const deadline = opening ? Math.min(row.scheduledAt, target + sampleWindow) : target + sampleWindow
        if (at > deadline + 1500) {
          miss(row, opening ? '未能按时取得开仓盘口' : '未能按时取得平仓盘口')
          continue
        }
        if (!opening || at >= target - warmup) {
          needed.add(row.symbol)
          ensureFeed(row, at)
        }
      }
      for (const [symbol, feed] of feeds) {
        for (const [id, run] of feed.replays) {
          if (at > run.scheduledAt + settlementReplayMs + 1500) feed.replays.delete(id)
        }
        if (feed.replays.size) continue
        if (!needed.has(symbol)) { feed.stop(); feeds.delete(symbol) }
      }
      storageError = false
    } catch { storageError = true }
  }

  function add(input) {
    const plan = params(input)
    const at = now()
    if (plan.openAt <= at) throw new ApiError(409, 'TOO_LATE', '本轮开仓时刻已过，请选择后续结算。')
    const quote = funding.binanceQuote(plan.symbol)
    const reason = invalidQuote(plan, quote, at)
    if (reason) throw new ApiError(409, 'QUOTE_CHANGED', reason + '，请重新选择合约。')
    if (active.size >= 20) throw new ApiError(409, 'SIMULATION_LIMIT', '最多同时跟踪 20 个策略计划。')
    for (const row of active.values()) {
      if (Object.keys(plan).every(key => plan[key] === row[key])) {
        throw new ApiError(409, 'DUPLICATE_SIMULATION', '相同的策略计划已存在。')
      }
    }
    const run = store().create({ ...plan, createdAt: at, rate: quote.rate, state: 'waiting' })
    active.set(run.id, run)
    tick()
  }

  async function handle(request) {
    try {
      if (stopped) throw new ApiError(503, 'STOPPED', '本地策略记录服务已停止。')
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(request.method)) {
        return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET, POST, PUT, DELETE' })
      }
      restore()
      funding.start()
      if (request.method === 'POST' || request.method === 'PUT') {
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
          throw new ApiError(415, 'JSON_REQUIRED', '请使用 JSON 提交策略设置。')
        }
        const input = await request.json().catch(() => null)
        if (stopped) throw new ApiError(503, 'STOPPED', '本地策略记录服务已停止。')
        if (request.method === 'PUT') {
          const config = autoSettings(input)
          store().setAuto(config)
          automatic = config
          warmedPeriod = undefined
          clearTimeout(autoTimer)
          autoTimer = undefined
          tick()
        } else add(input)
      } else if (request.method === 'DELETE') {
        const row = active.get(Number(new URL(request.url).searchParams.get('id')))
        if (row?.state !== 'waiting') throw new ApiError(409, 'NOT_WAITING', '只能取消等待开仓的策略计划。')
        transition(row, 'cancelled', {})
        tick()
      }
      const search = new URL(request.url).searchParams
      if (request.method === 'GET' && search.has('pnl')) {
        return jsonResponse({ ...store().detail(search.get('pnl'), search.get('before')), serverNow: now() })
      }
      const at = now()
      const backtest = search.get('backtest') === '1' ? store().autoHistory(at - 30 * 24 * hour, true) : undefined
      const rows = [...active.values()].sort((a, b) => a.openAt - b.openAt).concat(store().recent())
      return jsonResponse({ rows: rows.map(row => row.entry ? { ...row, pnl: store().pnl.report(row) } : row),
        automatic, backtest, nextSignal: backtest ? nextSignal(backtest, at) : undefined, clock: currentClock(), storageError })
    } catch (error) { return apiErrorResponse(error) }
  }
  timer = setInterval(tick, 500)
  timer.unref()
  return { handle, close() {
    stopped = true
    clearInterval(timer)
    clearTimeout(autoTimer)
    for (const feed of feeds.values()) feed.stop()
    feeds.clear()
  } }
}
