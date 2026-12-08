import { decimal, units } from '../worker/futures-sizing.js'
import { invalidData, isDecimal } from '../worker/trading.js'
import { historyWeek, readHistoryRange, tradeLookback } from './futures-history-range.js'

export async function readSettledFunding(read, positions, asOf) {
  if (!positions.length) return []
  const recentStart = asOf - historyWeek
  const scopes = positions.map(position => {
    const opened = position.partialClose?.openedAt
    const known = Number.isSafeInteger(opened) && opened >= asOf - tradeLookback && opened <= asOf
    // The income ledger identifies the contract. A hedge leg cannot be inferred from its rows.
    const scope = !known ? 'symbol' : position.positionSide === 'BOTH' ? 'position' : 'symbolSinceOpen'
    return { symbol: position.symbol, since: known ? opened : recentStart, scope }
  })
  const start = Math.min(...scopes.map(({ since }) => since))
  const rows = await readHistoryRange(read, '/fapi/v1/income', start, asOf, { incomeType: 'FUNDING_FEE' })
  const bySymbol = new Map(scopes.map(({ symbol }) => [symbol, []]))
  const ids = new Set()
  for (const row of rows) {
    const list = bySymbol.get(row?.symbol)
    if (!list) continue
    if (row.incomeType !== 'FUNDING_FEE' || !isDecimal(row.income) || typeof row.asset !== 'string' || !/^[A-Z0-9]{2,20}$/.test(row.asset)
      || !Number.isSafeInteger(row.time) || row.time < start || row.time > asOf
      || typeof row.tranId !== 'string' || !/^-?\d{1,22}$/.test(row.tranId) || ids.has(row.tranId)) throw invalidData()
    ids.add(row.tranId)
    const debit = row.income.startsWith('-')
    const value = units(debit ? row.income.slice(1) : row.income)
    list.push({ time: row.time, asset: row.asset, amount: debit ? -value : value })
  }
  return scopes.map(({ symbol, since, scope }) => {
    const entries = bySymbol.get(symbol)
    if (scope === 'position' && entries.some(row => row.time === since)) {
      // A settlement at the same millisecond as a reversal has no reliable leg on the ledger.
      scope = 'symbolSinceOpen'
    }
    const totals = new Map()
    for (const row of entries) if (row.time >= since) totals.set(row.asset, (totals.get(row.asset) ?? 0n) + row.amount)
    return { since, through: asOf, scope, amounts: [...totals].map(([asset, amount]) => ({ asset,
      amount: (amount < 0n ? '-' : '') + decimal(amount < 0n ? -amount : amount) })) }
  })
}
