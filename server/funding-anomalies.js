export const defaultFundingRules = Object.freeze({
  scope: 'hourly', minimumPercent: 0.1, increasePoints: 0.05, flipPercent: 0.05,
})

const windowMs = 300_000
const sampleMs = 5_000
const holdMs = 15_000
const units = 100_000_000

export function fundingRules(input) {
  const validPercent = value => typeof value === 'number' && value >= 0.000001 && value <= 100
  if ((input?.scope !== 'hourly' && input?.scope !== 'all')
    || ![input.minimumPercent, input.increasePoints, input.flipPercent].every(validPercent)) return
  return {
    scope: input.scope, minimumPercent: input.minimumPercent,
    increasePoints: input.increasePoints, flipPercent: input.flipPercent,
  }
}

function median(samples) {
  const sorted = samples.map(sample => sample.rate).sort((left, right) => left - right)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

function alert(quote, kind, intervalHours, detectedAt, baselineRate = null, previousIntervalHours = null) {
  return {
    kind, symbol: quote.symbol, rate: quote.rate, baselineRate, intervalHours, previousIntervalHours,
    nextFundingTime: quote.nextFundingTime, detectedAt,
  }
}

export function createFundingAnomalyDetector(publish, platform = 'binance') {
  // A hold must be confirmed by a second exchange observation, not a timer.
  const maxGapMs = { binance: 2_500, okx: 110_000, hyperliquid: 12_000 }[platform]
  const freshMs = platform === 'okx' ? 110_000 : 5_000
  const history = new Map()
  const confirmed = new Map()
  const transitions = new Map()
  let scope, minimum, increase, flip

  function configure(rules) {
    scope = rules.scope
    minimum = Math.round(rules.minimumPercent * units / 100)
    increase = Math.round(rules.increasePoints * units / 100)
    flip = Math.round(rules.flipPercent * units / 100)
    for (const [symbol, window] of history) {
      if (scope === 'hourly' && window.interval !== 1) history.delete(symbol)
      else window.pending.clear()
    }
  }
  configure(defaultFundingRules)

  function publishTransition(quote, now) {
    const previous = transitions.get(quote.symbol)
    if (!previous || now - quote.time >= freshMs || quote.nextFundingTime <= now
      || quote.nextFundingTime - quote.time > 3_601_000) return
    publish(alert(quote, 'interval', 1, now, null, previous))
    transitions.delete(quote.symbol)
  }

  function observeIntervals(intervals, markets, quotes, now) {
    for (const symbol of confirmed.keys()) {
      if (!markets.has(symbol)) {
        confirmed.delete(symbol)
        history.delete(symbol)
        transitions.delete(symbol)
      }
    }
    for (const symbol of markets) {
      const interval = intervals.get(symbol)
      if (!interval) continue
      const before = confirmed.get(symbol)
      if (interval === before) continue
      confirmed.set(symbol, interval)
      history.delete(symbol)
      transitions.delete(symbol)
      if (interval === 1 && (before === 4 || before === 8 || (platform === 'okx' && before === 2))) {
        transitions.set(symbol, before)
      }
    }
    for (const symbol of transitions.keys()) {
      const quote = quotes.get(symbol)
      if (intervals.get(symbol) === 1 && quote) publishTransition(quote, now)
    }
  }

  function observeQuote(quote, interval, now) {
    if (!interval || now - quote.time >= freshMs || quote.time > now + 10_000 || quote.nextFundingTime <= now) return
    if (interval === 1) publishTransition(quote, now)
    if (scope === 'hourly' && interval !== 1) return
    const { symbol, time, nextFundingTime } = quote
    const rate = Math.round(quote.rate * units)
    let window = history.get(symbol)
    if (window && time <= window.lastTime) return
    if (!window || window.nextFundingTime !== nextFundingTime || window.interval !== interval) {
      window = { nextFundingTime, interval, since: time, lastTime: 0, samples: [], pending: new Map(), sent: new Set() }
      history.set(symbol, window)
    }
    if (time - window.lastTime > maxGapMs) {
      window.pending.clear()
      if (platform !== 'binance') {
        window.since = time
        window.samples.length = 0
      }
    }
    window.lastTime = time
    const { samples, pending, sent } = window
    while (samples.length && samples[0].time < time - windowMs) samples.shift()

    // OKX publishes every 30–90s. Weight the last observed value by the time
    // it covered, only once another real message confirms stream continuity.
    const last = samples.at(-1)
    if (last && platform !== 'binance') {
      for (let at = (Math.floor(last.time / sampleMs) + 1) * sampleMs; at < Math.floor(time / sampleMs) * sampleMs; at += sampleMs) {
        samples.push({ time: at, rate: last.rate })
      }
    }
    if (time - window.since >= windowMs && samples.length >= 48 && Math.abs(rate) >= Math.min(minimum, flip)) {
      const baseline = median(samples)
      const magnitude = Math.abs(rate)
      const sign = Math.sign(rate)
      const rules = [
        ['surge', magnitude >= minimum && magnitude - Math.abs(baseline) >= increase],
        ['flip', magnitude >= flip && Math.abs(baseline) >= flip && sign !== Math.sign(baseline)],
      ]
      for (const [kind, reached] of rules) {
        if (!reached || sent.has(kind)) {
          pending.delete(kind)
          continue
        }
        const previous = pending.get(kind)
        if (!previous || previous.sign !== sign) pending.set(kind, { time, sign })
        else if (time - previous.time >= holdMs) {
          publish(alert(quote, kind, interval, now, baseline / units))
          sent.add(kind)
          pending.delete(kind)
        }
      }
    } else pending.clear()
    const lastSample = samples.at(-1)
    if (!lastSample || Math.floor(time / sampleMs) !== Math.floor(lastSample.time / sampleMs)) samples.push({ time, rate })
  }

  return { configure, observeIntervals, observeQuote, resetHistory: () => history.clear() }
}
