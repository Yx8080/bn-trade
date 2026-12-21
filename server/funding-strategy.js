import { meetsAutomaticMinimum } from '../shared/funding-simulation.js'
import { fundingBookFill } from './funding-simulation-book.js'
import { median } from './funding-timing.js'

// The benchmark keeps sampling even if the strategy abstains. Otherwise a
// rejected contract could never collect the evidence needed for reassessment.
export function fundingSignal(plan, history, book) {
  const previous = history.filter(row => row.automatic && row.state === 'closed'
    && row.scheduledAt < plan.openAt && row.exit.time < plan.openAt
    && row.result?.withFunding != null && row.result.fundingAt < plan.openAt
    && row.symbol === plan.symbol && row.side === plan.side && row.notional === plan.notional
    && row.openBeforeMs === plan.openBeforeMs && row.closeAfterMs === plan.closeAfterMs
    && row.feePercent === plan.feePercent && row.slippagePercent === plan.slippagePercent
    && meetsAutomaticMinimum(row.entryRate, plan.minimumPercent))
  const sorted = field => previous.map(row => row.result[field] / Number(row.entry.value)).sort((a, b) => a - b)
  const net = sorted('withFunding')
  const count = net.length
  const typical = median(net)
  const average = count ? net.reduce((a, b) => a + b, 0) / count : null
  const rate = Math.abs(plan.entryRate ?? plan.rate)
  const margin = count ? rate + median(sorted('withoutFunding')) : null
  const result = (action, reason) => ({ action, reason, count, typical, average, margin })
  if (book) {
    // Consume the opposite depth for the actual size at entry. This is a
    // contemporaneous cost check, never a look ahead to the closing book.
    let close
    try { close = fundingBookFill(book, { ...plan, state: 'open' }) }
    catch { return result('skip', '入场时反向 20 档深度不足') }
    const entry = Number(plan.entry.value), exit = Number(close.value)
    const spread = (entry - exit) * (plan.side === 'LONG' ? 1 : -1)
    const costs = (entry + exit) * (plan.feePercent + plan.slippagePercent) / 100
    if (rate * entry <= spread + costs) return result('skip', '估算资金费不足以覆盖当前盘口价差、手续费和滑点')
  } else if (rate <= (plan.feePercent + plan.slippagePercent) * 2 / 100) {
    return result('skip', '估算资金费不足以覆盖手续费和滑点')
  }
  if (count < 5) return result('watch', '同合约同方向的可比记录不足 5 笔')
  if (average <= 0 || typical <= 0) return result('skip', '即使全收资金费，历史净收益率的均值或中位数仍不为正')
  if (margin <= 0) return result('skip', '当前费率不足以覆盖历史价差与成本中位数')
  return result('candidate', '历史净收益率均值和中位数均为正，当前费率覆盖历史成本中位数')
}
