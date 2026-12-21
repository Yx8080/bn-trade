import { hour } from './alpha-indicators.js'
import { advanceRound } from './alpha-lifecycle.js'
import { breakoutEntry } from './alpha-entry.js'

export const horizons = [1, 4, 24, 72]
const minute = 60_000
const fmt = (n, unit = '%') => Number.isFinite(n) ? n.toFixed(2) + unit : '—'
const money = n => n == null ? '—' : n.toLocaleString('zh-CN', { maximumSignificantDigits: 7 })
const condition = (label, value, pass) => ({ label, value, met: pass == null ? null : Boolean(pass) })
const test = (label, value, predicate, unit) => condition(label, fmt(value, unit), value == null ? null : predicate(value))
const allMet = checks => checks.every(c => c.met)

export function primaryContract(row) {
  return row.contracts.find(pair => pair.quoteAsset === 'USDT') ?? row.contracts.find(pair => pair.quoteAsset === 'USDC')
}

export function alphaMetrics(row, contract, state, quote, interval, now) {
  const sample = state.sample
  const end = Math.floor(now / hour) * hour
  const hourly = sample?.hourly?.at === end ? sample.hourly : null
  const daily = sample?.daily?.at === Math.floor(now / (24 * hour)) * 24 * hour ? sample.daily : null
  const volume = sample?.volume?.at === end && sample.volume.pair === row.alphaPair ? sample.volume : null
  const oi = now - sample?.oi?.at <= 15 * minute ? sample.oi : null
  const flow = now - sample?.flow?.at <= 12 * minute ? sample.flow : null
  const price = contract.price
  const high = price && daily ? Math.max(price, daily.high, hourly?.high24 ?? 0) : null
  const at = quote?.time
  const live = now - at < 15_000 && at <= now + 5_000 && quote.nextFundingTime > now
  const rate = live ? quote.rate * 100 : null
  const prior = state.rates?.findLast(r => r.at <= now - hour && r.at >= now - 70 * minute)
  const trend = prior && interval && prior.interval === interval && rate != null ? rate - prior.rate : null
  const position = price && daily?.high30 > daily?.low30
    ? Math.max(0, Math.min(100, 100 * (price - daily.low30) / (daily.high30 - daily.low30))) : null
  return {
    symbol: contract.symbol, sampledAt: sample?.sampledAt ?? null, barAt: hourly?.at ?? null,
    price, position, high, fromHigh: high ? 100 * (price / high - 1) : null,
    change1h: hourly?.change1h ?? null, change4h: hourly?.change4h ?? null, change7d: hourly?.change7d ?? null,
    upDays: hourly?.upDays ?? null, streak: hourly?.streak ?? null, series: hourly?.series ?? [],
    oi: oi?.amount ?? null, oiChange: oi?.change ?? null, oiAt: oi?.at ?? null,
    ratio: volume?.ratio ?? null, volume4h: volume?.volume4h ?? null,
    buy4h: flow?.buy4h ?? null, buy1h: flow?.buy1h ?? null,
    spread: price && row.price ? 100 * (price / row.multiplier / row.price - 1) : null,
    rate, interval: live ? interval ?? null : null, trend, nextAt: live ? quote.nextFundingTime : null,
    high24: hourly?.high24 ?? null, low24: hourly?.low24 ?? null,
    breakout: hourly?.breakout ?? null, breakdown: hourly?.breakdown ?? null,
    breakoutProof: hourly?.breakoutProof ?? null,
  }
}

