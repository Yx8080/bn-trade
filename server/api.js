import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import worker from '../worker/index.js'
import { createLocalOrderDb } from '../worker/local-orders.js'
import { isBinancePortfolioId } from '../shared/lead-portfolios.js'
import { ApiError, apiErrorResponse, checkTradingEnvironment, jsonResponse } from '../worker/trading.js'
import { createBinanceTransport } from './binance-transport.js'
import { createBinanceWsApi } from './binance-ws-api.js'
import { accountUpdatesPath, createAccountUpdates } from './account-updates.js'
import { createCopyService } from './copy-service.js'
import { platformPnl } from './platform-pnl.js'
import { positionSources } from './position-sources.js'
import { futuresPositionHistory } from './futures-position-history.js'
import { createPlatformSettlement } from './platform-settlement.js'
import { accountBinding } from './account-binding.js'
import { createConfiguredVerifier, createLocalAccount } from './configured-accounts.js'
import { closedPositionsPath, createMonitorApi, manualPositionsPath, okxPositionsPath, okxStatusPath,
  positionGroupsPath } from './monitor-api.js'
import { createCloseMailService } from './close-mail.js'
import { createFundingMonitor } from './funding-monitor.js'
import { createFundingAnomalyApi } from './funding-anomaly-api.js'
import { marketPrices } from './market-prices.js'
import { marketWatchlist, marketWatchlistPath } from './market-watchlist.js'
import { createPaperFutures, paperCandlesPath, paperFuturesPath, paperWorkspaceHeader } from './paper-futures.js'

const maxBodyBytes = 8192
const maxListBytes = 67_000
const testMailPath = '/api/monitor/test-mail'
const fundingStreamPath = '/api/monitor/funding-rates/stream'
const anomalyStreamPath = '/api/monitor/funding-anomalies/stream'
const accountSessionPath = '/api/accounts/session'
const streamPaths = new Set([fundingStreamPath, anomalyStreamPath, paperCandlesPath, accountUpdatesPath])

function localSameOrigin(incoming, allowMissingOrigin = false) {
  const { host, origin, 'sec-fetch-site': site } = incoming.headers
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(incoming.socket.remoteAddress) &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host ?? '') &&
    (origin === 'http://' + host || origin === 'https://' + host || (allowMissingOrigin && !origin && site === 'same-origin')) &&
    (!site || site === 'same-origin')
}

function directLocalAccess(incoming, allowMissingOrigin) {
  return localSameOrigin(incoming, allowMissingOrigin) && !incoming.headers.forwarded &&
    !incoming.headers['x-forwarded-for'] && !incoming.headers['x-forwarded-host']
}

function fail(response, status, code, message) {
  response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify({ code, message }))
}

