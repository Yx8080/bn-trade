import { randomUUID } from 'node:crypto'
import { ApiError, isPositiveDecimal } from '../worker/trading.js'
import { decimal, units } from '../worker/futures-sizing.js'
import { terminalOrder } from './platform-store.js'

function delayFor(failures, error) {
  const backoff = failures === 1 ? 0 : Math.min(5000, 250 * 2 ** Math.min(5, failures - 2))
  const retryAfter = Number(error?.headers?.['Retry-After'])
  const restricted = error?.status === 429 || error?.status === 418
  return Math.max(backoff, retryAfter > 0 ? retryAfter * 1000 : restricted ? 60000 : 0)
}

const errorText = error => error instanceof ApiError ? error.message : '暂时无法确认币安响应。'
const pending = row => row.state === 'opening' || row.state === 'closing'

// A single entry intent owns a sequence of strictly reducing exits. Every
// submitted exit is journaled before I/O. Until it is reconciled its client
// ID stays fixed, including across restarts.
export function createFundingExecution({ save, now, verify, waitUntil, signal }) {
  const review = (row, reason) => save(row, { state: 'review', reason })
  const openFailed = (row, reason) => save(row, { state: 'failed', reason: '开仓失败，未补单。' + reason, retryAt: null })

  function retry(row, reason, error, fields = {}) {
    const retries = (row.retries ?? 0) + 1
    const sent = row.state === 'closing'
    const issue = { at: now(), reason, ...(sent && { clientOrderId: row.closeId, channel: row.exitChannel }),
      ...(sent && row.exitTiming && { timing: row.exitTiming }),
      ...(fields.exit && { orderId: fields.exit.orderId, executedQty: fields.exit.executedQty }) }
    save(row, { state: 'retrying', reason, retries, retryAt: now() + delayFor(retries, error),
      closeIssues: [...(row.closeIssues ?? []).slice(-9), issue], ...fields })
  }

  function receipt(row, result) {
    const opening = row.state === 'opening'
    if (result.clientOrderId !== (opening ? row.openId : row.closeId) || result.symbol !== row.symbol
      || result.side !== ((row.side === 'LONG') === opening ? 'BUY' : 'SELL') || result.type !== 'MARKET') {
      return review(row, '订单回执与计划不符，请立即核对币安持仓。')
    }
    const trace = opening ? row.entryTiming : row.exitTiming
    if (trace && result.createdAt) trace.createdAt = result.createdAt
    if (!terminalOrder(result.status)) {
      save(row, { retryAt: now() + 250, seenOrder: true, missing: 0, reason: '订单尚未结束，正在查询原单。' })
      return
    }
    const zero = /^0(\.0+)?$/.test(result.executedQty)
    if (!isPositiveDecimal(result.executedQty) && (!zero || result.status === 'FILLED')) {
      return review(row, '成交数量异常，请立即核对持仓。')
    }
    const filled = units(result.executedQty)
    const requested = units(opening ? row.quantity : row.remainingQty ?? row.entry.executedQty)
    if (filled > requested) return review(row, '成交数量超过计划数量，请立即核对持仓。')
    if (trace && result.exchangeAt) trace.exchangeAt = result.exchangeAt
    if (opening) {
      if (!filled) return openFailed(row, '币安返回 ' + result.status + '，未成交。')
      save(row, { state: 'open', entry: result, entryAckAt: now(), remainingQty: result.executedQty,
        reason: null, retryAt: null, missing: 0, seenOrder: false })
      return
    }
    const remainingQty = decimal(requested - filled)
    const fields = { exit: result, exitAckAt: now(), remainingQty }
    if (filled < requested) {
      return retry(row, '平仓单 ' + result.status + '，剩余 ' + remainingQty + '，将按未成交数量重试。', null, fields)
    }
    save(row, { ...fields, state: 'verifying', retryAt: null, reason: null })
  }

  function uncertain(row, error) {
    const trace = row.state === 'opening' ? row.entryTiming : row.exitTiming
    if (trace) trace.failedAt = now()
    if (error?.definite) {
      if (row.state === 'opening') openFailed(row, errorText(error))
      else retry(row, '平仓被拒，正在重试。' + errorText(error), error)
      return
    }
    const leg = row.state === 'opening' ? '开仓' : '平仓'
    save(row, { reason: leg + '回执待核对，按原客户订单号查询。', retryAt: now() + 250 })
  }

  async function reconcile(row, exchange) {
    const opening = row.state === 'opening'
    const since = opening ? row.entrySentAt : row.exitSentAt
    const trace = opening ? row.entryTiming : row.exitTiming
    if (trace) {
      trace.lookupAt ??= now()
      trace.lookups = (trace.lookups ?? 0) + 1
    }
    let result
    try {
      result = await exchange.lookup(row, opening)
      if (trace) trace.lookupDoneAt = now()
    } catch (error) {
      if (signal.aborted) return
      const elapsed = now() - since
      // A timeout is not a rejection. A missing-order lookup can also be
      // transient. Wait beyond the 5s signing window and require two fresh
      // negative lookups plus account evidence before retiring this ID.
      const missing = !row.seenOrder && error.code === '-2013' && elapsed > 6000 ? (row.missing ?? 0) + 1 : 0
      if (missing >= 2) {
        let status
        try { status = await exchange.missingOrder(row) } catch (cause) { error = cause }
        if (status === 'flat') {
          if (opening) return openFailed(row, '未查到开仓单，已确认当前空仓。')
          return save(row, { state: 'closed', remainingQty: '0', flatAt: now(), reason: '未查到平仓回执，已核实空仓且无本轮挂单。' })
        }
        if (!opening && status === 'changed') return review(row, '平仓回执不明，当前仓位与本计划不一致，请立即核对币安持仓。')
        if (!opening && status === 'held') return retry(row, '原平仓单未找到，已核实剩余仓位，正在重试。')
      }
      save(row, { missing, reason: '订单结果待核对，正在查询原订单，请留意币安持仓。',
        retryAt: now() + Math.max(elapsed < 2000 ? 250 : elapsed < 30000 ? 1000 : 5000, delayFor(1, error)) })
      return
    }
    receipt(row, result)
  }

  async function checkFlat(row, exchange) {
    if (row.exitTiming) row.exitTiming.verifyAt ??= now()
    let flat = false, failure
    try { flat = await exchange.isFlat(row.symbol) }
    catch (error) { failure = error }
    if (flat) {
      save(row, { state: 'closed', flatAt: now(), retryAt: null, reason: null })
      return
    }
    // A full fill followed by a stale position snapshot cannot authorize
    // another close. Poll for flatness without submitting a second order.
    const checks = (row.checks ?? 0) + 1
    save(row, { checks, retryAt: now() + delayFor(checks + 1, failure),
      reason: '平仓已回报全部成交，等待币安确认空仓，请核对持仓。' })
  }

  async function closeOnce(row, user, exchange) {
    let result
    const trace = { startedAt: now() }
    try {
      verify(user)
      const closeId = row.state === 'retrying' ? randomUUID() : row.closeId
      result = await exchange.exit({ ...row, closeId }, {
        trace, wait: waitUntil, sending(exitChannel) {
          verify(user)
          if (now() < row.closeAt) throw new ApiError(409, 'EARLY_CLOSE', '尚未到平仓时间。')
          save(row, { state: 'closing', closeId, exitForOrderId: row.entry.orderId, exitSentAt: now(), exitChannel, exitTiming: trace,
            attempts: (row.attempts ?? 0) + 1,
            retryAt: null, seenOrder: false, missing: 0, exit: null, exitAckAt: null })
          trace.journaledAt = now()
        },
      })
    } catch (error) {
      if (signal.aborted || error.code === 'PLAN_CHANGED') return
      if (row.state !== 'closing') return retry(row, '本次平仓单未发出，正在重试。' + errorText(error), error)
      uncertain(row, error)
      if (row.state !== 'retrying' || error.status === 429 || error.status === 418) return
    }
    if (result) receipt(row, result)
    // Confirmed failures get their first retry without an account read.
    // Only after repeated rejections can an independent exit leave us flat.
    if (row.state === 'retrying' && row.attempts >= 2 && now() - row.entryAckAt >= 5000
      && (!result || units(result.executedQty) === 0n)) {
      let status
      try { status = await exchange.missingOrder(row) } catch { return }
      if (signal.aborted) return
      if (status === 'flat') {
        save(row, { state: 'closed', remainingQty: '0', flatAt: now(), retryAt: null,
          reason: '平仓单未确认成交，已核实当前空仓，停止重试。' })
      } else if (status === 'changed') {
        review(row, '连续平仓失败，当前仓位与本计划不一致，请立即核对币安持仓。')
      }
    }
  }

  async function progress(row, user, exchange) {
    if (pending(row)) await reconcile(row, exchange)
    if (signal.aborted) return
    // First confirmed failure retries immediately. Subsequent failures
    // back off in the persistent scheduler, without a deadline or attempt cap.
    for (let i = 0; i < 2 && !signal.aborted; i++) {
      if (!['open', 'retrying'].includes(row.state) || now() < row.closeAt - 800 || now() < (row.retryAt ?? 0)) break
      await closeOnce(row, user, exchange)
    }
    if (row.state === 'verifying' && !signal.aborted) await checkFlat(row, exchange)
  }

  return { receipt, uncertain, progress }
}
