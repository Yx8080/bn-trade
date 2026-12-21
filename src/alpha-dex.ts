import type { AlphaRow } from './trades'

export interface AlphaHolders {
  at: number
  share: number
  price: number | null
  holders: number | null
  change1h: number | null
  change4h: number | null
  change24h: number | null
  delta1h: number | null
  delta4h: number | null
  delta24h: number | null
  since: number
  rises: number
  increase: number
  series: number[]
  rising: boolean
}

export interface DexBuyer {
  address: string
  buy: number
  sell: number
  net: number
  qty: number
  average: number
  buys: number
  sells: number
  hash: string
  firstBuyAt: number
  lastBuyAt: number
  recipient?: string
}

export interface AlphaDex {
  status: 'unsupported' | 'pending' | 'missing' | 'error' | 'moved' | 'small' | 'queued' | 'partial' | 'stale' | 'ready'
  pool?: {
    at: number
    network: string
    pool: string
    dex: string
    price: number | null
    volume: number | null
    change1h: number | null
    change6h: number | null
    change24h: number | null
    trades: number
  }
  sample?: {
    at: number
    since: number
    complete: boolean
    count: number
    buyers: DexBuyer[]
  }
}

const labels = {
  unsupported: '暂不支持', pending: '查找主池', missing: '缺少行情', error: '读取失败',
  moved: '涨跌超限', small: '成交额不足', queued: '待查成交', partial: '样本不足',
  stale: '数据过期', ready: '净买入不足',
}

export function dexBoard(rows: AlphaRow[], minimum: number, range: number, offline = false, threshold = 80) {
  const entries = rows.map(row => {
    const { pool, sample, status = 'pending' } = row.dex ?? {}
    const buyer = sample?.buyers.find(b => b.buys >= 2 && b.lastBuyAt - b.firstBuyAt >= 60_000)
    const state = offline ? 'stale' : status
    const flat = pool?.change1h != null && Math.abs(pool.change1h) <= range
    // A quote from before the buy cannot establish what happened afterwards.
    // Also reject a rebound from a cheaper entry even when the hour is flat.
    let hit = false
    let label = labels[state]
    if (state === 'ready' && !flat) label = labels.moved
    else if (state === 'ready' && !buyer) label = '未见分批'
    else if (state === 'ready' && sample?.complete && buyer && buyer.net >= minimum) {
      if (!pool?.price || pool.at < buyer.lastBuyAt) label = '待更新价格'
      else if (pool.price > buyer.average * (1 + range / 100)) label = '高于买入区间'
      else {
        hit = true
        label = '分批净买'
      }
    }
    const rank = hit ? 0 : state === 'ready' ? 1 : state === 'partial' ? 2 : state === 'queued' ? 3 : 4
    const h = offline ? null : row.holders
    const priced = h?.price != null && h.price > 0 && h.change1h != null && h.change4h != null && h.change24h != null
    const quiet = priced && Math.abs(h.change1h!) <= range && h.change4h! <= 5 && h.change24h! <= 8
    const watch = !!(quiet && h.share >= threshold)
    const holderLabel = !h ? '暂无持仓' : h.share < threshold ? '占比未达标' : !priced ? '缺少币价'
      : !quiet ? '涨跌超限' : h.rising ? '持续上升' : h.series.length < 3 ? '积累样本' : '集中横盘'
    const repeated = state === 'ready' && !!sample?.complete && !!buyer
    return { row, pool, sample, buyer, state, hit, label, rank, h, watch, holderLabel, repeated }
  }).sort((a, b) => a.rank - b.rank || (b.buyer?.net ?? 0) - (a.buyer?.net ?? 0)
    || (b.pool?.volume ?? 0) - (a.pool?.volume ?? 0) || a.row.symbol.localeCompare(b.row.symbol))
  const count = (...states: AlphaDex['status'][]) => entries.filter(e => states.includes(e.state)).length
  const holdings = [...entries].sort((a, b) => Number(b.watch) - Number(a.watch)
    || Number(!!b.h?.rising) - Number(!!a.h?.rising) || Number(b.hit) - Number(a.hit)
    || (b.h?.increase ?? 0) - (a.h?.increase ?? 0) || (b.h?.share ?? -1) - (a.h?.share ?? -1))
  const watch = holdings.filter(e => e.watch)
  return {
    holdings, watch, rising: watch.filter(e => e.h?.rising), focus: watch.filter(e => e.h?.rising || e.hit),
    repeated: watch.filter(e => e.repeated).sort((a, b) => (b.buyer?.net ?? 0) - (a.buyer?.net ?? 0)),
    measured: holdings.filter(e => e.h).length, extreme: watch.filter(e => e.h && e.h.share >= 99).length,
    entries, matches: entries.filter(e => e.hit),
    checked: count('ready'), partial: count('partial'), queued: count('queued'),
    pending: count('pending'), unavailable: count('error', 'missing', 'stale', 'unsupported'),
    excluded: count('small', 'moved'),
  }
}
export type DexBoard = ReturnType<typeof dexBoard>
