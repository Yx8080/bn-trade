const minute = 60_000
const hour = 60 * minute
const maxGap = 12 * minute

function numeric(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null
  return Number.isFinite(Number(raw)) ? Number(raw) : null
}
const tokenKey = row => row.chainId + ':' + row.address

// The Web3 feed gives a chain-specific percentage, not the identities of the
// ten holders. Keep the history with the existing persisted indicator sample.
export function sampleHolders(row, data, at, previous) {
  const key = tokenKey(row)
  const share = numeric(data.top10HoldersPercentage)
  const history = previous?.key === key
    ? previous.history.filter(([time]) => time >= at - 24 * hour - maxGap && time < at) : []
  if (!(share > 0 && share <= 100)) return { key, history, current: null }
  const delta = hours => {
    const target = at - hours * hour
    const prior = history.findLast(([time]) => time <= target)
    return prior && target - prior[0] <= maxGap ? share - prior[1] : null
  }
  // Multiple reads within one scan interval must not count as new steps.
  if (history.length && at - history.at(-1)[0] < 4 * minute) history.pop()
  history.push([at, share])
  const recent = history.filter(([time]) => time >= at - hour)
  let start = 0, rises = 0
  for (let i = 1; i < recent.length; i++) {
    if (recent[i][0] - recent[i - 1][0] > maxGap) {
      start = i
      rises = 0
    } else if (recent[i][1] - recent[i - 1][1] >= 0.01 - 1e-9) rises++
  }
  const [since, first] = recent[start]
  const current = { at, share, holders: numeric(data.holders), price: numeric(data.price),
    change1h: numeric(data.percentChange1h), change4h: numeric(data.percentChange4h),
    change24h: numeric(data.percentChange24h), delta1h: delta(1), delta4h: delta(4), delta24h: delta(24),
    since, rises, increase: share - first, series: recent.slice(start).map(([, value]) => value),
    rising: rises >= 2 && share - first >= 0.05 - 1e-9 && at - since >= 9 * minute }
  return { key, history, current }
}

export function currentHolders(row, sample, at) {
  const reading = sample?.concentration
  const current = reading?.current
  return current && reading.key === tokenKey(row) && current.at === sample.flow?.at
    && at >= current.at && at - current.at <= maxGap ? current : null
}
