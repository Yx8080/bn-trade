import Decimal from 'decimal.js'
import { simulationMaxLeverage, simulationMaxNotional, simulationSizing } from './funding-simulation.js'

// 与实盘复盘一致，最多取最近 30 天的 100 笔。开仓前还没有核过账的样本不能用于判断。
export const profitHistoryMs = 30 * 86400000
const fullWeightCount = 5

export function fundingProfiles(rounds, at) {
  const usable = rounds.filter(r => r.scheduledAt >= at - profitHistoryMs && r.scheduledAt < at
    && r.checkedAt < at && r.checkedAt >= r.scheduledAt + 60000 && r.scheduledAt + r.exitMs < at
    && r.notional > 0 && [r.notional, r.gross, r.funding, r.slippagePercent].every(Number.isFinite)
    && r.slippagePercent >= 0)
    .sort((a, b) => b.scheduledAt - a.scheduledAt).slice(0, 100)
  const result = {}
  for (const side of ['LONG', 'SHORT']) {
    const source = usable.filter(r => r.side === side)
    if (!source.length) continue
    const stats = new Map()
    let hits = 0, loss = 0
    for (const r of source) {
      const line = stats.get(r.symbol) ?? { count: 0, hits: 0, loss: 0 }
      // 实际成交价已含滑点。扣除当时的滑点预算后只保留额外逆向价差，顺向价差不当作固定收入。
      const excess = Math.max(0, -r.gross / r.notional - 2 * r.slippagePercent / 100)
      line.count++
      line.hits += Number(r.funding > 0)
      line.loss += excess
      hits += Number(r.funding > 0)
      loss += excess
      stats.set(r.symbol, line)
    }
    const count = source.length
    const pool = { samples: 0, hits: 0, peerSamples: count, probability: hits / count, lossRate: loss / count }
    const symbols = {}
    for (const [symbol, own] of stats) {
      const peers = count - own.count
      // 同币同方向不足五笔时，用其他同方向币种补足权重，不把本币样本重复算入参照组。
      const weight = peers ? Math.min(1, own.count / fullWeightCount) : 1
      const estimate = (sum, part) => weight * (part / own.count) + (peers ? (1 - weight) * (sum - part) / peers : 0)
      symbols[symbol] = { samples: own.count, hits: own.hits, peerSamples: weight < 1 ? peers : 0,
        probability: estimate(hits, own.hits), lossRate: Math.max(0, estimate(loss, own.loss)) }
    }
    result[side] = { pool, symbols }
  }
  return result
}

export function expectedFundingProfit(profiles, quote, notional, settings) {
  const group = profiles[quote.rate < 0 ? 'LONG' : 'SHORT']
  const model = group?.symbols[quote.symbol] ?? group?.pool
  if (!model || !Number.isFinite(quote.rate) || quote.rate === 0 || !(notional > 0)
    || ![notional, settings.feePercent, settings.slippagePercent].every(Number.isFinite)
    || settings.feePercent < 0 || settings.slippagePercent < 0) return null
  const value = new Decimal(notional)
  const funding = value.times(quote.rate).abs().times(model.probability)
  const priceLoss = value.times(model.lossRate)
  const fees = value.times(settings.feePercent).div(50)
  const slippage = value.times(settings.slippagePercent).div(50)
  const net = funding.minus(priceLoss).minus(fees).minus(slippage)
  return { ...model, funding: funding.toNumber(), priceLoss: priceLoss.toNumber(), fees: fees.toNumber(),
    slippage: slippage.toNumber(), net: net.toDecimalPlaces(8).toNumber() }
}

