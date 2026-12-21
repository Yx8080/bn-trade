// 用本机已核账的真实成交逐轮回放。旧记录没有完整候选集，只验证原币能否通过新规则。
import { DatabaseSync } from 'node:sqlite'
import Decimal from 'decimal.js'
import { createFundingPnlStore } from '../server/funding-pnl-store.js'
import { reviewRound } from '../server/funding-review.js'
import { expectedFundingProfit, fundingProfiles } from '../shared/funding-expectation.js'
import { meetsFundingMinimum, simulationSizing } from '../shared/funding-simulation.js'

const db = new DatabaseSync('.trade-data/orders.sqlite', { readOnly: true, timeout: 1500 })
const pnl = createFundingPnlStore(db)
const owners = db.prepare("SELECT DISTINCT owner FROM funding_live_plans WHERE state='closed'").all()
if (owners.length !== 1) throw Error('需要且仅能选择一个实盘账户回放，不能合并多个账户。')
const records = db.prepare(`SELECT p.payload,i.entries,i.checked_at FROM funding_live_plans p
  LEFT JOIN funding_live_income i ON p.id=i.plan_id WHERE p.owner=? AND p.state='closed'
  ORDER BY p.scheduled_at`).all(owners[0].owner)
const samples = []
const ledger = []
for (const record of records) {
  const plan = JSON.parse(record.payload)
  if (record.entries == null) continue
  plan.income = { entries: JSON.parse(record.entries), checkedAt: record.checked_at }
  const report = pnl.report(plan)
  const total = report?.totals?.[0]
  if (report?.totals?.length === 1 && total.asset === 'USDT' && Number.isFinite(total.net)
    && plan.income.checkedAt >= plan.scheduledAt + 60000) ledger.push(total)
  const round = reviewRound(plan, report)
  if (!round) continue
  samples.push({ ...round, plan })
}
const series = samples.findLast(r => r.plan.continuous && r.plan.selection === 'auto')?.plan.seriesId
if (!series) throw Error('尚无已核账的自动切换轮次。')
const current = p => p.seriesId === series
const auto = p => current(p) && p.selection === 'auto'
const completed = db.prepare(`SELECT payload FROM funding_live_plans WHERE owner=? AND state IN ('skipped','closed')
  ORDER BY scheduled_at`).all(owners[0].owner).map(r => JSON.parse(r.payload)).filter(auto)
