export const defaultLeadPortfolios = [
  { id: '5075281354358777856', name: '熬鹰资本' },
  { id: '4751838302089254401', name: 'Btc星辰' },
  { id: '5108371059752839168', name: '鎏渊' },
]

const okxCode = /^(?:[A-Za-z0-9]{16}|[A-Za-z0-9]{18})$/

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
