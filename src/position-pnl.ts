import type { PositionAttribution } from './futures'

const fractionDigits = 18

function units(amount: string) {
  const [whole, fraction = ''] = amount.split('.')
  return BigInt(whole + fraction.padEnd(fractionDigits, '0'))
}

function addAmounts(first: string, second: string) {
  const total = units(first) + units(second)
  const magnitude = total < 0n ? -total : total
  const digits = magnitude.toString().padStart(fractionDigits + 1, '0')
  const whole = digits.slice(0, -fractionDigits)
  const fraction = digits.slice(-fractionDigits).replace(/0+$/, '')
  return (total < 0n ? '-' : '') + whole + (fraction ? '.' + fraction : '')
}

export function summarizeRealizedPnl(
  partialClose: PositionAttribution['partialClose'],
  funding: PositionAttribution['settledFunding'],
  hasOtherLeg: boolean,
) {
  if (!partialClose) return null
  const close = { asset: partialClose.asset, amount: partialClose.realizedPnl }
  const contractFunding = funding?.scope === 'symbolSinceOpen' && funding.amounts.length > 0
  if (!funding || funding.scope === 'symbol' || (contractFunding && hasOtherLeg)) {
    return { amounts: [close], basis: 'partialClose' as const }
  }

  const matchingAsset = funding.amounts.find(({ asset }) => asset === close.asset)
  const amount = matchingAsset ? addAmounts(close.amount, matchingAsset.amount) : close.amount
  return {
    amounts: [{ asset: close.asset, amount }, ...funding.amounts.filter(({ asset }) => asset !== close.asset)],
    basis: contractFunding ? 'contract' as const : 'position' as const,
  }
}
