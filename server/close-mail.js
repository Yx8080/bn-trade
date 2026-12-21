import { createHash } from 'node:crypto'
import nodemailer from 'nodemailer'
import { defaultLeadPortfolios, hyperliquidAddress, hyperliquidWalletUrl, isBinancePortfolioId,
  okxLeadCode, okxLeadUrl } from '../shared/lead-portfolios.js'
import worker from '../worker/index.js'
import { ApiError } from '../worker/trading.js'
import { exactAmount } from './observed-trades.js'

const names = new Map(defaultLeadPortfolios.map(({ id, name }) => [id, name]))
const subjectAliases = new Map([['5075281354358777856', '熬鹰']])
const actionNames = { open: '开', add: '加', reduce: '减', close: '平' }
const supportsOrderMail = id => isBinancePortfolioId(id) || Boolean(okxLeadCode(id))
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
})
const fillAmountFormat = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 15 })
const fillAverageFormat = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 })
const mailbox = /^[^@\s<>(),;]+@[^@\s<>(),;]+$/
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function mailConfig(env) {
  const to = env.MONITOR_EMAIL_TO?.trim()
  if (!to) return
  const addresses = to.split(/[,，]/).map(address => address.trim()).filter(Boolean)
  if (!addresses.length || addresses.some(address => !mailbox.test(address))) {
    throw Error('收件邮箱格式有误，请用逗号分隔多个邮箱地址。')
  }
  const recipients = [...new Map(addresses.map(address => [address.toLowerCase(), address])).values()]
  const user = env.MONITOR_EMAIL_SMTP_USER?.trim()
  const host = env.MONITOR_EMAIL_SMTP_HOST?.trim() || (user?.toLowerCase().endsWith('@qq.com') ? 'smtp.qq.com' : '')
  const pass = env.MONITOR_EMAIL_SMTP_PASSWORD
  const port = Number(env.MONITOR_EMAIL_SMTP_PORT || 465)
  const from = env.MONITOR_EMAIL_FROM?.trim() || user
  if (!host || !user || !pass || !mailbox.test(from ?? '') ||
    !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('成交邮件配置不完整，请检查 MONITOR_EMAIL_* 设置。')
  }
  return {
    recipients, from, transport: {
      host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass },
      pool: true, maxConnections: 1, maxRequeues: 0,
      connectionTimeout: 12_000, greetingTimeout: 10_000, socketTimeout: 12_000,
    },
  }
}

async function fetchTraderName(portfolioId, fetchBinance) {
  const url = new URL('http://localhost/api/binance/portfolio-detail')
  url.searchParams.set('portfolioId', portfolioId)
  const response = await worker.fetch(new Request(url), { fetchBinance })
  if (!response.ok) return
  const data = await response.json()
  const nickname = data?.code === '000000' ? data.data?.nickname : undefined
  if (typeof nickname === 'string') return nickname.replace(/\s+/g, ' ').trim()
}

function tradeMessage(portfolioId, trade, trader, action) {
  const isLong = trade.positionSide === 'LONG'
  const opening = trade.side === (isLong ? 'BUY' : 'SELL')
  const verb = actionNames[action] ?? (opening ? '开' : '平')
  const direction = verb + (isLong ? '多' : '空')
  const titleName = subjectAliases.get(portfolioId) ?? trader
  const quote = trade.quoteAsset || trade.symbol.match(/(USDT|USDC)$/)?.[1] || ''
  const amount = value => String(value) + (quote ? ' ' + quote : '')
  const text = [
    '币安带单组合出现新的' + verb + '仓成交。',
    '组合　' + trader,
    '交易对　' + trade.symbol,
    '方向　' + direction,
    '成交数量　' + [trade.executedQty, trade.baseAsset].filter(Boolean).join(' '),
    trade.avgPrice == null ? '' : '成交均价　' + amount(trade.avgPrice),
    trade.quoteQuantity == null ? '' : '成交额　' + amount(trade.quoteQuantity),
    opening || trade.totalPnl == null ? '' : '披露盈亏　' + amount(trade.totalPnl),
    '成交时间　' + timeFormat.format(trade.orderUpdateTime) + '（北京时间）',
    '组合链接　https://www.binance.com/zh-CN/copy-trading/lead-details/' + portfolioId,
  ].filter(Boolean).join('\n')
  return { subject: `${titleName} ${direction} ${trade.symbol}`, text }
}

