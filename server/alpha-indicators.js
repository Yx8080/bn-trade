import { futuresBase } from '../worker/futures.js'
import { binanceRequest, invalidData } from '../worker/trading.js'
import { sampleHolders } from './alpha-holders.js'

export const hour = 3_600_000
const day = 24 * hour
const shanghaiMidnight = at => at - (at + 8 * hour) % day
const pct = (value, base) => value > 0 && base > 0 ? (value / base - 1) * 100 : null

// Work with closed, contiguous candles only. A missing hour must not shift a
// comparison window or be counted as an hour of zero trading.
function closed(raw, end, size = hour) {
  if (!Array.isArray(raw)) throw invalidData()
  const bars = []
  for (const row of raw) {
    if (!Array.isArray(row) || Number(row[0]) >= end) continue
    const [time, open, high, low, close, , last, volume] = row.map(Number)
    if (last !== time + size - 1 || !(low > 0 && low <= Math.min(open, close)
      && high >= Math.max(open, close) && Number.isFinite(high))) continue
    if (bars.length && bars.at(-1).time + size !== time) bars.length = 0
    bars.push({ time, open, high, low, close, volume: row[7] == null || row[7] === '' || volume < 0 ? NaN : volume })
  }
  if (bars.at(-1)?.time !== end - size) throw invalidData()
  return bars
}

const highOf = bars => Math.max(...bars.map(b => b.high))
const lowOf = bars => Math.min(...bars.map(b => b.low))

export function hourlyIndicators(raw, end) {
  const bars = closed(raw, end)
  const last = bars.at(-1)
  const close = hours => bars.at(-1 - hours)?.close
  let streak = 0, up = 0
  for (let i = 0; i < 7; i++) {
    if (close(i * 24) > close((i + 1) * 24)) {
      up++
      if (streak === i) streak++
    }
  }
  // Require separate breakout and retest candles. A wick alone does not count.
  let breakout = null, breakdown = null, breakoutProof = null
  for (let back = 0; back <= 3; back++) {
    const pivot = bars.length - 1 - back
    if (pivot < 24) break
    const bar = bars[pivot]
    const ceiling = highOf(bars.slice(pivot - 24, pivot))
    const floor = lowOf(bars.slice(pivot - 4, pivot))
    const after = bars.slice(pivot + 1)
    // The latest close can start a setup, but cannot also confirm its own
    // retest. Prefer a valid earlier retest over a newer untested high.
    if (!breakout && bar.close > ceiling) {
      const touch = after.find(b => b.low <= ceiling * 1.01)
      const lost = after.find(b => b.close < ceiling)
      const phase = lost ? 'failed' : touch ? 'held' : back === 3 ? 'expired' : 'waiting'
      const at = bar.time + hour
      if (phase === 'held') breakout = { at, level: ceiling }
      if (!breakoutProof || breakout) {
        breakoutProof = { phase, at, level: ceiling, close: bar.close, elapsed: back,
          retest: touch ? { at: touch.time + hour, low: touch.low, close: touch.close } : null,
          lost: lost ? { at: lost.time + hour, close: lost.close } : null }
      }
    }
    if (!back) continue
    if (!breakdown && bar.close < floor && highOf(after) >= floor * 0.99
      && after.every(b => b.close < floor)) breakdown = { at: bar.time + hour, level: floor }
  }
  return { at: end, change1h: pct(last.close, close(1)), change4h: pct(last.close, close(4)),
    change7d: pct(last.close, close(168)), upDays: bars.length >= 169 ? up : null,
    streak: bars.length >= 169 ? streak : null, high24: highOf(bars.slice(-24)),
    low24: bars.length >= 24 ? lowOf(bars.slice(-24)) : null,
    breakout, breakoutProof, breakdown, series: bars.slice(-168).map(b => b.close) }
}

// 按北京时间取前七个完整自然日，只比较每天的开盘和收盘。同幅度取最近一天。
function dailyMoves(bars, end) {
  const through = shanghaiMidnight(end)
  const from = through - 7 * day
  const week = bars.filter(b => b.time >= from && b.time < through)
  if (week.length !== 168 || week[0].time !== from) return null
  let rise = null, fall = null
  for (let i = 0; i < week.length; i += 24) {
    const { time, open } = week[i]
    const close = week[i + 23].close
    const change = pct(close, open)
    if (!Number.isFinite(change)) return null
    if (change > 0 && (!rise || change >= rise.change)) rise = { time, open, close, change }
    if (change < 0 && (!fall || change <= fall.change)) fall = { time, open, close, change }
  }
  return { from, through, rise, fall }
}

export function currentDailyMoves(row, sample, at) {
  const volume = sample?.volume
  // 整点更新量比时可沿用当天的日统计，跨日或切换交易对后立即失效。
  return volume?.pair === row.alphaPair && volume?.dailyMoves?.through === shanghaiMidnight(at)
    ? volume.dailyMoves : null
}

