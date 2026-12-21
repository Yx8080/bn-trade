import { maximumLeverageForNotional, publicLeverageTiers } from '../worker/futures-leverage.js'
import { units } from '../worker/futures-sizing.js'
import { simulationMaxNotional, simulationSizing } from '../shared/funding-simulation.js'

// Public analysis assumes an independent, flat position for each sample.
// Keep network requests out of the timed selection and order book callbacks.
export function createSimulationLeverage(market, now) {
  const cache = new Map()

  function warm(symbol, at, through = at + 10_000) {
    const cached = cache.get(symbol)
    if (cached && (cached.loading || cached.expiresAt >= through || cached.retryAt > at)) return
    // A refresh can run while the previous snapshot is still valid.
    const entry = cached ?? {}
    entry.loading = true
    cache.set(symbol, entry)
    publicLeverageTiers(market, symbol).then(tiers => {
      entry.tiers = tiers
      entry.expiresAt = now() + 60_000
    }).catch(error => {
      const retry = Number(error.headers?.['Retry-After'])
      entry.retryAt = now() + (retry > 5 && Number.isFinite(retry) ? retry * 1000 : 5000)
    })
      .finally(() => { entry.loading = false })
  }

  function size(settings, symbol, at) {
    const entry = cache.get(symbol)
    if (!entry?.tiers || entry.expiresAt < at) {
      return { reason: '未能及时取得有效的币安公开杠杆档位', loading: !!entry?.loading }
    }
    const { amount, sizingMode } = settings
    const upper = sizingMode === 'margin' ? Number(units(simulationMaxNotional) / units(amount)) : undefined
    const leverage = maximumLeverageForNotional({ tiers: entry.tiers, exposure: 0n },
      multiple => units(simulationSizing({ ...settings, leverage: multiple }).notional), upper)
    if (!leverage) return { reason: '仓位超过币安公开杠杆档位上限' }
    const sizing = simulationSizing({ ...settings, leverage })
    if (sizing.notional < 1) return { reason: '按最高可用杠杆计算的名义仓位不足 1 U' }
    return { leverage, ...sizing }
  }

  return { warm, size }
}
