import { readRecipient } from './alpha-dex-receipt.js'

// Pool price changes, swap direction and amounts all come from the DEX.
// The separate holder feed only affects which pools get scanned first.
const networks = new Map([
  ['1', 'eth'], ['56', 'bsc'], ['8453', 'base'], ['4663', 'robinhood'],
  ['CT_501', 'solana'], ['CT_784', 'sui-network'], ['42161', 'arbitrum'],
  ['137', 'polygon_pos'], ['43114', 'avax'], ['10', 'optimism'],
])
const minute = 60_000
const hour = 60 * minute
const pageSize = 300
const base = 'https://api.geckoterminal.com/api/v2/networks/'
const number = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
  && Number.isFinite(Number(value)) ? Number(value) : null
// Base58 and Move struct names are case sensitive.
const address = value => typeof value !== 'string' ? '' :
  /^0x[0-9a-f]+$/i.test(value) ? value.toLowerCase() : value

export function dexPools(payload, network, at) {
  if (!Array.isArray(payload?.data)) throw new Error('Invalid DEX token list')
  const pools = new Map((payload.included ?? []).filter(p => p?.type === 'pool').map(p => [p.id, p]))
  const result = new Map()
  for (const token of payload.data) {
    const contract = address(token?.attributes?.address)
    const pool = pools.get(token?.relationships?.top_pools?.data?.[0]?.id)
    const a = pool?.attributes
    // Change percentages in a pool describe the base asset only.
    if (!contract || !a?.address || pool.relationships?.base_token?.data?.id !== network + '_' + contract
      || pool.id !== network + '_' + a.address) continue
    const change = a.price_change_percentage
    const hourly = a.transactions?.h1
    result.set(contract, {
      at, network, pool: a.address, dex: pool.relationships?.dex?.data?.id ?? 'DEX',
      price: number(a.base_token_price_usd), volume: number(a.volume_usd?.h1),
      change1h: number(change?.h1), change6h: number(change?.h6), change24h: number(change?.h24),
      trades: (number(hourly?.buys) ?? 0) + (number(hourly?.sells) ?? 0),
    })
  }
  return result
}

// Keep every swap (including small sells), without counting repeated pages
// twice. A full page must overlap the previous one to preserve its coverage.
export function dexWindow(previous, data, contract, at) {
  if (!Array.isArray(data)) throw new Error('Invalid DEX swap list')
  const cutoff = at - hour
  const page = new Map()
  let earliest = at, incomplete = false
  for (const record of data) {
    const a = record?.attributes
    const time = Date.parse(a?.block_timestamp)
    if (!Number.isFinite(time) || time > at + 5000) { incomplete = true; continue }
    earliest = Math.min(earliest, time)
    if (time <= cutoff || a.is_anomalous) continue
    const buy = address(a.to_token_address) === contract
    const sell = address(a.from_token_address) === contract
    const wallet = address(a.tx_from_address)
    const usd = number(a.volume_in_usd)
    const qty = number(buy ? a.to_token_amount : a.from_token_amount)
    if (record.type !== 'trade' || !record.id || !wallet || !a.tx_hash || !a.to_token_address
      || !a.from_token_address || buy === sell || !(usd > 0 && qty > 0)) {
      incomplete = true
      continue
    }
    page.set(record.id, { wallet, time, hash: a.tx_hash, buy, usd, qty })
  }
  let since = cutoff
  if (data.length >= pageSize && earliest > cutoff) {
    since = earliest
    if (previous && previous.at <= at && [...page.keys()].some(id => previous.swaps.has(id))) {
      since = Math.max(cutoff, previous.since)
      for (const [id, trade] of previous.swaps) {
        // The page boundary can split multiple swaps in the same block.
        if (trade.time > cutoff && trade.time <= earliest && !page.has(id)) page.set(id, trade)
      }
    }
  }
  if (incomplete) since = at
  return { swaps: page, since, at, pageSpan: at - Math.max(earliest, cutoff) }
}

