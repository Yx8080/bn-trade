import { createHash } from 'node:crypto'
import nodemailer from 'nodemailer'
import { defaultLeadPortfolios } from '../shared/lead-portfolios.js'
import worker from '../worker/index.js'
import { ApiError } from '../worker/trading.js'

const names = new Map(defaultLeadPortfolios.map(({ id, name }) => [id, name]))
const subjectAliases = new Map([['5075281354358777856', '熬鹰']])
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
})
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

function tradeMessage(portfolioId, trade, trader) {
  const isLong = trade.positionSide === 'LONG'
  const opening = trade.side === (isLong ? 'BUY' : 'SELL')
  const direction = (opening ? '开' : '平') + (isLong ? '多' : '空')
  const titleName = subjectAliases.get(portfolioId) ?? trader
  const quote = trade.quoteAsset || trade.symbol.match(/(USDT|USDC)$/)?.[1] || ''
  const amount = value => String(value) + (quote ? ' ' + quote : '')
  const text = [
    '币安带单组合出现新的' + (opening ? '开仓' : '平仓') + '成交。',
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

function tradeEmail(job, { from, to, trader }) {
  return {
    from, to, ...tradeMessage(job.portfolioId, job.trade, trader),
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

export function createCloseMailService({ env, getStore, getPortfolioIds, fetchBinance,
  createTransport = nodemailer.createTransport, now = Date.now }) {
  let config
  try { config = mailConfig(env) }
  catch (error) { console.warn(error.message); return }
  if (!config) return

  const transporter = createTransport(config.transport)
  const recipients = config.recipients.map((to, index) => ({
    to, number: index + 1, mailboxId: digest(to.toLowerCase()), retryAt: 0, active: undefined,
  }))
  const traderNames = new Map()
  let stopped = false
  let testSend
  let nextTestAt = 0

  function traderName(portfolioId) {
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
      const job = store.claim(recipient.mailboxId, getPortfolioIds(), now())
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

  function poll() {
    if (stopped) return
    return Promise.all(recipients.map(recipient => {
      if (!recipient.active && now() >= recipient.retryAt) {
        recipient.active = run(recipient).catch(() => console.warn('成交邮件队列暂时不可用，稍后将重试。'))
          .finally(() => { recipient.active = undefined })
      }
      return recipient.active
    }))
  }
  const timer = setInterval(poll, 5_000)
  timer.unref()
  void poll()
  return {
    poll,
    sendTest,
    async close() {
      stopped = true
      clearInterval(timer)
      await Promise.allSettled([...recipients.map(recipient => recipient.active), testSend])
    },
  }
}
