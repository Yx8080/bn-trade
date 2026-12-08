export type PaperPhase = 'running' | 'stopping' | 'stopped'
export type PaperInterval = '1m' | '5m' | '15m' | '1h'

export interface PaperSettings {
  symbol: string
  interval: PaperInterval
  initialBalance: number
  margin: number
  leverage: number
  entryBars: number
  exitBars: number
  feeBps: number
  slippageBps: number
}

export interface PaperConfig extends PaperSettings {
  notional: number
}

interface PaperEntryBasis {
  bars: number
  close: number
  high: number
  low: number
}

interface PaperFill {
  time: number
  quoteTime: number
  signalAt: number | null
  reason: 'breakout' | 'channelExit' | 'stopped'
  price: number
  bid: number
  ask: number
  mark: number
  fee: number
  basis?: PaperEntryBasis
}

export interface PaperPosition {
  direction: 'LONG' | 'SHORT'
  quantity: number
  entry: PaperFill
}

export interface PaperTrade extends PaperPosition {
  id: number
  exit: PaperFill
  grossPnl: number
  netPnl: number
  fees: number
}

export interface PaperRunSummary {
  id: number
  phase: PaperPhase
  config: PaperConfig
  startedAt: number
  endedAt: number | null
  balance: number
  equity: number
  realizedPnl: number
  unrealizedPnl: number
  fees: number
  tradeCount: number
}

interface PaperRun extends PaperRunSummary {
  feed: 'waiting' | 'online' | 'syncing' | 'unavailable'
  market: { observedAt: number; bookTime: number; markTime: number; bid: number; ask: number; mark: number } | null
  position: PaperPosition | null
  data: { first: number; last: number; count: number } | null
}

export interface PaperSnapshot {
  defaults: PaperConfig
  intervals: PaperInterval[]
  warmupBars: number
  pollMs: number
  maxLeverage: number
  active: { id: number; phase: PaperPhase; config: PaperConfig } | null
  run: PaperRun | null
  runs: PaperRunSummary[]
  nextRunsBefore: number | null
  trades: PaperTrade[]
  nextTradesBefore: number | null
}

interface PaperQuery {
  run: number | null
  runsBefore?: number
  tradesBefore?: number
}

export type PaperAction = { action: 'start'; config: PaperSettings } | { action: 'stop'; runId: number }
const path = '/api/paper-futures'
const storageKey = 'bn-trade:paper-futures-workspace:v1'
let workspaceId: string | undefined

function workspace() {
  if (workspaceId) return workspaceId
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved && /^[a-f0-9]{32}$/.test(saved)) {
      workspaceId = saved
      return saved
    }
  } catch {}
  workspaceId = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('')
  try { localStorage.setItem(storageKey, workspaceId) } catch {}
  return workspaceId
}

async function paperRequest(url: string, options: RequestInit) {
  const headers = new Headers(options.headers)
  headers.set('X-Paper-Workspace', workspace())
  const response = await fetch(url, { ...options, headers, mode: 'same-origin', credentials: 'omit', cache: 'no-store' })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(typeof error?.message === 'string' ? error.message : '模拟服务暂时不可用，请稍后重试。')
  }
  return response
}

export async function readPaperFutures(query: PaperQuery, signal: AbortSignal): Promise<PaperSnapshot> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value != null) params.set(key, String(value))
  }
  return (await paperRequest(path + '?' + params, { signal })).json()
}

export async function writePaperFutures(action: PaperAction): Promise<PaperSnapshot> {
  return (await paperRequest(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action) })).json()
}

export async function downloadPaperCandles(run: number, filename: string) {
  const response = await paperRequest(path + '/candles?run=' + run, {})
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
