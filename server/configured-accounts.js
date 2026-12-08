import { ApiError, getTradingEnvironment } from '../worker/trading.js'
import { validCredential, verifyAccountIdentity } from './account-binding.js'

const retryInterval = 60_000

export function createLocalAccount(env, settings) {
  const apiKey = settings.BINANCE_API_KEY?.trim()
  const apiSecret = settings.BINANCE_API_SECRET?.trim()
  if (!apiKey && !apiSecret) return null

  const credentials = { apiKey, apiSecret }
  let environment
  let failure
  try {
    environment = getTradingEnvironment(settings)
    if (!validCredential(apiKey) || !validCredential(apiSecret)) {
      throw new ApiError(503, 'LOCAL_ACCOUNT_CONFIG_INVALID', '请在 .env 中填写配对的 BINANCE_API_KEY 和 BINANCE_API_SECRET，再重启服务。')
    }
  } catch (error) {
    failure = error
  }

  let identity
  let binding
  let pending
  let timer
  let closed = false

  function retry(at = 0) {
    if (closed) return
    const delay = Math.min(2_147_483_647, Math.max(retryInterval, at - Date.now()))
    timer = setTimeout(() => {
      if (Date.now() < at) retry(at)
      else verify()
    }, delay)
    timer.unref()
  }

  function bind(verified) {
    return env.orderStore.accounts.bind(environment, { ...credentials, ...verified })
  }

  function verify() {
    pending = (async () => {
      const allowed = env.orderStore.accounts.bindingMarkets(environment, apiKey) ?? undefined
      const verified = await verifyAccountIdentity(env, credentials, allowed)
      if (closed) return
      binding = bind(verified)
      identity = verified
      if (verified.unavailableMarkets.length) retry(verified.retryAt)
    })().catch(error => {
      failure = error
      if (!(error instanceof ApiError) || error.status >= 500 || error.code === 'BINDING_RATE_LIMITED' || error.code === 'ACCOUNT_HISTORY_BUSY') {
        retry(error?.retryAt)
      }
    }).finally(() => { pending = undefined })
  }

  if (!failure) verify()

  return {
    async getSession() {
      if (!binding) await pending
      if (!binding) throw failure
      // Local tabs share a process-scoped session. Renew it before it expires.
      if (binding.expiresAt - Date.now() <= retryInterval) binding = bind(identity)
      return binding
    },
    close() {
      closed = true
      clearTimeout(timer)
      return pending
    },
  }
}

// The old bearer token authenticates a configured client. Its configured
// workspace name cannot establish ownership of an exchange account.
export function createConfiguredVerifier(env, environment) {
  const clients = new WeakMap()

  async function verify(user, pair, cache) {
    const scope = pair.markets.join(',')
    const accounts = env.orderStore.accounts
    const previous = cache.get(scope)
    if (previous) {
      const session = accounts.resolveSession(environment, (await previous).token)
      if (session) return session
    }
    const pending = (async () => {
      const allowed = accounts.bindingMarkets(environment, pair.apiKey)
      const markets = pair.markets.filter(market => !allowed || allowed.includes(market))
      const identity = await verifyAccountIdentity(env, pair, markets)
      return accounts.bind(environment, { ...pair, ...identity }, { id: user.id, markets })
    })()
    cache.set(scope, pending)
    try {
      const binding = await pending
      const session = accounts.resolveSession(environment, binding.token)
      if (!session) throw new ApiError(401, 'UNAUTHORIZED', '交易凭证已更新，请重试。')
      return session
    } catch (error) {
      if (cache.get(scope) === pending) cache.delete(scope)
      throw error
    }
  }

  return async (user, request) => {
    let cache = clients.get(user)
    if (!cache) {
      cache = new Map()
      clients.set(user, cache)
    }
    const pairs = []
    if (user.apiKey) pairs.push({ apiKey: user.apiKey, apiSecret: user.apiSecret, markets: ['futures'] })
    if (user.spotApiKey) {
      if (user.apiKey === user.spotApiKey && user.apiSecret === user.spotApiSecret) pairs[0].markets.push('spot')
      else pairs.push({ apiKey: user.spotApiKey, apiSecret: user.spotApiSecret, markets: ['spot'] })
    }
    if (!pairs.length) throw new ApiError(401, 'UNAUTHORIZED', '请先连接可验证 UID 的币安账户。')
    const url = new URL(request.url)
    let market
    if (url.pathname === '/api/futures/other-trades') market = url.searchParams.get('market') ?? 'futures'
    else if (url.pathname.startsWith('/api/spot/')) market = 'spot'
    else if (url.pathname.startsWith('/api/futures/') && url.pathname !== '/api/futures/session') market = 'futures'
    const relevant = pairs.filter(pair => !market || pair.markets.includes(market))
    if (!relevant.length) throw new ApiError(403, 'MARKET_NOT_CONFIGURED', '该账户尚未配置此市场。')
    const sessions = await Promise.all(relevant.map(pair => verify(user, pair, cache)))
    if (sessions.some(session => session.id !== sessions[0].id)) {
      throw new ApiError(409, 'UID_MISMATCH', '配置中的密钥属于不同账户，请分别连接对应市场的密钥。')
    }
    return Object.assign({}, ...sessions, { markets: [...new Set(sessions.flatMap(session => session.markets))] })
  }
}
