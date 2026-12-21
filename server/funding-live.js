import { randomUUID } from 'node:crypto'
import timers from 'node:timers/promises'
import { ApiError, apiErrorResponse, getTradingUser, getTradingUserById, isPositiveDecimal, isUsdtSymbol, jsonResponse, sessionToken } from '../worker/trading.js'
import { createFundingExecution } from './funding-live-execution.js'
import { createFundingLivePnl } from './funding-live-pnl.js'
import { createTradeArchive } from './funding-review.js'
import { canMatchExit } from './funding-matched-exit.js'
import { automaticSettingsError, meetsFundingMinimum, settingsError, simulationSizing } from '../shared/funding-simulation.js'
import { fundingProfiles, profitHistoryMs, rankFundingProfits } from '../shared/funding-expectation.js'
import { createFundingLiveExchange, fundingOrderSize, FundingPositionExists, isFundingRotation } from './funding-live-exchange.js'

export const fundingLivePath = '/api/futures/funding-arbitrage'
const hour = 3600000
const prepareMs = 10000
const sendWindow = 500
const fail = message => { throw new ApiError(409, 'FUNDING_PLAN', message) }
const reason = error => error instanceof ApiError ? error.message : '本地执行失败，请立即核对币安订单与仓位。'
const available = user => user && user.uid && user.id === 'uid:' + user.uid && user.issuer === 'live'
  && user.markets?.includes('futures') && user.apiKey && user.apiSecret

function settings(input) {
  const { sizingMode, amount, leverage, leverageMode, openBeforeMs, closeAfterMs, minimumPercent, feePercent, slippagePercent } = input
  if (leverageMode !== undefined && (input.selection !== 'auto' || !['max', 'fixed'].includes(leverageMode))) {
    fail('仅持续自动切换任务可以选择杠杆方式。')
  }
  const config = { sizingMode, amount, leverage, leverageMode, openBeforeMs, closeAfterMs, minimumPercent, feePercent, slippagePercent }
  const error = leverageMode === 'max' ? automaticSettingsError(config) : settingsError(config)
  if (error) fail(error)
  if (leverageMode === 'max') {
    if (leverage != null) fail('使用最高可用杠杆时不能同时指定固定倍数。')
    // Only the amount in the selected sizing mode is known before selection.
    return { ...config, leverage: null, margin: sizingMode === 'margin' ? amount : null,
      notional: sizingMode === 'notional' ? amount : null }
  }
  return { ...config, ...simulationSizing(config) }
}

function waitingRound(plan, owner, confirmedAt, scheduledAt) {
  return { ...plan, id: randomUUID(), owner, version: 0, state: 'waiting', confirmedAt,
    openId: randomUUID(), closeId: randomUUID(), scheduledAt,
    openAt: scheduledAt - plan.openBeforeMs, closeAt: scheduledAt + plan.closeAfterMs }
}

function taskRound(task) {
  // The task keeps its identity across edits, rate skips and restarts. Each
  // execution has its own immutable settings snapshot and new order IDs.
  return waitingRound({ ...settings(task), automatic: task.selection === 'auto', selection: task.selection, rankBy: task.rankBy,
    continuous: true, seriesId: task.seriesId,
    symbol: task.symbol, orderChannel: task.orderChannel, maxLossUsdt: task.maxLossUsdt, rounds: null, lastAt: null,
    roundNumber: (task.roundCount ?? 0) + 1 }, task.owner, task.confirmedAt, task.scheduledAt)
}

function schedule(config, scheduledAt) {
  return { scheduledAt, openAt: scheduledAt - config.openBeforeMs, closeAt: scheduledAt + config.closeAfterMs }
}

const hourAtOrAfter = at => Math.ceil(at / hour) * hour

function freshQuote(symbol, quote, at) {
  return quote?.symbol === symbol && Number.isSafeInteger(quote.time) && Math.abs(at - quote.time) <= 4000
    && Number.isFinite(quote.rate) && isPositiveDecimal(quote.markPrice)
    && Number.isSafeInteger(quote.nextFundingTime) && quote.nextFundingTime > at && quote.nextFundingTime % hour === 0
}

