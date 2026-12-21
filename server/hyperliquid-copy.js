import { randomUUID } from 'node:crypto'
import { hyperliquidAddress } from '../shared/lead-portfolios.js'
import { ApiError } from '../worker/trading.js'
import { runCopyTick } from './copy-engine.js'
import { createHyperliquidCopyExchange, isHyperliquidCopyCoin } from './hyperliquid-copy-exchange.js'

const networks = ['mainnet', 'testnet']
const environment = network => 'hyperliquid:' + network
const conflict = () => new ApiError(409, 'COPY_CHANGED', '跟单状态刚更新，请刷新后重试。')
const initial = () => ({ enabled: false, config: null, positions: [], pending: null, events: [], error: '', since: 0, lastCheck: null })
const positive = value => Number.isFinite(value) && value > 0 && Number.isSafeInteger(Math.round(value * 100))

function publicState(state, ready, rows) {
  const { enabled, config, positions, pending, events, error, lastCheck, unrealized } = state
  return { enabled, ready, config: config && { portfolioIds: config.portfolioIds, symbols: config.symbols,
    amount: config.amount, stopLoss: config.stopLoss, maxPositions: config.maxPositions, leverage: config.leverage ?? null,
    maxSlippagePercent: config.lateEntry.maxSlippagePercent, maxDelaySeconds: config.lateEntry.maxDelaySeconds },
  positions, pending: pending && { symbol: pending.symbol, clientOrderId: pending.clientOrderId }, events, error, lastCheck, unrealized, rows }
}

async function parseConfig(input, allowed, exchange) {
  const { portfolioIds, symbols, amount, stopLoss, maxPositions, maxSlippagePercent, maxDelaySeconds, leverage } = input ?? {}
  if (!Array.isArray(portfolioIds) || !portfolioIds.length || new Set(portfolioIds).size !== portfolioIds.length ||
    portfolioIds.some(id => !hyperliquidAddress(id) || !allowed.has(id))) {
    throw new ApiError(400, 'HL_COPY_LEADERS', '请从已监控的 Hyperliquid 钱包中选择带单员。')
  }
  if (!Array.isArray(symbols) || symbols.length > 50 || symbols.some(symbol => !isHyperliquidCopyCoin(symbol))) {
    throw new ApiError(400, 'HL_COPY_SYMBOLS', '请填写有效的永续合约标的，最多 50 个。')
  }
  if (!positive(amount) || amount < 10 || !positive(stopLoss) || !Number.isInteger(maxPositions) || maxPositions < 1 || maxPositions > 20 ||
    !positive(maxSlippagePercent) || maxSlippagePercent > 5 || !Number.isInteger(maxDelaySeconds) || maxDelaySeconds < 1 || maxDelaySeconds > 30) {
    throw new ApiError(400, 'HL_COPY_CONFIG', '请检查名义金额、止损、持仓上限、价差及开仓时限。')
  }
  const validSymbols = new Set()
  if (symbols.length || leverage != null) {
    const marketMap = await exchange.markets()
    const markets = [...marketMap.values()].filter(market => market.active && isHyperliquidCopyCoin(market.coin))
    const byName = new Map(markets.map(market => [market.coin.toUpperCase(), market.coin]))
    for (const item of symbols) {
      const symbol = byName.get(item.toUpperCase())
      if (!symbol) throw new ApiError(400, 'HL_COPY_SYMBOLS', '当前网络找不到可交易的标的 ' + item + '。')
      validSymbols.add(symbol)
    }
    const max = validSymbols.size ? Math.min(...[...validSymbols].map(coin => marketMap.get(coin).maxLeverage))
      : Math.max(...markets.map(market => market.maxLeverage))
    if (leverage != null && (!Number.isInteger(leverage) || leverage < 1 || leverage > max)) {
      throw new ApiError(400, 'HL_COPY_LEVERAGE', `跟单杠杆须为 1 到 ${max} 的整数。请检查所选合约的杠杆上限。`)
    }
  }
  return { portfolioIds: [...portfolioIds].sort(), symbols: [...validSymbols].sort(), amount, stopLoss, maxPositions,
    ...(leverage != null && { leverage }),
    repeat: 'first', maxEntries: 1, sizingMode: 'notional', manualPositionPolicy: 'skip',
    lateEntry: { maxSlippagePercent, maxDelaySeconds } }
}

