import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { EnvHttpProxyAgent, WebSocket } from 'undici'

const run = promisify(execFile)

async function windowsProxyFor(origin) {
  // Ask Windows for this origin so its proxy bypass list and per-host rules apply.
  // Only the origin is needed, including for signed requests.
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$target = [Uri]$env:BN_TRADE_PROXY_ORIGIN',
    '$proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy($target)',
    'if ($proxy -and $proxy -ne $target) { $proxy.AbsoluteUri }',
  ].join('\n')
  try {
    const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { SystemRoot: process.env.SystemRoot, BN_TRADE_PROXY_ORIGIN: origin },
      timeout: 3500, windowsHide: true,
    })
    return stdout.trim()
  } catch {
    console.warn('无法读取 Windows 系统代理，将尝试直连交易所。可通过 HTTPS_PROXY 指定服务端代理。')
    return ''
  }
}

export function createBinanceTransport(env, systemProxyFor = process.platform === 'win32' ? windowsProxyFor : undefined) {
  const httpProxy = env.http_proxy || env.HTTP_PROXY || ''
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY || httpProxy
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? ''
  const dispatchers = new Map()

  async function createDispatcher(origin) {
    const systemProxy = !httpsProxy && noProxy.trim() !== '*' && systemProxyFor ? await systemProxyFor(origin) : ''
    return new EnvHttpProxyAgent({ httpProxy, httpsProxy: httpsProxy || systemProxy, noProxy })
  }

  function dispatcherFor(origin) {
    if (!dispatchers.has(origin)) dispatchers.set(origin, createDispatcher(origin))
    return dispatchers.get(origin)
  }

  return {
    async fetch(url, init, onRequestSent) {
      const pool = await dispatcherFor(url.origin)
      // 只跟踪本次请求。连接池排队和建连发生在调用 fetch 与本地写出之间。
      const dispatcher = onRequestSent ? {
        dispatch(options, handler) {
          const sent = handler.onRequestSent
          handler.onRequestSent = () => {
            onRequestSent()
            sent?.call(handler)
          }
          return pool.dispatch(options, handler)
        },
      } : pool
      return fetch(url, { ...init, dispatcher })
    },
    async websocket(address, announcementKey) {
      const url = new URL(address)
      if (url.protocol !== 'wss:' || url.username || url.password) throw new Error('行情连接需要公开的 WSS 地址。')
      if (announcementKey && (url.origin !== 'wss://api.binance.com' || url.pathname !== '/sapi/wss')) {
        throw new Error('公告密钥仅可用于币安公告频道。')
      }
      const dispatcher = await dispatcherFor('https://' + url.host)
      return new WebSocket(url.href, { dispatcher, ...(announcementKey && { headers: { 'X-MBX-APIKEY': announcementKey } }) })
    },
    close() {
      return Promise.allSettled([...dispatchers.values()].map(async pending => (await pending).close()))
    },
  }
}

// 资金费订单独享 HTTP 连接池。只用公开时间接口预热，任何情况下发单都不等待探测。
export function createFundingOrderRest(transport, now) {
  let probe
  let pending
  let retryAt = 0
  function warm(target) {
    const at = now()
    if (pending || at < retryAt || target - at > 2500 || target - at < 1000 || probe?.target === target) return
    probe = { target, startedAt: at }
    pending = transport.fetch(new URL('https://fapi.binance.com/fapi/v1/time'), {
      method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(900),
    }).then(async response => {
      if (response.status === 418 || response.status === 429) {
        retryAt = now() + Math.max(60000, (Number(response.headers.get('retry-after')) || 0) * 1000)
      }
      if (response.ok && Number.isSafeInteger((await response.json()).serverTime)) probe.readyAt = now()
      else { await response.body?.cancel(); probe.failedAt = now() }
    }).catch(() => { probe.failedAt = now() }).finally(() => { pending = undefined })
    return pending
  }
  return { warm, fetch: transport.fetch, snapshot: target => probe?.target === target ? { ...probe } : undefined,
    async close() { await pending; await transport.close() } }
}