export function dexBuyers(window) {
  const wallets = new Map()
  for (const swap of window.swaps.values()) {
    let wallet = wallets.get(swap.wallet)
    if (!wallet) {
      wallet = { address: swap.wallet, buy: 0, sell: 0, bought: 0, sold: 0,
        buys: new Set(), sells: new Set(), firstBuyAt: Infinity, lastBuyAt: 0 }
      wallets.set(swap.wallet, wallet)
    }
    if (swap.buy) {
      wallet.buy += swap.usd
      wallet.bought += swap.qty
      wallet.buys.add(swap.hash)
      wallet.firstBuyAt = Math.min(wallet.firstBuyAt, swap.time)
      if (swap.time > wallet.lastBuyAt) {
        wallet.lastBuyAt = swap.time
        wallet.hash = swap.hash
      }
    } else {
      wallet.sell += swap.usd
      wallet.sold += swap.qty
      wallet.sells.add(swap.hash)
    }
  }
  const buyers = []
  for (const wallet of wallets.values()) {
    // A profitable round-trip or a routing loop need not add any tokens.
    if (wallet.bought <= wallet.sold || wallet.buy <= wallet.sell) continue
    buyers.push({ address: wallet.address, buy: wallet.buy, sell: wallet.sell, net: wallet.buy - wallet.sell,
      qty: wallet.bought - wallet.sold, average: wallet.buy / wallet.bought,
      buys: wallet.buys.size, sells: wallet.sells.size, hash: wallet.hash,
      firstBuyAt: wallet.firstBuyAt, lastBuyAt: wallet.lastBuyAt })
  }
  buyers.sort((a, b) => b.net - a.net)
  // Do not let one large order obscure an address buying in several clips.
  const repeated = buyers.filter(b => b.buys >= 2 && b.lastBuyAt - b.firstBuyAt >= minute)
  return { at: window.at, since: window.since, count: window.swaps.size,
    complete: window.since <= window.at - hour, buyers: repeated.slice(0, 5) }
}

// Bound the individual pool requests using only necessary conditions for the
// loosest UI filter. An unavailable price is never treated as a flat price.
function screen(pool) {
  if (!(pool.price > 0) || pool.volume == null || pool.change1h == null ||
    pool.change6h == null || pool.change24h == null) return 'missing'
  if (Math.abs(pool.change1h) > 3 || pool.change6h > 5 || pool.change24h > 8) return 'moved'
  if (pool.volume < 10_000) return 'small'
}