export function assessAlpha(row, m, warning, now) {
  const cap = row.marketCap
  const watch = warning && now - warning.at <= 48 * hour ? warning : null
  const breakUp = m.breakout, breakDown = m.breakdown
  const checks = {
    base: [
      condition('流通市值 < 5000 万美元', cap ? fmt(cap / 10000, ' 万') : '—', cap == null ? null : cap < 50_000_000),
      test('30 日价格位置 ≤ 30%', m.position, x => x <= 30),
      test('Alpha 24h 涨幅 < 8%', row.change24h, x => x < 8),
      test('Alpha 4h 量比 ≥ 2', m.ratio, x => x >= 2, ' 倍'),
      test('4h 持仓量增长 > 15%', m.oiChange, x => x > 15),
      test('4h 链上买入占比 > 55%', m.buy4h, x => x > 55),
    ],
    breakout: [
      condition('突破前 24h 高点，回踩守住', breakUp ? money(breakUp.level) : '待确认',
        m.barAt && m.price ? !!breakUp && m.price >= breakUp.level : null),
      test('Alpha 4h 量比 ≥ 3', m.ratio, x => x >= 3, ' 倍'),
      test('4h 持仓量增加', m.oiChange, x => x > 0),
    ],
    risk: [
      test('7 日累计涨幅 > 80%', m.change7d, x => x > 80),
      condition('近 7 日至少 5 日收涨', m.upDays == null ? '—' : m.upDays + ' 天', m.upDays == null ? null : m.upDays >= 5),
      test('4h 持仓量增长 > 15%', m.oiChange, x => x > 15),
      test('本期资金费率 ≤ −1%', m.rate, x => x <= -1),
    ],
    short: [
      condition('48h 内有有效高位预警', watch?.invalid ? '已突破前高' : watch ? '已预警' : '无', !!watch && !watch.invalid),
      condition('放量且未突破预警高点', watch ? '前高 ' + money(watch.peak) + ' · ' + fmt(m.ratio, ' 倍') : '待预警',
        !watch ? false : m.ratio == null || !m.price ? null : m.ratio >= 2 && m.price < watch.peak && !watch.invalid),
      condition('1h 链上买入占比低于 4h', fmt(m.buy1h) + ' / ' + fmt(m.buy4h),
        m.buy1h == null || m.buy4h == null ? null : m.buy1h < m.buy4h),
      condition('预警后跌破前 4h 低点，反抽未收复', breakDown ? money(breakDown.level) : '待确认',
        m.barAt && m.price ? !!watch && !!breakDown && breakDown.at > watch.at && m.price < breakDown.level : null),
      condition('费率较预警后低点回升', watch ? fmt(watch.lowRate) + ' → ' + fmt(m.rate) : '待预警',
        !watch ? false : m.rate == null ? null : m.rate > watch.lowRate && m.rate > -2),
    ],
  }
  const entry = breakoutEntry(m.price, m.breakoutProof ?? breakUp, m.change4h, row.change24h)
  let kind = m.price && ['short', 'risk', 'breakout', 'base'].find(key => allMet(checks[key]))
  // A late breakout can only create a price observation. Do not let it
  // fall through to a lower-priority long signal.
  if (kind === 'breakout') kind = entry?.blocked ? 'extended' : entry?.complete ? 'breakout' : null
  return { checks, kind: kind || null, entry }
}

// Keep the first observed time and price across repeated samples and restarts.
// A temporary data gap is not proof that a signal has disappeared.
export function updateAlpha(row, m, state, now, store) {
  let dirty = false
  const rates = state.rates ??= []
  if (m.rate != null && (!rates.length || now - rates.at(-1).at >= 5 * minute)) {
    rates.push({ at: now, rate: m.rate, interval: m.interval })
    state.rates = rates.filter(r => r.at >= now - 75 * minute)
    dirty = true
  }
  let watch = state.warning
  if (watch && now - watch.at > 48 * hour) {
    delete state.warning
    watch = null
    dirty = true
  }
  if (watch && m.rate != null && m.rate < watch.lowRate) {
    watch.lowRate = m.rate
    dirty = true
  }
  if (watch && !watch.invalid && (m.price > watch.peak || m.high24 > watch.peak)) {
    watch.invalid = true
    dirty = true
  }
  const { checks, kind, entry } = assessAlpha(row, m, watch, now)
  return advanceRound(row, m, state, now, store, checks, kind, entry) || dirty
}