function okxTradeMessage(portfolioId, trade, trader) {
  const { action, symbol, direction, asset, quantity, openPrice, otherPrice, pnl, before, after, orderUpdateTime } = trade
  const side = direction === 'long' ? '多' : direction === 'short' ? '空' : '仓'
  const label = actionNames[action] + side
  const change = action === 'add' || action === 'reduce'
  const price = action === 'open' ? openPrice : otherPrice
  const text = [
    '欧易带单组合仓位更新。',
    '组合　' + trader,
    '合约　' + (symbol ?? '未披露'),
    '操作　' + label,
    change ? `仓位数量　${fillAmountFormat.format(before)} → ${fillAmountFormat.format(after)} 张`
      : quantity == null ? '' : `披露数量　${fillAmountFormat.format(quantity)} 张`,
    change || price == null ? '' : (action === 'open' ? '开仓均价　' : '平仓均价　') + fillAmountFormat.format(price),
    action === 'close' && pnl != null ? '披露平仓盈亏　' + fillAmountFormat.format(pnl) + (asset ? ' ' + asset : '') : '',
    (change ? '观察时间　' : '披露时间　') + timeFormat.format(orderUpdateTime) + '（北京时间）',
    '组合链接　' + okxLeadUrl(portfolioId),
  ].filter(Boolean).join('\n')
  return { subject: `[OKX] ${trader} ${label} ${symbol ?? ''}`.trimEnd(), text }
}

function remainingQuantity(total, closed) {
  const [totalDigits, totalExponent] = exactAmount(total).split('e')
  const [closedDigits, closedExponent] = exactAmount(closed).split('e')
  const exponent = Math.min(Number(totalExponent), Number(closedExponent))
  const totalUnits = BigInt(totalDigits) * 10n ** BigInt(Number(totalExponent) - exponent)
  const closedUnits = BigInt(closedDigits) * 10n ** BigInt(Number(closedExponent) - exponent)
  return Number(`${totalUnits - closedUnits}e${exponent}`)
}

function hyperliquidMailOperations(fill) {
  const { side, start, quantity, price } = fill
  const buying = side === 'B'
  const openingSide = buying ? '多' : '空'
  const closingSide = buying ? '空' : '多'
  const closing = buying ? start < 0 : start > 0
  if (!closing) return [{ ...fill, action: (start === 0 ? '开' : '加') + openingSide }]

  const closed = Math.abs(start)
  if (quantity <= closed) return [{ ...fill, action: (quantity === closed ? '平' : '减') + closingSide }]

  const opened = remainingQuantity(quantity, closed)
  return [
    { ...fill, action: '平' + closingSide, quantity: closed, notional: price * closed },
    { ...fill, action: '开' + openingSide, start: 0, quantity: opened, notional: price * opened, pnl: null },
  ]
}

function hyperliquidFillGroups(fills) {
  const groups = []
  const latestByContractOrOrder = new Map()
  for (const fill of fills.flatMap(hyperliquidMailOperations)) {
    const { action } = fill
    const key = fill.mailOrderKey ?? fill.symbol
    let group = latestByContractOrOrder.get(key)
    if (group?.action !== action) {
      group = { symbol: fill.symbol, action, fills: [] }
      groups.push(group)
      latestByContractOrOrder.set(key, group)
    }
    group.fills.push(fill)
  }
  return groups.sort((a, b) => a.fills.at(-1).time - b.fills.at(-1).time)
}