function checkRate(row, quote, at) {
  if (!quote || quote.symbol !== row.symbol || !Number.isSafeInteger(quote.time) || Math.abs(at - quote.time) > 4000
    || !Number.isFinite(quote.rate) || !isPositiveDecimal(quote.markPrice)) fail('资金费率或标记价格过期。')
  if (quote.nextFundingTime !== row.scheduledAt || at >= row.scheduledAt) fail('本轮结算时间已变化或已过。')
  if ((quote.rate < 0) !== (row.side === 'LONG')
    || !meetsFundingMinimum(quote.rate, row.minimumPercent)) fail('费率方向已变化或未达门槛。')
  return quote
}

export function createFundingLive(env, funding, exchangeFor = createFundingLiveExchange) {
  const db = () => env.orderStore.fundingLive
  const previews = new Map()
  const running = new Map()
  const shutdown = new AbortController()
  const archive = createTradeArchive(env, () => shutdown.signal.aborted || running.size > 0)
  // Loss of a fresh sample blocks new entries. Existing exits keep running
  // on the monotonic exchange clock, including while waiting for the deadline.
  const { now, current: clock } = env.clocks.binance
  let storageError = false

  function verify(user) {
    const current = getTradingUserById(env, user.id)
    if (shutdown.signal.aborted || !available(current) || current.apiKey !== user.apiKey) fail('原实盘账户已断开或切换。')
  }

  function checkReady() {
    if (storageError) fail('实盘执行记录异常，已拦截新开仓。请核对账户并检查本地服务。')
    if (!clock()) fail('尚未取得币安校时，请稍后重试。')
  }

  function profilesFor(owner, at) {
    const { rows } = db().review.list(owner, at - profitHistoryMs, null, null)
    return fundingProfiles(rows, at)
  }

  // 档位和历史样本在预选时读取。最后的发单检查只使用内存中的新报价，不等待网络或查历史库。
  function firstCandidate(row, at, held, skipped, pricing) {
    const quotes = funding.binanceCandidates(row.scheduledAt, at)
    if (pricing) {
      const eligible = quotes.filter(q => isUsdtSymbol(q.symbol) && freshQuote(q.symbol, q, at)
        && q.nextFundingTime === row.scheduledAt && meetsFundingMinimum(q.rate, row.minimumPercent))
      const ranked = rankFundingProfits(eligible, row, pricing.limits, held, 'net', pricing.profiles)
      if (skipped) {
        for (const q of eligible) if (held.has(q.symbol)) skipped.add(q.symbol)
        row.candidateCount = eligible.length
        row.skippedSymbols = [...skipped].map(symbol => ({ symbol, reason: '仓位' }))
      }
      const best = ranked[0]
      if (!best || best.estimate.reason) {
        if (skipped) fail(!best ? '本轮没有行情有效且费率达标的合约。'
          : '本轮没有可估算净利润的合约。' + [...new Set(ranked.map(x => x.estimate.reason))].join('、'))
        return
      }
      if (skipped || best.row.symbol === row.symbol) {
        row.expectation = { symbol: best.row.symbol, rate: best.row.rate, ...best.estimate }
      }
      if (!(best.estimate.net > 0)) {
        if (skipped) fail('本轮最高预期净利润不大于 0，跳过开仓。')
        return
      }
      return best.row
    }
    for (const quote of quotes) {
      if (!held?.has(quote.symbol)) return quote
      if (skipped && meetsFundingMinimum(quote.rate, row.minimumPercent)) {
        skipped.add(quote.symbol)
      }
    }
  }

  function quoteFor(row, held, pricing) {
    const at = now()
    const quote = checkRate(row, funding.binanceQuote(row.symbol), at)
    if (row.automatic && firstCandidate(row, at, held, undefined, pricing)?.symbol !== row.symbol) {
      fail(pricing ? '预期净利润不再为正或排名第一的合约已变化，跳过开仓。' : '本轮可选合约中绝对费率最高的标的已变化，跳过开仓。')
    }
    return quote
  }

  function selectedQuote(symbol, scheduledAt) {
    if (!isUsdtSymbol(symbol)) fail('请指定持续执行的 USDT 合约。')
    const quote = funding.binanceQuote(symbol)
    if (!freshQuote(symbol, quote, now())) fail('所选合约行情已过期，请等待行情更新。')
    if (scheduledAt !== undefined && scheduledAt !== quote.nextFundingTime) fail('所选合约的结算时间已变化，请重新预览。')
    return quote
  }

  function editable(owner, edit, maxLossUsdt) {
    const task = typeof edit?.id === 'string' && db().read(owner, edit.id)
    if (!task?.continuous || !task.seriesId || task.state !== 'waiting' || task.version !== edit.version) {
      fail('持续任务已停止或发生变化，请重新打开编辑。')
    }
    if ((task.symbol || task.selection === 'auto') && !task.awaitingNext && task.openAt <= now() + prepareMs) {
      fail('当轮已进入开仓检查，请稍后编辑后续轮次。')
    }
    const loss = db().limit.status(task)
    if (loss.reached || (loss.netUsdt != null && loss.netUsdt <= -maxLossUsdt)) {
      fail('累计净亏损已达到原上限或拟设置的上限，请核对任务。')
    }
    return task
  }

  async function preview(input, user, token) {
    checkReady()
    if (db().needsReview(user.id)) fail('请先核对之前的实盘订单。')
    if (!['auto', 'manual', 'continuous'].includes(input.mode)) fail('请选择实盘选币方式。')
    const continuous = input.mode === 'continuous'
    if (input.selection !== undefined && (!continuous || !['fixed', 'auto'].includes(input.selection))) {
      fail('请选择持续任务的选币方式。')
    }
    const automatic = input.mode === 'auto' || input.selection === 'auto'
    if (input.rankBy !== undefined && (!automatic || !['profit', 'rate'].includes(input.rankBy))) {
      fail('请选择有效的自动选币排序方式。')
    }
    if (continuous && automatic && (input.symbol != null || input.scheduledAt != null || input.side != null)) {
      fail('自动切换按每个整点选币，不能指定合约、结算时间或方向。')
    }
    if (!continuous && input.edit != null) fail('只有持续任务可以编辑。')
    const rounds = continuous ? null : automatic ? input.rounds : 1
    if (continuous && input.rounds != null) fail('持续执行不设置轮数。')
    if (!continuous && (!Number.isInteger(rounds) || rounds < 1 || rounds > 24)) fail('实盘计划须为 1 至 24 个整点。')
    const config = settings(input)
    if (input.orderChannel !== undefined && !['ws', 'rest'].includes(input.orderChannel)) fail('请选择有效的下单通道。')
    config.orderChannel = input.orderChannel ?? 'ws'
    if (continuous || input.maxLossUsdt != null) {
      if ((!automatic && !continuous) || !Number.isFinite(input.maxLossUsdt) || input.maxLossUsdt < 0.00000001) {
        fail('请填写有效的累计净亏损上限，最小 0.00000001 USDT。')
      }
      config.maxLossUsdt = input.maxLossUsdt
    }
    if ((continuous || rounds > 1) && config.openBeforeMs + config.closeAfterMs + prepareMs >= hour) {
      fail('开平仓时段与下一轮开仓检查重叠，请缩短持仓时间。')
    }
    const earliest = now() + prepareMs + config.openBeforeMs
    const edit = input.edit != null ? editable(user.id, input.edit, config.maxLossUsdt) : null
    const selected = continuous && !automatic ? selectedQuote(input.symbol, input.scheduledAt) : null
    const first = automatic ? hourAtOrAfter(earliest + 5000) : selected?.nextFundingTime ?? input.scheduledAt
    if (!Number.isSafeInteger(first) || first % hour || first <= earliest) fail('开仓前需留出 10 秒做实盘检查。')
    const plan = { ...config, automatic, continuous, rounds, ...schedule(config, first), lastAt: continuous ? null : first + (rounds - 1) * hour }
    // 旧任务的规则随原确认记录保留。新建自动计划默认按预期净利润，修改须经过预览与确认。
    plan.rankBy = automatic ? input.rankBy ?? (edit?.automatic ? edit.rankBy ?? 'rate' : 'profit') : undefined
    if (continuous) {
      plan.selection = input.selection ?? 'fixed'
      plan.symbol = selected?.symbol // Clear a previous fixed symbol when editing to automatic selection.
      if (edit && first <= (edit.lastScheduledAt ?? 0)) fail('该任务已处理本次结算，请等待下次结算时间更新。')
    } else if (!automatic) {
      if (!isUsdtSymbol(input.symbol) || !['LONG', 'SHORT'].includes(input.side)) fail('合约或方向无效。')
      Object.assign(plan, { symbol: input.symbol, side: input.side })
      const quote = quoteFor(plan)
      const checks = await exchangeFor(env, user).inspect(plan)
      Object.assign(plan, { rate: quote.rate, positionSide: checks.positionSide,
        estimatedQuantity: fundingOrderSize(checks.notional, quote.markPrice, checks.rules) })
    }
    verify(user)
    const expiresAt = Math.min(now() + 60000, plan.openAt - prepareMs)
    if (expiresAt <= now()) fail('本轮准备时间不足。')
    const challenge = randomUUID()
    const target = edit ? { id: edit.id, version: edit.version } : undefined
    previews.set(user.id, { plan, edit: target, expiresAt, challenge, token, apiKey: user.apiKey })
    return { ...plan, expiresAt, challenge, uid: user.uid, ...(selected && { rate: selected.rate }),
      ...(edit && { editing: true, previousSymbol: edit.symbol, previousSelection: edit.selection }) }
  }

  function confirm(input, user, token) {
    checkReady()
    const saved = previews.get(user.id)
    if (!saved || saved.expiresAt <= now() || input.challenge !== saved.challenge || input.confirmLive !== true
      || saved.plan.continuous !== (input.confirmContinuous === true)
      || saved.token !== token || saved.apiKey !== user.apiKey || saved.plan.openAt <= now() + prepareMs) {
      fail('实盘确认缺失、过期或账户已变化，请重新预览。')
    }
    previews.delete(user.id)
    verify(user)
    if (db().needsReview(user.id)) fail('存在待核对的实盘订单。')
    const p = saved.plan
    const confirmedAt = now()
    if (p.continuous) {
      if (!p.automatic) selectedQuote(p.symbol, p.scheduledAt)
      if (saved.edit) {
        const task = editable(user.id, saved.edit, p.maxLossUsdt)
        db().save(task, { ...p, task: true, awaitingNext: false, updatedAt: confirmedAt })
      } else {
        const id = randomUUID()
        db().add([{ ...p, task: true, id, seriesId: id, owner: user.id, version: 0, confirmedAt, state: 'waiting', roundCount: 0 }])
      }
      funding.start()
      return
    }
    if (!p.automatic) quoteFor(p)
    if (p.maxLossUsdt) p.seriesId = randomUUID()
    db().add(Array.from({ length: p.rounds ?? 1 }, (_, i) =>
      waitingRound(p, user.id, confirmedAt, p.scheduledAt + i * hour)))
    funding.start()
  }

  async function waitUntil(target) {
    while (target > now()) await timers.setTimeout(Math.min(500, target - now()), undefined, { signal: shutdown.signal })
  }

  const pnl = createFundingLivePnl({ store: () => db().pnl, now, openSocket: env.openMarkStream })
  function save(row, fields, task) {
    if (fields.state === 'closed' && (row.entryTiming || row.exitTiming)) fields.timingCheckAt = now() + 5000
    if (task && row.state === 'waiting') {
      // Advance the task and journal this round atomically. After downtime
      // jump to the next available window instead of replaying missed hours.
      const next = task.selection === 'auto'
        ? schedule(task, Math.max(row.scheduledAt + hour, hourAtOrAfter(now() + task.openBeforeMs - sendWindow)))
        : { awaitingNext: true }
      db().save(task, { ...next, lastScheduledAt: row.scheduledAt, roundCount: row.roundNumber }, { ...row, ...fields })
      Object.assign(row, fields)
    } else db().save(row, fields)
    pnl.observe(row)
  }

  function syncTask(task, at) {
    // Only an explicit selection enables rotation. Old unbound tasks may
    // already have automatic=true and must remain paused until confirmed.
    if (task.selection === 'auto') return true
    if (!task.symbol) return false
    const quote = funding.binanceQuote(task.symbol)
    if (freshQuote(task.symbol, quote, at) && quote.nextFundingTime > (task.lastScheduledAt ?? 0)
      && quote.nextFundingTime !== task.scheduledAt && (task.awaitingNext || at < task.openAt - prepareMs)) {
      db().save(task, { ...schedule(task, quote.nextFundingTime), awaitingNext: false })
    }
    return !task.awaitingNext
  }
  const execution = createFundingExecution({ save, now, verify, waitUntil, signal: shutdown.signal })

  // 两条连接分别验证。短持仓在开仓检查时就预热平仓连接，长持仓在临近平仓时重新验证。
  function warmOrders(row, at) {
    if (!row.symbol || !['preparing', 'opening', 'open'].includes(row.state)) return
    if (row.state === 'preparing' && at < row.openAt - 1000) {
      if (row.orderChannel === 'ws') env.fundingOrderWs?.warm(row.symbol)
      env.fundingOrderRest?.warm(row.openAt)
    }
    if (at >= row.closeAt - 15000 && at < row.closeAt - 1000) {
      if (row.orderChannel === 'ws') env.fundingExitWs?.warm(row.symbol)
      if (row.state !== 'preparing') env.fundingOrderRest?.warm(row.closeAt)
    }
  }

  // 下单结果通常只有 updateTime。整轮确认空仓后再查 time，禁止此查询触发交易或修改成交回执。
  let timingRead
  let nextTimingRead = 0
  async function fillOrderTimes(at) {
    const row = db().timingDue(at)
    if (!row) return
    const user = getTradingUserById(env, row.owner)
    if (!available(user) || user.id !== row.owner) return
    const exchange = exchangeFor(env, user)
    const orders = [
      { trace: row.entryTiming, id: row.entry?.orderId, opening: true },
      { trace: row.exitTiming, id: row.exit?.orderId, closeId: row.closeId },
      ...(row.closeIssues ?? []).map(i => ({ trace: i.timing, id: i.orderId, closeId: i.clientOrderId })),
    ]
    let retryMs = 0
    for (const { trace, id, opening, closeId } of orders) {
      if (shutdown.signal.aborted || running.size) return
      if (!trace || trace.createdAt || !id) continue
      try {
        trace.createdAt = await exchange.creationTime({ ...row, closeId }, !!opening, id)
      } catch (error) {
        retryMs = 30000
        if (error?.status === 418 || error?.status === 429) {
          retryMs = Math.max(60000, (Number(error.headers?.['Retry-After']) || 0) * 1000)
          nextTimingRead = now() + retryMs
          break
        }
      }
    }
    if (shutdown.signal.aborted) return
    verify(user)
    const timingChecks = (row.timingChecks ?? 0) + 1
    db().save(row, { timingChecks, timingCheckAt: retryMs && timingChecks < 3 ? now() + retryMs : undefined })
  }

  // Normally the hourly account ledger supplies funding income. A service
  // restart can miss that read, so reconcile it away from order deadlines.
  let nextLimitCheck = 0
  let nextIncomeRead = 0
  let incomeRead
  function refreshLimits(rows) {
    const at = now()
    if (running.size || at < nextLimitCheck || rows.some(r => r.state !== 'waiting' || (!r.awaitingNext && r.openAt - at < 30000))) return
    nextLimitCheck = at + 2000
    if (!timingRead && at >= nextTimingRead && clock()) {
      nextTimingRead = at + 5000
      timingRead = fillOrderTimes(at).catch(() => {
        // 计时补录失败只保留缺失标记，不改变交易状态。
        nextTimingRead = now() + 60000
      }).finally(() => { timingRead = undefined })
    }
    const seen = new Set()
    for (const row of rows) {
      if (!row.maxLossUsdt || seen.has(row.seriesId)) continue
      seen.add(row.seriesId)
      const result = db().limit.status(row)
      if (result.reached) {
        db().limit.stop(row, result)
        continue
      }
      if (!result.missingIncomeId || incomeRead || at < nextIncomeRead || !clock()) continue
      const past = db().read(row.owner, result.missingIncomeId)
      const user = getTradingUserById(env, row.owner)
      if (!past?.entrySentAt || at < past.scheduledAt + 90000 || !available(user) || user.id !== row.owner) continue
      nextIncomeRead = at + 60000
      incomeRead = exchangeFor(env, user).income(past).then(entries => {
        verify(user)
        db().recordIncome(user.id, past.scheduledAt, entries, now())
      }).catch(error => {
        const delay = Number(error?.headers?.['Retry-After']) * 1000
        nextIncomeRead = now() + Math.max(60000, delay || 0)
      }).finally(() => { incomeRead = undefined })
    }
  }

  async function run(row, user, task) {
    const exchange = exchangeFor(env, user)
    if (row.state === 'preparing') {
      save(row, { state: 'skipped', reason: '准备期间服务中断，未补开仓。' })
      return
    }
    if (row.state === 'waiting') {
      const trace = { startedAt: now() }
      const checkLimit = () => {
        if (!row.continuous && row.maxLossUsdt == null) return true
        const result = db().limit.status(row)
        if (result.pending) fail(result.pending + '，跳过本轮开仓。')
        if (!result.reached) return true
        const reason = db().limit.stop(row, result)
        // The SQL update already cancelled a waiting row. A late bill can
        // also arrive during preflight, when this row must be skipped.
        if (row.state === 'waiting') return false
        fail(reason)
      }
      const rotating = isFundingRotation(row)
      const byProfit = row.automatic && row.rankBy === 'profit'
      let pricing
      let held
      const skipped = new Set()
      const ready = () => {
        verify(user)
        checkReady()
        if (db().occupied(user.id, row.id)) fail('其他实盘计划尚未结束或有待核对的订单。')
        if (row.state === 'preparing') checkLimit()
        if (now() > row.openAt + sendWindow) fail('已错过开仓窗口。')
      }
      const guard = () => {
        ready()
        return quoteFor(row, held, pricing)
      }
      const pick = () => {
        const winner = firstCandidate(row, now(), held, skipped, pricing)
        if (skipped.size) row.skippedSymbols = [...skipped].map(symbol => ({ symbol, reason: '仓位' }))
        if (skipped.size && (!winner || !meetsFundingMinimum(winner.rate, row.minimumPercent))) {
          fail('本轮达到费率门槛的合约均已有仓位。')
        }
        if (!winner || !isUsdtSymbol(winner.symbol)) fail('本轮无可用的币安 USDT 永续合约。')
        if (!meetsFundingMinimum(winner.rate, row.minimumPercent)) fail('本轮最高绝对费率未达门槛。')
        return winner
      }
      const enter = async () => {
        if (row.automatic) {
          const winner = pick()
          row.symbol = winner.symbol
          row.side = winner.rate < 0 ? 'LONG' : 'SHORT'
          row.rate = winner.rate
        }
        guard()
        save(row, { state: 'preparing', entryTiming: trace }, task)
        warmOrders(row, now())
        if (row.automatic || row.continuous) {
          save(row, { positionSide: await exchange.positionSide(row) })
        }
        return exchange.enter(row, {
          trace, wait: waitUntil, guard,
          sized(sizing) {
            if (byProfit && sizing.leverage !== row.expectation?.leverage) fail('复核时账户杠杆档位变化，跳过开仓。')
            save(row, sizing)
          },
          sending(quantity, entryChannel) {
            const quote = guard()
            if (byProfit && row.expectation?.quantity !== quantity) fail('复核时可开数量变化，跳过开仓。')
            if (now() < row.openAt || !isPositiveDecimal(quantity)) fail('开仓时刻或数量异常。')
            save(row, { state: 'opening', entrySentAt: now(), entryChannel, entryRate: quote.rate, quantity })
            trace.journaledAt = now()
          },
        })
      }
      try {
        if (!checkLimit()) return
        if (now() > row.openAt + sendWindow) fail('已错过开仓窗口。')
        if (row.continuous && !row.automatic) {
          const quote = selectedQuote(row.symbol, row.scheduledAt)
          if (!meetsFundingMinimum(quote.rate, row.minimumPercent)) fail(row.symbol + ' 本轮绝对费率未达门槛，跳过本轮。')
          row.side = quote.rate < 0 ? 'LONG' : 'SHORT'
          row.rate = quote.rate
        } else if (rotating || byProfit) {
          ready()
          const preliminary = pick() // 费率未达标时无需读取账户档位。
          // Journal before the first await so the next timer tick cannot
          // start a duplicate round while the account snapshot is in flight.
          save(row, { state: 'preparing' }, task)
          if (byProfit) {
            warmOrders({ ...row, symbol: preliminary.symbol }, now())
            const profiles = profilesFor(row.owner, now())
            const snapshot = await exchange.profitLimits()
            held = new Set(snapshot.held)
            pricing = { profiles, limits: new Map(snapshot.limits.map(item => [item.symbol, item])) }
          } else held = await exchange.heldSymbols()
        }
        const { leverage, margin, notional } = row
        for (;;) {
          try {
            const receipt = await enter()
            execution.receipt(row, receipt)
            break
          } catch (error) {
            // Only a confirmed position before submission may trigger reselection.
            // Never reuse a reserved ID or another contract's computed size.
            if (!held || !(error instanceof FundingPositionExists) || !error.definite
              || row.state !== 'preparing' || row.entrySentAt != null) throw error
            held.add(row.symbol)
            skipped.add(row.symbol)
            Object.assign(row, { openId: randomUUID(), positionSide: undefined, leverage, margin, notional })
          }
        }
      } catch (error) {
        if (shutdown.signal.aborted) return
        if (error.code === 'PLAN_CHANGED') return
        if (row.state === 'opening') execution.uncertain(row, error)
        else save(row, { state: 'skipped', reason: reason(error) }, task)
        return
      }
      if (row.state !== 'open') return
    }
    await execution.progress(row, user, exchange)
  }

  function tick() {
    if (shutdown.signal.aborted) return
    try {
      for (const [key, saved] of previews) if (saved.expiresAt <= now()) previews.delete(key)
      const rows = db().active()
      for (const current of rows) {
        pnl.observe(current)
        funding.start()
        const at = now()
        const task = current.continuous && current.state === 'waiting' ? current : undefined
        if (task && (!syncTask(task, at) || at < task.openAt - prepareMs)) continue
        const row = task ? taskRound(task) : current
        warmOrders(row, at)
        if (running.has(row.id) || at < (row.retryAt ?? 0)
          || (row.state === 'waiting' && at < row.openAt - prepareMs)
          || (row.state === 'open' && at < row.closeAt - 800)) continue
        const user = getTradingUserById(env, row.owner)
        if (!available(user) || user.id !== row.owner) {
          if (row.state === 'waiting' || row.state === 'preparing') {
            if (at > row.openAt) save(row, { state: 'skipped', reason: '原账户未连接，未开仓。' }, task)
          } else {
            db().save(row, { reason: '原账户未连接，等待恢复并继续核对订单和持仓。', retryAt: at + 1000 })
          }
          continue
        }
        const job = run(row, user, task).catch(error => {
          if (error.code !== 'PLAN_CHANGED') storageError = true
        }).finally(() => running.delete(row.id))
        running.set(row.id, job)
      }
      refreshLimits(rows)
    } catch { storageError = true }
  }

  // Match an independent exit only after flatness was confirmed. Do not
  // put a history request on the execution path or poll it on every refresh.
  const matchAfter = new Map()
  async function checkOtherExit(row, user) {
    if (!canMatchExit(row, now()) || row.pnl?.externalExit || (matchAfter.get(row.id) ?? 0) > now()) return
    matchAfter.set(row.id, now() + 60000)
    try {
      const match = await exchangeFor(env, user).matchedExit(row)
      if (!match || shutdown.signal.aborted) return
      verify(user)
      db().pnl.recordMatchedExit(row, match)
      matchAfter.delete(row.id)
    } catch { /* Leave the unverified exit visible for a later reconciliation. */ }
  }

  async function handle(request) {
    try {
      const user = await getTradingUser(request, env)
      if (!available(user)) throw new ApiError(403, 'NO_FUTURES', '需要已验证的币安合约账户。')
      if (shutdown.signal.aborted) fail('服务正在关闭。')
      const search = new URL(request.url).searchParams
      if (request.method === 'GET' && search.has('profitLimits')) {
        // 避免页面试算与临近开平仓的请求争用连接。
        if (running.size || db().history(user.id).some(row => row.state === 'waiting' && row.openAt - now() < 30000)) {
          fail('实盘正在准备或执行，请在本轮结束后刷新试算。')
        }
        const snapshot = await exchangeFor(env, user).profitLimits()
        verify(user)
        const checkedAt = now()
        return jsonResponse({ checkedAt, ...snapshot, profiles: profilesFor(user.id, checkedAt) })
      }
      if (request.method === 'GET' && search.has('occupied')) {
        const held = await exchangeFor(env, user).heldSymbols()
        verify(user)
        return jsonResponse({ checkedAt: now(), symbols: [...held].filter(isUsdtSymbol).map(symbol => ({ symbol, reason: '仓位' })) })
      }
      if (request.method === 'GET' && search.has('pnl')) {
        const id = search.get('pnl')
        const page = db().detail(user.id, id, search.get('before'))
        if (page.settlement.exit && !page.settlement.continuation.length) {
          page.settlement.canEstimate = !!db().review.get(user.id, now() - 30 * 24 * hour, id)
        }
        return jsonResponse({ ...page, serverNow: now() })
      }
      if (request.method === 'GET' && search.has('review')) {
        const report = db().review.list(user.id, now() - 30 * 24 * hour, search.get('series'), search.get('symbol'))
        for (const row of report.rows) row.archive = archive.cached(row.id)
        return jsonResponse(report)
      }
      if (request.method === 'GET' && (search.has('entryWindow') || search.has('exitWindow'))) {
        const afterExit = search.has('exitWindow')
        const row = db().review.get(user.id, now() - 30 * 24 * hour, search.get(afterExit ? 'exitWindow' : 'entryWindow'))
        return jsonResponse(await archive.load(row, afterExit))
      }
      if (request.method === 'POST') {
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') fail('请使用 JSON 提交。')
        const input = await request.json().catch(() => null)
        if (input?.environment !== 'live') fail('需要明确的实盘环境。')
        verify(user)
        if (input.action === 'preview') return jsonResponse(await preview(input, user, sessionToken(request)))
        if (input.action === 'confirm') confirm(input, user, sessionToken(request))
        else if (input.action === 'stopContinuous') {
          if (typeof input.seriesId !== 'string' || !input.seriesId || !db().stopContinuous(user.id, input.seriesId)) {
            fail('该持续计划已停止或已变化，请刷新实盘记录。')
          }
        } else if (input.action === 'cancel' || input.action === 'stopAuto') {
          const all = input.action === 'stopAuto'
          if (!db().cancel(user.id, all ? '' : String(input.id), all)) fail('仅能取消尚未进入准备阶段的计划。')
        } else if (input.action === 'income') {
          const row = db().read(user.id, String(input.id))
          if (!row?.entrySentAt || now() < row.scheduledAt + 60000) fail('仅可核对结算一分钟后的实盘账单。')
          const entries = await exchangeFor(env, user).income(row)
          verify(user)
          db().recordIncome(user.id, row.scheduledAt, entries, now())
        } else if (input.action === 'resolve') {
          const row = db().read(user.id, String(input.id))
          if (row?.state !== 'review' || input.confirmFlat !== true) fail('请核对订单和仓位。')
          await exchangeFor(env, user).flat(row, { review: true })
          db().save(row, { state: 'resolved', reason: isFundingRotation(row)
            ? '已人工核对，币安确认当前无仓位和本轮挂单。' : '已人工核对，币安确认当前无仓位和挂单。' })
        } else fail('不支持该操作。')
      } else if (request.method !== 'GET') return jsonResponse({ message: '请求方法无效。' }, 405)
      const limits = new Map()
      const rows = db().history(user.id).map(row => {
        if (row.maxLossUsdt && row.state === 'waiting') {
          if (!limits.has(row.seriesId)) limits.set(row.seriesId, db().limit.status(row))
          row.limit = limits.get(row.seriesId)
        }
        if (row.entry) row.pnl = db().pnl.report(row)
        return row
      })
      if (request.method === 'GET' && !running.size && !rows.some(r => r.state === 'waiting' && r.openAt - now() < 30000)) {
        const row = rows.find(r => canMatchExit(r, now()) && !r.pnl?.externalExit && !(matchAfter.get(r.id) > now()))
        if (row) void checkOtherExit(row, user)
      }
      const orderConnections = { entry: env.fundingOrderWs?.orderStatus(), exit: env.fundingExitWs?.orderStatus() }
      return jsonResponse({ rows, storageError, uid: user.uid, clock: env.clocks.binance.status(), orderConnections })
    } catch (error) { return apiErrorResponse(error) }
  }

  const timer = setInterval(tick, 250)
  timer.unref()
  return { handle, close() {
    clearInterval(timer)
    previews.clear()
    shutdown.abort()
    pnl.close()
    return Promise.allSettled([...running.values(), incomeRead, timingRead])
  } }
}