// A margin-based order grows with the selected multiple. Use the same
// inclusive bracket caps as the server, including existing gross exposure.
export function fundingLeverageLimit(info, settings, dynamic = false) {
  if (dynamic && (info.maxLeverage == null || info.exposure == null || !info.brackets.length)) return null
  if (dynamic && Number(info.exposure) !== 0) return 0
  const maximum = info.maxLeverage ?? info.symbolMaxLeverage
  if (info.exposure === null || !info.brackets.length || !Number.isFinite(settings.amount) || settings.amount <= 0) return maximum
  const exposure = new Decimal(info.exposure)
  let low = 0, high = dynamic ? Math.min(maximum, simulationMaxLeverage) : maximum
  while (low < high) {
    const leverage = Math.ceil((low + high) / 2)
    const total = exposure.plus(dynamic
      ? new Decimal(settings.amount).times(settings.sizingMode === 'margin' ? leverage : 1)
      : simulationSizing({ ...settings, leverage }).notional)
    const tier = info.brackets.find(b => total.lte(b.cap))
    if (tier && leverage <= tier.leverage && (!dynamic || total.lte(simulationMaxNotional))) low = leverage
    else high = leverage - 1
  }
  return low
}

// 按当前标记价向下取整到可交易数量，名义仓位模式不再乘杠杆。
export function estimateFundingProfit(row, settings, limit, profiles) {
  if (!limit?.brackets.length || limit.symbol !== row.symbol || (row.platform ?? 'binance') !== 'binance') {
    return { reason: '缺少档位或市价规则' }
  }
  if (!row.markPrice || !Number.isFinite(Number(row.markPrice)) || Number(row.markPrice) <= 0
    || !Number.isFinite(row.rate) || row.rate === 0) return { reason: '行情不可用' }
  const max = limit.brackets[0].leverage
  const dynamic = settings.leverageMode === 'max'
  const fixed = settings.leverage ?? 0
  const ceiling = fundingLeverageLimit({ brackets: limit.brackets, exposure: '0', maxLeverage: max, symbolMaxLeverage: max },
    { ...settings, leverage: fixed }, dynamic)
  const leverage = dynamic ? ceiling : fixed
  if (!leverage || !ceiling || leverage > ceiling) return { reason: '超出杠杆档位' }
  const target = dynamic && settings.sizingMode === 'margin' ? new Decimal(settings.amount).times(leverage)
    : simulationSizing({ ...settings, leverage }).notional
  if (new Decimal(target).lt(1)) return { reason: '仓位不足 1 U' }
  const price = new Decimal(row.markPrice)
  const step = new Decimal(limit.step)
  const quantity = new Decimal(target).dividedToIntegerBy(price.mul(step)).mul(step)
  if (quantity.lte(0) || limit.lots.some(lot => quantity.lt(lot.min)
    || (Number(lot.max) > 0 && quantity.gt(lot.max)))) return { reason: '超出市价数量范围' }
  const notional = quantity.mul(price)
  if (notional.lt(limit.minNotional)) return { reason: '低于最小下单额' }
  if (profiles !== undefined) {
    const expected = expectedFundingProfit(profiles, row, notional.toNumber(), settings)
    if (!expected) return { reason: '缺同方向实盘样本' }
    return { leverage, quantity: quantity.toFixed(), notional: notional.toNumber(), ...expected,
      costs: expected.fees + expected.slippage + expected.priceLoss,
      hourly: row.intervalHours > 0 ? expected.net / row.intervalHours : null }
  }
  const funding = notional.mul(row.rate).abs()
  const costs = notional.mul(new Decimal(settings.feePercent).add(settings.slippagePercent)).mul(2).div(100)
  const net = funding.sub(costs)
  const hourly = row.intervalHours && row.intervalHours > 0 ? net.div(row.intervalHours).toNumber() : null
  return { leverage, quantity: quantity.toFixed(), notional: notional.toNumber(), funding: funding.toNumber(),
    costs: costs.toNumber(), net: net.toNumber(), hourly }
}

export function rankFundingProfits(markets, settings, limits, held, order, profiles) {
  return markets.filter(row => (row.platform ?? 'binance') === 'binance' && row.symbol.endsWith('USDT'))
    .map(row => ({ row, estimate: held.has(row.symbol) ? { reason: '已有仓位' }
      : estimateFundingProfit(row, settings, limits.get(row.symbol), profiles) }))
    .sort((a, b) => {
      const left = 'reason' in a.estimate ? null : a.estimate[order]
      const right = 'reason' in b.estimate ? null : b.estimate[order]
      return (right ?? -Infinity) - (left ?? -Infinity) || a.row.nextFundingTime - b.row.nextFundingTime
        || a.row.symbol.localeCompare(b.row.symbol)
    })
}