function hyperliquidFillText({ symbol, action, fills }) {
  const latest = fills.at(-1)
  const count = fills.length
  const quantity = fills.reduce((sum, fill) => sum + fill.quantity, 0)
  const notional = fills.reduce((sum, fill) => sum + fill.notional, 0)
  const closing = fills.filter(fill => fill.side === 'A' ? fill.start > 0 : fill.start < 0)
  const disclosed = closing.filter(fill => fill.pnl != null)
  const pnl = disclosed.reduce((sum, fill) => sum + fill.pnl, 0)
  const quote = symbol.includes(':') ? '' : ' USDC'
  const amount = value => fillAmountFormat.format(value) + quote
  const pnlLabel = disclosed.length === closing.length ? '平仓盈亏　' : '已披露平仓盈亏　'
  return [
    timeFormat.format(latest.time) + '　' + action + ' ' + symbol + (count > 1 ? `（${count} 笔）` : ''),
    '成交数量　' + fillAmountFormat.format(quantity) + ' ' + symbol.split(':').at(-1),
    count > 1 ? '成交均价　' + fillAverageFormat.format(notional / quantity) + quote : '成交价　' + amount(latest.price),
    '成交额　' + amount(notional),
    disclosed.length ? pnlLabel + amount(pnl) : '',
  ].filter(Boolean).join('\n')
}

function hyperliquidEmail(job, { from, to, getPortfolioName }) {
  const wallets = new Map()
  for (const { address, fill } of job.fills) {
    if (!wallets.has(address)) {
      const name = getPortfolioName?.('hyperliquid:' + address)?.replace(/\s+/g, ' ').trim() || address
      wallets.set(address, { name, fills: [] })
    }
    wallets.get(address).fills.push(fill)
  }
  const count = job.fills.length
  const summaries = [...wallets].map(([address, { name, fills }]) => ({ address, name, groups: hyperliquidFillGroups(fills) }))
  const [{ name, groups }] = summaries
  const showActions = summaries.length === 1 && (groups.length === 1 || count === 1)
  const title = showActions ? `${name} ${groups.map(group => group.action).join(' / ')} ${groups[0].symbol}` + (count > 1 ? ` · ${count} 笔` : '')
    : `${summaries.length === 1 ? name : '监控钱包'} ${count} 笔成交`
  const sections = summaries.map(({ address, name, groups }) => [
    '组合　' + name,
    '钱包链接　' + hyperliquidWalletUrl(address),
    '',
    groups.map(hyperliquidFillText).join('\n\n'),
  ].join('\n'))
  return {
    from, to, subject: '[Hyperliquid] ' + title,
    text: [`Hyperliquid 监控钱包成交 ${count} 笔（北京时间）`, ...sections].join('\n\n'),
    messageId: '<' + digest([job.mailbox, job.batchId]) + '@bn-trade.localhost>',
  }
}

function tradeEmail(job, { from, to, trader }) {
  const message = okxLeadCode(job.portfolioId) ? okxTradeMessage(job.portfolioId, job.trade, trader)
    : tradeMessage(job.portfolioId, job.trade, trader, job.action)
  return {
    from, to, ...message,
    messageId: '<' + digest([job.mailbox, job.portfolioId, job.tradeId]) + '@bn-trade.localhost>',
  }
}

function testEmail({ from, to }, time) {
  const { id, name } = defaultLeadPortfolios[0]
  const position = { symbol: 'BTCUSDT', positionSide: 'LONG', baseAsset: 'BTC', quoteAsset: 'USDT', executedQty: 0.01 }
  const opening = tradeMessage(id, {
    ...position, side: 'BUY', avgPrice: 70000, quoteQuantity: 700, orderUpdateTime: time - 60_000,
  }, name)
  const closing = tradeMessage(id, {
    ...position, side: 'SELL', avgPrice: 70100, quoteQuantity: 701, totalPnl: 1, orderUpdateTime: time,
  }, name)
  return {
    from, to, subject: '[测试] ' + opening.subject,
    text: ['【测试】以下成交均为示例。', opening.subject + '\n' + opening.text,
      closing.subject + '\n' + closing.text].join('\n\n'),
  }
}

function testMailFailure(error) {
  if (error?.code === 'EAUTH') return new ApiError(502, 'SMTP_AUTH_FAILED', '发件邮箱认证失败，请核对邮箱地址和 SMTP 授权码。')
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS'].includes(error?.code)) {
    return new ApiError(502, 'SMTP_UNREACHABLE', '无法连接 SMTP 服务器，请检查服务器地址、端口和网络。')
  }
  return new ApiError(502, 'SMTP_TEST_FAILED', '邮件服务器未接受测试邮件，请检查 SMTP 配置和收件地址。')
}