export function createApiMiddleware({ env, databaseFile, openWebSocket }) {
  let database
  const transport = createBinanceTransport(env)
  const openSocket = openWebSocket ?? transport.websocket
  const futuresWs = createBinanceWsApi(openSocket, 'futures')
  const spotWs = createBinanceWsApi(openSocket, 'spot')
  const paper = createPaperFutures({
    filename: databaseFile === ':memory:' ? databaseFile : join(dirname(databaseFile), 'paper-futures.sqlite'),
    fetchBinance: transport.fetch,
    openSocket,
  })
  function getDatabase() {
    if (!database) {
      mkdirSync(dirname(databaseFile), { recursive: true, mode: 0o700 })
      database = createLocalOrderDb(databaseFile)
    }
    return database
  }
  const context = {
    fetchBinance: transport.fetch,
    fetchOkx: transport.fetch,
    openMarkStream: openSocket,
    readBinanceWs(base, path, params, credentials) {
      if (base === 'https://fapi.binance.com') return futuresWs.read(path, params, credentials)
      if (base === 'https://api.binance.com') return spotWs.read(path, params, credentials)
    },
    get orderStore() { return getDatabase() },
  }
  const localAccount = createLocalAccount(context, env)
  // Keep explicitly live legacy API clients when the local account is unconfigured.
  if (!localAccount && env.BINANCE_FUTURES_ENV === 'live') context.BINANCE_FUTURES_USERS = env.BINANCE_FUTURES_USERS
  context.verifyConfiguredUser = createConfiguredVerifier(context, 'live')
  const accountUpdates = createAccountUpdates(context, futuresWs)
  const copy = createCopyService(context)
  const closeMail = createCloseMailService({ env, getStore: () => getDatabase().closeMail,
    getPortfolioIds: () => getDatabase().monitorWatchlists.ids().filter(isBinancePortfolioId), fetchBinance: context.fetchBinance })
  const monitor = createMonitorApi(context, copy.notifyPortfolio)
  const anomalies = createFundingAnomalyApi(() => getDatabase().fundingAnomalies)
  const funding = createFundingMonitor(context, anomalies)
  const settlement = createPlatformSettlement(context)
  const handlers = new Map([
    ['/api/monitor/mail-status', request => request.method === 'GET'
      ? jsonResponse({ state: closeMail ? 'enabled' : env.MONITOR_EMAIL_TO?.trim() ? 'invalid' : 'disabled' })
      : jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })],
    [testMailPath, async request => {
      if (request.method !== 'POST') return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'POST' })
      if (!closeMail) return jsonResponse({ code: 'SMTP_NOT_CONFIGURED', message: '请先配置发件邮箱、授权码和收件邮箱。' }, 503)
      try {
        const { sent, failed } = await closeMail.sendTest()
        if (failed) return jsonResponse({ message: `邮件服务器已接受 ${sent} 封，另有 ${failed} 封发送失败，请核对收件邮箱。` })
        if (sent > 1) return jsonResponse({ message: `邮件服务器已接受 ${sent} 封测试邮件，请查看各自收件箱。` })
        return jsonResponse({ message: '邮件服务器已接受测试邮件，请查看收件箱。' })
      } catch (error) { return apiErrorResponse(error) }
    }],
    ['/api/monitor/status', monitor.handle], ['/api/monitor/watchlist', monitor.handle],
    [okxStatusPath, monitor.handle], [okxPositionsPath, monitor.handle],
    ['/api/monitor/trades', monitor.handle], [closedPositionsPath, monitor.handle],
    ['/api/monitor/position-pnl', monitor.handle],
    [positionGroupsPath, monitor.handle], [manualPositionsPath, monitor.handle],
    ['/api/monitor/funding-rates', funding.handle],
    [fundingStreamPath, funding.stream],
    ['/api/monitor/funding-anomalies', anomalies.handle],
    [anomalyStreamPath, request => {
      const response = anomalies.stream(request)
      if (response.ok) funding.start()
      return response
    }],
    ['/api/monitor/market-prices', marketPrices],
    [marketWatchlistPath, marketWatchlist],
    ['/api/binance/latest-records', monitor.handle], ['/api/binance/position-history', monitor.handle],
    ['/api/accounts/bind', localAccount
      ? () => jsonResponse({ code: 'LOCAL_ACCOUNT_ENABLED', message: '当前账户由服务端 .env 配置。' }, 410)
      : accountBinding],
    [accountSessionPath, async request => {
      if (request.method === 'GET') return jsonResponse({ session: await localAccount?.getSession() ?? null })
      if (!localAccount) return accountBinding(request, context)
      return jsonResponse({ message: '请求方法无效。' }, 405, { Allow: 'GET' })
    }],
    [accountUpdatesPath, accountUpdates.handle],
    ['/api/futures/copy', copy.fetch], ['/api/futures/copy-pnl', copy.fetch],
    ['/api/futures/other-trades', copy.fetch],
    ['/api/futures/position-sources', positionSources],
    ['/api/futures/position-history', futuresPositionHistory],
    ['/api/platform/pnl', platformPnl], ['/api/platform/valuation', platformPnl],
  ])

  async function middleware(incoming, outgoing, next) {
    if (!incoming.url?.startsWith('/api/')) return next()
    try {
      const url = new URL(incoming.url, 'http://localhost')
      if (!url.pathname.startsWith('/api/')) return fail(outgoing, 404, 'NOT_FOUND', '接口不存在。')
      const paperPath = url.pathname === paperFuturesPath || url.pathname === paperCandlesPath
      if (!paperPath) {
        checkTradingEnvironment(incoming.headers['x-trading-environment'], url.searchParams)
      }
      const localSession = url.pathname === accountSessionPath && incoming.method === 'GET'
      if ((localSession || (localAccount && incoming.headers.authorization)) && !directLocalAccess(incoming, true)) {
        incoming.resume()
        return fail(outgoing, 403, 'LOCAL_ACCOUNT_ONLY', '请通过本机工作台使用交易账户。')
      }
      const testMail = url.pathname === testMailPath
      if (testMail && incoming.method === 'POST' && !localSameOrigin(incoming)) {
        incoming.resume()
        return fail(outgoing, 403, 'LOCAL_MAIL_TEST_ONLY', '请在本机工作台页面发送测试邮件。')
      }
      const listRequest = url.pathname === '/api/monitor/watchlist' || url.pathname === '/api/monitor/position-pnl'
        || url.pathname === marketWatchlistPath || url.pathname === manualPositionsPath || url.pathname === closedPositionsPath
        || url.pathname === okxPositionsPath
      const limit = listRequest ? maxListBytes : maxBodyBytes
      if (Number(incoming.headers['content-length']) > limit) {
        incoming.resume()
        return fail(outgoing, 413, 'REQUEST_TOO_LARGE', '请求内容过长。')
      }
      const chunks = []
      let bytes = 0
      for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length
        if (bytes > limit) {
          incoming.resume()
          return fail(outgoing, 413, 'REQUEST_TOO_LARGE', '请求内容过长。')
        }
        chunks.push(chunk)
      }
      if (bytes && (testMail || incoming.method === 'GET' || incoming.method === 'HEAD')) {
        return fail(outgoing, 400, 'INVALID_BODY', '此请求不接受正文。')
      }
      const headers = new Headers()
      for (const name of ['authorization', 'content-type', 'origin', 'sec-fetch-site', paperWorkspaceHeader]) {
        const value = incoming.headers[name]
        if (typeof value === 'string') headers.set(name, value)
      }
      const request = new Request(url, {
        method: incoming.method, headers, body: bytes ? Buffer.concat(chunks, bytes) : undefined,
      })
      const response = paperPath
        ? await paper.handle(request, { localAccess: directLocalAccess(incoming, request.method === 'GET') })
        : await (handlers.get(url.pathname) ?? worker.fetch)(request, context)
      if (streamPaths.has(url.pathname) && response.ok && response.body) {
        outgoing.writeHead(response.status, Object.fromEntries(response.headers))
        outgoing.flushHeaders()
        await pipeline(response.body, outgoing)
        return
      }
      const body = Buffer.from(await response.arrayBuffer())
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(body)
    } catch (error) {
      if (!outgoing.destroyed && !outgoing.headersSent) {
        incoming.resume()
        if (error instanceof ApiError) fail(outgoing, error.status, error.code, error.message)
        else fail(outgoing, 500, 'INTERNAL_ERROR', '本地交易接口暂时不可用。')
      }
    }
  }
  function closeStreams() {
    anomalies.close()
    accountUpdates.close()
    futuresWs.close()
    spotWs.close()
    return funding.close()
  }
  middleware.closeStreams = closeStreams
  middleware.close = async () => {
    await Promise.all([localAccount?.close(), monitor.close(), copy.close(), settlement.close(), closeMail?.close(), closeStreams(), paper.close()])
    database?.close()
    database = undefined
    return transport.close()
  }
  return middleware
}