export function alphaVolume(raw, end) {
  const bars = closed(raw, end)
  const amounts = []
  for (let i = bars.length; i >= 4 && amounts.length < 43; i -= 4) {
    const volume = bars.slice(i - 4, i).reduce((sum, b) => sum + b.volume, 0)
    if (!Number.isFinite(volume) || volume < 0) throw invalidData()
    amounts.push(volume)
  }
  const latest = amounts.shift()
  amounts.sort((a, b) => a - b)
  const median = amounts.length === 42 ? (amounts[20] + amounts[21]) / 2 : null
  return { at: end, volume4h: latest ?? null, ratio: median > 0 ? latest / median : null,
    dailyMoves: dailyMoves(bars, end) }
}

export function openInterest(raw, at) {
  if (!Array.isArray(raw)) throw invalidData()
  const current = raw.at(-1)
  if (!current || !(Number(current.sumOpenInterest) > 0) || current.timestamp > at
    || at - current.timestamp > 15 * 60_000) throw invalidData()
  const before = raw.find(o => o.timestamp === current.timestamp - 4 * hour)
  return { at: current.timestamp, amount: Number(current.sumOpenInterest),
    change: pct(current.sumOpenInterest, before?.sumOpenInterest) }
}

// Alpha order-book bars can report taker-buy volume equal to total volume
// for every candle. Use chain-specific buy/sell amounts from the Web3 feed.
export function chainFlow(data, at) {
  const share = (buy, sell) => {
    if (buy == null || sell == null || buy === '' || sell === '') return null
    const b = Number(buy), s = Number(sell)
    return b >= 0 && s >= 0 && b + s > 0 && Number.isFinite(b + s) ? 100 * b / (b + s) : null
  }
  return { at, buy4h: share(data.volume4hBuy, data.volume4hSell), buy1h: share(data.volume1hBuy, data.volume1hSell) }
}

async function dailyRange(read, symbol, at) {
  const end = Math.floor(at / day) * day
  const params = { symbol, interval: '1d', limit: 1000, endTime: end - 1 }
  const raw = await read(futuresBase, '/fapi/v1/klines', params)
  const bars = closed(raw, end, day)
  let high = highOf(bars)
  if (raw.length === params.limit) {
    const older = await read(futuresBase, '/fapi/v1/klines', { ...params, endTime: bars[0].time - 1, limit: 1500 })
    if (older.length) high = Math.max(high, highOf(closed(older, bars[0].time, day)))
  }
  return { at: end, high, high30: bars.length >= 30 ? highOf(bars.slice(-30)) : null,
    low30: bars.length >= 30 ? lowOf(bars.slice(-30)) : null }
}

export function createIndicatorReader(env, signal, now = Date.now) {
  const backoff = new Map()
  async function read(base, path, params) {
    if (signal.aborted || now() < backoff.get(base)) throw invalidData()
    try {
      return await binanceRequest(env, base, path, { params })
    } catch (error) {
      if ([418, 429, 403, 451].includes(error.status)) {
        backoff.set(base, now() + Math.max(60, Number(error.headers?.['Retry-After']) || 0) * 1000)
      }
      throw error
    }
  }
  async function web(base, path, params) {
    const result = await read(base, path, params)
    if (result.code !== '000000' || result.success === false || !result.data) throw invalidData()
    return result.data
  }
  async function collect(row, symbol, previous = {}) {
    const at = now()
    const end = Math.floor(at / hour) * hour
    const next = { ...previous, sampledAt: at }
    const jobs = []
    function load(key, task) {
      jobs.push(task().then(value => { next[key] = value }, () => { delete next[key] }))
    }
    if (previous.daily?.at !== Math.floor(at / day) * day) load('daily', () => dailyRange(read, symbol, at))
    if (previous.hourly?.at !== end || previous.hourly.low24 === undefined) load('hourly', async () => hourlyIndicators(
      await read(futuresBase, '/fapi/v1/klines', { symbol, interval: '1h', endTime: end - 1, limit: 169 }), end))
    if (row.alphaPair && (previous.volume?.at !== end || previous.volume.pair !== row.alphaPair
      || previous.volume.dailyMoves === undefined)) {
      load('volume', async () => {
        // 量比沿用最后 172 小时。同一次请求覆盖前七天及当天已收盘的小时线。
        const limit = Math.max(172, 168 + (end - shanghaiMidnight(end)) / hour)
        const data = await web('https://www.binance.com', '/bapi/defi/v1/public/alpha-trade/klines',
          { symbol: row.alphaPair, interval: '1h', endTime: end - 1, limit })
        return { ...alphaVolume(data, end), pair: row.alphaPair }
      })
    }
    load('oi', async () => openInterest(await read(futuresBase, '/futures/data/openInterestHist',
      { symbol, period: '5m', limit: 52 }), now()))
    if (row.address && row.chainId) {
      next.concentration ??= null
      load('flow', async () => {
        const data = await web('https://web3.binance.com',
          '/bapi/defi/v4/public/wallet-direct/buw/wallet/market/token/dynamic/info',
          { chainId: row.chainId, contractAddress: row.address })
        const time = now()
        next.concentration = sampleHolders(row, data, time, previous.concentration)
        return chainFlow(data, time)
      })
    }
    await Promise.all(jobs)
    return next
  }
  return { collect, read }
}