export function createCloseMailService({ env, getStore, getHyperliquidMailStore, getHyperliquidUsdcRates,
  getPortfolioIds, getPortfolioName, fetchBinance, createTransport = nodemailer.createTransport, now = Date.now }) {
  let config
  try { config = mailConfig(env) }
  catch (error) { console.warn(error.message); return }
  if (!config) return

  const transporter = createTransport(config.transport)
  const recipients = config.recipients.map((to, index) => ({
    to, number: index + 1, mailboxId: digest(to.toLowerCase()), retryAt: 0, active: undefined,
  }))
  const mailboxIds = recipients.map(recipient => recipient.mailboxId)
  const traderNames = new Map()
  let syncedWallets
  let stopped = false
  let hyperliquidActive
  let hyperliquidRequested = false
  let conversionActive
  let testSend
  const newsSends = new Set()
  let nextTestAt = 0

  function traderName(portfolioId) {
    const code = okxLeadCode(portfolioId)
    if (code) return getPortfolioName?.(portfolioId)?.replace(/\s+/g, ' ').trim() || code
    const known = names.get(portfolioId)
    if (known || !fetchBinance) return known ?? portfolioId
    const at = now()
    const cached = traderNames.get(portfolioId)
    if (cached?.expiresAt > at) return cached.name
    const entry = { expiresAt: at + 300_000, name: undefined }
    entry.name = fetchTraderName(portfolioId, fetchBinance).then(name => {
      if (name) entry.expiresAt = now() + 86_400_000
      return name || portfolioId
    }, () => portfolioId)
    traderNames.set(portfolioId, entry)
    return entry.name
  }

  async function sendTest() {
    if (stopped) throw new ApiError(503, 'SMTP_STOPPED', '工作台正在关闭。')
    const at = now()
    if (testSend || at < nextTestAt) {
      const error = new ApiError(429, 'SMTP_TEST_LIMIT', '请间隔至少 30 秒再发送测试邮件。')
      error.headers = { 'Retry-After': String(Math.max(1, Math.ceil((nextTestAt - at) / 1_000))) }
      throw error
    }
    nextTestAt = at + 30_000
    testSend = Promise.allSettled(recipients.map(async ({ to }) =>
      transporter.sendMail(testEmail({ from: config.from, to }, at))))
    try {
      const results = await testSend
      const failures = results.filter(result => result.status === 'rejected')
      const sent = results.length - failures.length
      if (!sent) throw testMailFailure(failures[0].reason)
      return { sent, failed: failures.length }
    } finally { testSend = undefined }
  }

  async function run(recipient) {
    const store = getStore()
    // Keep the network request outside the DB transaction and independent of
    // Binance collection and order execution.
    for (let sent = 0; sent < 5 && !stopped; sent++) {
      const job = store.claim(recipient.mailboxId, getPortfolioIds().filter(supportsOrderMail), now())
      if (!job) return
      try {
        const trader = await traderName(job.portfolioId)
        await transporter.sendMail(tradeEmail(job, { from: config.from, to: recipient.to, trader }))
      } catch (error) {
        const failedAt = now()
        const retrying = store.retry(job, failedAt)
        recipient.retryAt = failedAt + 15_000
        const code = typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code) ? error.code : ''
        const detail = [job.trade.symbol, `成交 ${timeFormat.format(job.trade.orderUpdateTime)}（北京时间）`,
          `记录 ${job.tradeId.slice(0, 12)}`, `收件人 ${recipient.number}`, `第 ${job.attempts} 次`].join(' · ')
        console.warn(retrying ? '成交邮件发送失败，稍后将重试一次。' : '成交邮件发送失败，重试已结束。', code, detail)
        return
      }
      store.sent(job, now())
    }
  }

  function syncHyperliquid() {
    if (stopped || !getHyperliquidMailStore) return
    try {
      const addresses = getPortfolioIds().map(hyperliquidAddress).filter(Boolean).sort()
      const key = addresses.join(',')
      if (key !== syncedWallets) {
        getHyperliquidMailStore().sync(mailboxIds, addresses, now())
        syncedWallets = key
      }
    } catch { console.warn('Hyperliquid 邮件监控组合同步失败，稍后将重试。') }
  }

  function syncWatchlists() {
    if (stopped) return
    syncHyperliquid()
    try { getStore().sync(mailboxIds, getPortfolioIds().filter(supportsOrderMail), now()) }
    catch { console.warn('成交邮件监控组合尚未同步，稍后将重试。') }
  }

  async function sendHyperliquid(store, recipient) {
    const job = store.claim(recipient.mailboxId, now())
    if (!job) return false
    try {
      await transporter.sendMail(hyperliquidEmail(job, { from: config.from, to: recipient.to, getPortfolioName }))
    } catch (error) {
      const code = /^E[A-Z_]+$/.test(error?.code ?? '') ? error.code : 'SMTP_ERROR'
      const response = Number.isInteger(error?.responseCode) ? ' ' + error.responseCode : ''
      const retrying = store.retry(job, now(), code + response)
      console.warn(retrying ? 'Hyperliquid 成交邮件待重试。' : 'Hyperliquid 成交邮件停止重试。',
        code + response, `收件人 ${recipient.number} 第 ${job.attempts} 次`)
      return true
    }
    store.sent(job, now())
    return true
  }

  function drainHyperliquid() {
    if (stopped || !getHyperliquidMailStore) return
    hyperliquidRequested = true
    hyperliquidActive ??= (async () => {
      const store = getHyperliquidMailStore()
      while (hyperliquidRequested && !stopped) {
        hyperliquidRequested = false
        for (const recipient of recipients) {
          if (stopped) break
          if (await sendHyperliquid(store, recipient)) hyperliquidRequested = true
        }
      }
    })().catch(() => console.warn('Hyperliquid 邮件队列暂时不可用，稍后将重试。'))
      .finally(() => {
        hyperliquidActive = undefined
        if (hyperliquidRequested && !stopped) void drainHyperliquid()
      })
    return hyperliquidActive
  }

  function wakeHyperliquid() {
    const sending = drainHyperliquid()
    if (stopped || !getHyperliquidMailStore || !getHyperliquidUsdcRates) return sending
    conversionActive ??= (async () => {
      const store = getHyperliquidMailStore()
      const symbols = store.unvaluedSymbols(now())
      if (!symbols.length) return
      const rates = await getHyperliquidUsdcRates(symbols)
      if (!stopped && store.valueShortOrders(rates, now())) await drainHyperliquid()
    })().catch(() => console.warn('Hyperliquid 大额成交换算暂时不可用，稍后将重试。'))
      .finally(() => { conversionActive = undefined })
    return Promise.all([sending, conversionActive])
  }

  function poll() {
    if (stopped) return
    syncHyperliquid()
    const binance = recipients.map(recipient => {
      if (!recipient.active && now() >= recipient.retryAt) {
        recipient.active = run(recipient).catch(() => console.warn('成交邮件队列暂时不可用，稍后将重试。'))
          .finally(() => { recipient.active = undefined })
      }
      return recipient.active
    })
    return Promise.all([...binance, wakeHyperliquid()])
  }
  const timer = setInterval(poll, 5_000)
  timer.unref()
  void poll()
  return {
    poll,
    wakeHyperliquid,
    sendTest,
    async sendNews({ subject, text }) {
      if (stopped) throw new Error('邮件服务已关闭。')
      const active = Promise.allSettled(recipients.map(async ({ to }) =>
        transporter.sendMail({ from: config.from, to, subject, text })))
      newsSends.add(active)
      try {
        if ((await active).some(result => result.status === 'rejected')) throw new Error('快讯邮件发送失败。')
      } finally { newsSends.delete(active) }
    },
    syncWatchlists,
    hyperliquidStatus: () => getHyperliquidMailStore?.().status(mailboxIds, now()),
    async close() {
      stopped = true
      clearInterval(timer)
      await Promise.allSettled([...recipients.map(recipient => recipient.active), hyperliquidActive, conversionActive, testSend, ...newsSends])
      transporter.close?.()
    },
  }
}