export function createAlphaDex(fetchPublic, signal, now = Date.now) {
  let assets = new Map()
  let pending, next = 0, retryAt = 0, quoteStreak = 0, preferShort = true
  function watch(rows) {
    const listed = new Map()
    for (const row of rows) {
      const network = networks.get(String(row.chainId))
      const contract = address(row.address)
      if (!network || !contract) continue
      const old = assets.get(row.alphaId)
      const item = old?.network === network && old.contract === contract
        ? old : { network, contract, quoteDue: 0, swapsDue: 0 }
      item.concentrated = row.holders?.share >= 80
      listed.set(row.alphaId, item)
    }
    assets = listed
  }

  async function get(path) {
    const response = await fetchPublic(new URL(base + path), {
      method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    if (!response.ok) {
      if ([403, 429].includes(response.status)) {
        retryAt = now() + Math.max(60, number(response.headers.get('Retry-After')) ?? 0) * 1000
      }
      await response.body?.cancel()
      throw new Error('DEX HTTP ' + response.status)
    }
    return response.json()
  }

  async function quotes(batch) {
    const network = batch[0].network
    const tokens = batch.map(item => encodeURIComponent(item.contract)).join(',')
    try {
      const data = await get(network + '/tokens/multi/' + tokens + '?include=top_pools')
      const pools = dexPools(data, network, now())
      for (const item of batch) {
        const pool = pools.get(item.contract)
        if (!pool || pool.pool !== item.pool?.pool) {
          item.sample = item.window = undefined
          item.swapsDue = 0
          item.priority = false
          item.swapError = false
        }
        item.pool = pool
        item.quoteError = false
        item.quoteDue = now() + 6 * minute
      }
    } catch {
      if (retryAt > now()) return
      for (const item of batch) {
        item.quoteError = true
        item.quoteDue = now() + minute
      }
    }
  }
  async function trades(item) {
    try {
      const { data } = await get(item.network + '/pools/' + encodeURIComponent(item.pool.pool) + '/trades')
      if (!data?.length) throw new Error('Missing swaps in an active pool')
      const window = dexWindow(item.window, data, item.contract, now())
      const sample = dexBuyers(window)
      const buyer = sample.buyers[0]
      const large = buyer?.net >= 10_000
      if (large && sample.complete) {
        const last = item.sample?.buyers[0]
        const recipient = (last?.hash === buyer.hash && last.recipient) ||
          await readRecipient(fetchPublic, signal, item, buyer)
        if (recipient) buyer.recipient = recipient
      }
      item.window = window
      item.sample = sample
      item.swapError = false
      // Revisit buyers and short pages before the next 300 trades push the
      // overlap out of reach. Reserve alternate turns for the regular queue.
      const span = window.pageSpan
      item.priority = large || (data.length >= pageSize && span < 20 * minute)
      item.swapsDue = now() + (large ? 3 * minute : item.priority
        ? Math.max(2 * minute, span * 0.65) : 8 * minute)
    } catch {
      if (retryAt > now()) return
      item.swapError = true
      item.priority = false
      item.swapsDue = now() + 2 * minute
    }
  }

  function poll(at) {
    if (!fetchPublic || pending || signal.aborted || at < Math.max(next, retryAt)) return
    const rows = [...assets.values()]
    const due = rows.filter(item => item.quoteDue <= at).sort((a, b) => a.quoteDue - b.quoteDue)
    const targets = rows.filter(item => item.pool && !item.quoteError && !screen(item.pool) && item.swapsDue <= at)
      .sort((a, b) => a.swapsDue - b.swapsDue || Number(b.concentrated) - Number(a.concentrated)
        || b.pool.volume - a.pool.volume)
    // Interleave a pool likely to fit in one page with a high-volume one.
    // On a cold start this yields usable results before all chains load.
    const target = (preferShort ? targets.find(item => !item.swapsDue && item.pool.trades < pageSize)
      : targets.find(item => item.priority)) ?? targets[0]
    if (!due.length && !target) return
    // One shared, paced request for the whole server, irrespective of how
    // many browsers are open. Never block Alpha's quote or signal loop.
    next = at + 11_000
    let job
    if (due.length && (!target || quoteStreak < 2)) {
      quoteStreak++
      job = quotes(due.filter(item => item.network === due[0].network).slice(0, 30))
    } else {
      quoteStreak = 0
      preferShort = !preferShort
      job = trades(target)
    }
    pending = job.finally(() => { pending = undefined })
    return pending
  }

  function read(row, at) {
    const item = assets.get(row.alphaId)
    if (!item) return { status: 'unsupported' }
    const { pool, sample } = item
    if (!pool) return { status: item.quoteError ? 'error' : item.quoteDue ? 'missing' : 'pending' }
    const expired = sample && (at - sample.at > 20 * minute || at - sample.buyers[0]?.lastBuyAt >= hour)
    const status = item.quoteError ? 'error' : at - pool.at > 10 * minute ? 'stale' : screen(pool) ??
      (item.swapError ? 'error' : !sample ? 'queued' : expired ? 'stale'
        : sample.complete ? 'ready' : 'partial')
    return { status, pool, sample }
  }

  return { watch, poll, read, retryAt: () => retryAt, close: () => pending }
}