export function createHyperliquidCopy({ connect, wallets, getStore, withSymbol, now = Date.now }) {
  const startedAt = now()
  const running = new Map()
  const store = () => getStore().copy
  let stopped = false

  function status(target) {
    const scope = environment(target.network)
    const state = store().read(scope, target.address)?.state ?? initial()
    return publicState(state, Boolean(target.wallet), store().pnl(scope, target.address, 1).rows)
  }

  async function control(target, { action, config }) {
    const scope = environment(target.network)
    const db = store()
    const record = db.read(scope, target.address)
    let state = record?.state ?? initial()
    if (action === 'pause') {
      if (!state.enabled) return status(target)
      state.enabled = false
    } else if (action === 'start' || action === 'save') {
      if (action === 'start') await wallets.verifyAgent(target)
      const allowed = new Set([...getStore().monitorWatchlists.ids(), ...(getStore().hyperliquidCopyLeaders?.() ?? [])])
      const settings = await parseConfig(config, allowed, connect(target.network))
      if (settings.portfolioIds.some(id => [target.address, target.owner].includes(hyperliquidAddress(id)))) {
        throw new ApiError(400, 'HL_COPY_SELF', '请选择其他钱包作为带单员。')
      }
      const same = state.wallet === target.owner && JSON.stringify(state.config) === JSON.stringify(settings)
      if (same && state.enabled && action === 'start') return status(target)
      if ((!same || action === 'save') && (state.enabled || state.positions.length || state.pending)) {
        throw new ApiError(409, 'HL_COPY_IN_USE', '请先暂停新开仓，待跟单仓位和待核实订单处理完成后再更改设置。')
      }
      if (action === 'save') {
        const draft = { ...initial(), events: state.events, config: settings, wallet: target.owner }
        if (!db.write(scope, target.address, draft, record?.revision ?? 0)) throw conflict()
        return status(target)
      }
      await connect(target.network).clearinghouse(target.address)
      if (!state.positions.length && !state.pending) state = { ...initial(), events: state.events, since: now() }
      state = { ...state, enabled: true, config: settings, wallet: target.owner, openedAfter: now(), keyIdentity: target.address, error: '' }
    } else {
      throw new ApiError(400, 'HL_COPY_ACTION', '请选择启用跟单或暂停新开仓。')
    }
    if (!db.write(scope, target.address, state, record?.revision ?? 0)) throw conflict()
    for (const id of state.config?.portfolioIds ?? []) db.wakeSignals(scope, id, now())
    poll()
    return status(target)
  }

  async function run(network, address) {
    const scope = environment(network)
    const owner = randomUUID()
    const db = store()
    if (!db.claim(scope, address, owner, now())) return
    let leaseLost = false
    let delay = 5_000
    const heartbeat = setInterval(() => {
      try { leaseLost ||= !db.renew(scope, address, owner, now()) } catch { leaseLost = true }
    }, 30_000)
    heartbeat.unref()
    try {
      const record = db.read(scope, address)
      const { state } = record
      const save = (update, fill) => {
        if (stopped || leaseLost || !db.write(scope, address, update, record.revision, owner, fill)) throw conflict()
        record.revision++
      }
      let target
      try {
        target = await wallets.resolve({ network, address, wallet: state.wallet })
        await wallets.verifyAgent(target)
      } catch (error) {
        const message = error instanceof ApiError ? error.message : '暂时无法核对 Hyperliquid 交易钱包。'
        if (state.error !== message) save({ ...state, error: message })
        delay = 15_000
        return
      }
      state.openedAfter = Math.max(state.openedAfter ?? state.since, startedAt, target.unlockedAt ?? 0)
      const exchange = createHyperliquidCopyExchange({ exchange: connect(network), target, wallets, store: getStore(),
        withSymbol, config: state.config, now })
      await runCopyTick(state, exchange, save, now(), getStore().copySignals.readHyperliquid)
      delay = Math.max(delay, (state.retryAt ?? 0) - now())
    } finally {
      clearInterval(heartbeat)
      db.release(scope, address, owner, now() + delay)
    }
  }

  function poll() {
    if (stopped) return
    try {
      for (const network of networks) {
        for (const address of store().ready(environment(network), now())) {
          if (running.size >= 4) return
          const id = network + ':' + address
          if (running.has(id)) continue
          const job = run(network, address).catch(error => {
            if (error.code !== 'COPY_CHANGED') console.warn('Hyperliquid 跟单检查失败。', error.code ?? error.name)
          }).finally(() => {
            running.delete(id)
            poll()
          })
          running.set(id, job)
        }
      }
    } catch (error) { console.warn('暂时无法读取 Hyperliquid 跟单任务。', error.code ?? error.name) }
  }

  const timer = setInterval(poll, 1000)
  timer.unref()
  return { status, control,
    notifyFills(addresses) {
      if (stopped) return
      let ready = false
      for (const network of networks) for (const address of addresses) {
        ready = store().wakeSignals(environment(network), 'hyperliquid:' + address, now()) || ready
      }
      if (ready) poll()
    },
    async close() {
      stopped = true
      clearInterval(timer)
      await Promise.allSettled(running.values())
    },
  }
}
