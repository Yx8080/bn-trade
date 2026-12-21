export const defaultLeadPortfolios = [
  { id: '5075281354358777856', name: '熬鹰资本' },
  { id: '4751838302089254401', name: 'Btc星辰' },
  { id: '5108371059752839168', name: '鎏渊' },
]

const okxCode = /^(?:[A-Za-z0-9]{16}|[A-Za-z0-9]{18})$/
const walletAddress = /^0x[0-9a-f]{40}$/i

export function isBinancePortfolioId(id) {
  return typeof id === 'string' && /^\d{1,30}$/.test(id)
}

export function okxLeadCode(id) {
  if (typeof id !== 'string' || !id.startsWith('okx:')) return
  const code = id.slice(4)
  if (okxCode.test(code)) return code
}

export function parseOkxLeadId(input) {
  const value = input.trim()
  if (okxLeadCode(value)) return value
  if (okxCode.test(value)) return 'okx:' + value
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || !['okx.com', 'www.okx.com'].includes(url.host) || url.username || url.password) return
    const code = url.pathname.match(/^(?:\/[a-z-]+)?\/copy-trading\/account\/([A-Za-z0-9]+)\/?$/)?.[1]
    if (code && okxCode.test(code)) return 'okx:' + code
  } catch {
    return undefined
  }
}

export function okxLeadUrl(id) {
  const code = okxLeadCode(id)
  if (code) return `https://www.okx.com/zh-hans/copy-trading/account/${code}?tab=trade`
}

export function hyperliquidAddress(id) {
  if (typeof id !== 'string' || !id.startsWith('hyperliquid:')) return
  const address = id.slice('hyperliquid:'.length)
  if (/^0x[0-9a-f]{40}$/.test(address)) return address
}

export function parseHyperliquidId(input) {
  let value = input.trim()
  if (value.startsWith('hyperliquid:')) value = value.slice('hyperliquid:'.length)
  if (!walletAddress.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol !== 'https:' || url.host !== 'app.hyperliquid.xyz' || url.username || url.password) return
      value = url.pathname.match(/^\/explorer\/address\/([^/]+)\/?$/)?.[1] ?? ''
    } catch { return }
  }
  if (walletAddress.test(value)) return 'hyperliquid:' + value.toLowerCase()
}

export function leadSource(id) {
  if (isBinancePortfolioId(id)) return 'binance'
  if (okxLeadCode(id)) return 'okx'
  if (hyperliquidAddress(id)) return 'hyperliquid'
}

export function isLeadMailMode(mode) {
  return mode === 'open-close' || mode === 'all'
}

export function defaultLeadMailMode(source) {
  return source === 'hyperliquid' ? 'open-close' : 'all'
}

export function hyperliquidWalletUrl(address) {
  return 'https://app.hyperliquid.xyz/explorer/address/' + address
}

export function hyperliquidFillAction(fill) {
  switch (fill.direction) {
    case 'Open Long': return fill.start > 0 ? '加多' : '开多'
    case 'Open Short': return fill.start < 0 ? '加空' : '开空'
    case 'Close Long': return Math.abs(fill.start) > fill.quantity ? '减多' : '平多'
    case 'Close Short': return Math.abs(fill.start) > fill.quantity ? '减空' : '平空'
    case 'Long > Short': return '多转空'
    case 'Short > Long': return '空转多'
    default: return fill.direction || (fill.side === 'B' ? '买入' : '卖出')
  }
}

export function monitorUnderlying(source, { symbol, baseAsset }) {
  if (source === 'hyperliquid') return symbol.split(':').at(-1).toUpperCase()
  if (source === 'okx') return symbol.split('-')[0].toUpperCase()
  return (baseAsset || symbol.replace(/(?:USDT|USDC|BUSD|USD)(?:_\d+)?$/i, '') || symbol).toUpperCase()
}

export function binancePerpetual(symbol) {
  const match = /^([\p{Lu}\p{Lo}\p{Nd}]{1,60})(USDT|USDC)$/u.exec(symbol)
  if (match) return { underlying: match[1], quote: match[2] }
}