const clock = t => new Date(t + 28800000).toISOString().slice(0, 16).replace('T', ' ')
const sum = (rows, key) => rows.reduce((v, r) => v.plus(r[key]), new Decimal(0)).toDecimalPlaces(8).toNumber()
function replay(include, onlyKept = true) {
  const history = [], rows = []
  for (const sample of samples) {
    const { plan } = sample
    if (!include(plan)) { history.push(sample); continue }
    const profile = fundingProfiles(history, plan.openAt - 10000)
    const notional = simulationSizing(plan).notional
    const estimate = rate => expectedFundingProfit(profile, { symbol: plan.symbol, rate }, notional, plan)
    const initialRate = plan.automatic ? plan.rate : plan.entryRate
    const initial = estimate(initialRate)
    const final = estimate(plan.entryRate)
    const keep = initial?.net > 0 && final?.net > 0 && Math.sign(initialRate) === Math.sign(plan.entryRate)
      && meetsFundingMinimum(initialRate, plan.minimumPercent)
      && meetsFundingMinimum(plan.entryRate, plan.minimumPercent) && (plan.entryRate < 0) === (plan.side === 'LONG')
    rows.push({ time: clock(plan.scheduledAt), symbol: plan.symbol, leverage: plan.leverage, notional,
      entryRate: plan.entryRate, filledNotional: sample.notional, initial: initial?.net ?? null,
      probability: final?.probability ?? null, samples: final?.samples ?? 0, peers: final?.peerSamples ?? 0,
      funding: final?.funding, priceLoss: final?.priceLoss, fees: final?.fees, slippage: final?.slippage,
      expected: final?.net ?? null, keep, gross: sample.gross, feePaid: sample.fee, fundingPaid: sample.funding, net: sample.net })
    // 只把会执行的订单反馈给下一轮，另给出按原有全量历史打分的对照。
    if (keep || !onlyKept) history.push(sample)
  }
  const kept = rows.filter(r => r.keep)
  const skipped = rows.filter(r => !r.keep)
  return { count: rows.length, kept: kept.length, wins: kept.filter(r => r.net > 0).length, original: sum(rows, 'net'),
    filtered: sum(kept, 'net'), avoidedLoss: -sum(skipped.filter(r => r.net < 0), 'net'),
    missedProfit: sum(skipped.filter(r => r.net > 0), 'net'), rows }
}
// 只有结算后的最终费率。单独检查缺失的候选，绝不把这些数据喂给回放或当成真实成交。
function auditSettlements(kept) {
  const query = db.prepare(`SELECT symbol, funding_rate FROM funding_market_settlements
    WHERE scheduled_at=? AND symbol LIKE '%USDT' AND funding_rate IS NOT NULL`)
  const source = samples.filter(r => !auto(r.plan) || kept.has(clock(r.scheduledAt)))
  const alternatives = []
  let covered = 0
  for (const plan of completed) {
    const market = query.all(plan.scheduledAt)
    if (market.length) covered++
    const profile = fundingProfiles(source, plan.openAt - 10000)
    for (const { symbol, funding_rate } of market) {
      const rate = Number(funding_rate)
      if (symbol === plan.symbol || !meetsFundingMinimum(rate, plan.minimumPercent)) continue
      const estimate = expectedFundingProfit(profile, { symbol, rate }, 100, plan)
      alternatives.push({ time: clock(plan.scheduledAt), symbol, rate, netPer100: estimate?.net ?? null })
    }
  }
  return { covered, alternatives }
}
const summary = ({ rows, ...total }) => total
const actual = replay(auto)
const kept = actual.rows.filter(r => r.keep)
const exposure = sum(kept, 'filledNotional')
const manualNet = sum(samples.filter(r => current(r.plan) && !auto(r.plan)), 'net')
const everyAuto = replay(p => p.automatic)
const original = sum(ledger, 'net')
const breakdown = rows => ({ funding: sum(rows, 'fundingPaid'), gross: sum(rows, 'gross'), fee: sum(rows, 'feePaid'), net: sum(rows, 'net') })
const result = { closed: records.length, comparable: samples.length, autoRounds: completed.length,
  alreadySkipped: completed.filter(r => r.state === 'skipped').length, auto: actual,
  settled: { count: ledger.length, original,
    onlyChangeAutomatic: new Decimal(original).minus(everyAuto.original).plus(everyAuto.filtered).toNumber() },
  automaticBreakdown: { before: breakdown(everyAuto.rows), after: breakdown(everyAuto.rows.filter(r => r.keep)) },
  stress: { exposure, breakEvenExtraBps: exposure ? actual.filtered * 10000 / exposure : null,
    extraTwoBpsNet: new Decimal(actual.filtered).minus(new Decimal(exposure).times(.0002)).toDecimalPlaces(8).toNumber() },
  allPrior: summary(replay(auto, false)), everyAuto: summary(everyAuto),
  otherAuto: everyAuto.rows.filter(r => !actual.rows.some(x => x.time === r.time && x.symbol === r.symbol)),
  series: { manualNet, original: sum(samples.filter(r => current(r.plan)), 'net'),
    filtered: new Decimal(manualNet).plus(actual.filtered).toNumber() },
  includingFixedAsTest: summary(replay(current)) }
if (process.argv.includes('--audit-settlements')) result.postSettlementOnly = auditSettlements(new Set(kept.map(r => r.time)))
db.close()
console.log(JSON.stringify(result, null, 2))
