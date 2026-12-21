import type { AlphaPerpetuals, AlphaRow } from './trades'
import type { AlphaAnalysis } from './alpha'

type Change = Partial<Omit<AlphaRow, 'analysis'>> & { alphaId: string; analysis?: Partial<AlphaAnalysis> }
type Delta = Omit<AlphaPerpetuals, 'rows'> & { previousAt: number; changes: Change[] }

export function applyAlphaFrame(base: AlphaPerpetuals | undefined, frame: AlphaPerpetuals | Delta): AlphaPerpetuals {
  if (!Number.isSafeInteger(frame?.updatedAt) || !frame.sources) throw Error('行情时间无效')
  if ('rows' in frame) {
    if (!Array.isArray(frame.rows) || frame.rows.some(row => !row?.alphaId || !row.contracts?.length)) {
      throw Error('行情列表无效')
    }
    return frame
  }
  if (!base || base.updatedAt !== frame.previousAt || frame.updatedAt <= base.updatedAt) throw Error('行情需要重新同步')
  const { changes, previousAt, ...meta } = frame
  const byId = new Map(changes.map(patch => [patch.alphaId, patch]))
  const rows = base.rows.map(row => {
    const update = byId.get(row.alphaId)
    if (!update) return row
    const { analysis, ...fields } = update
    byId.delete(row.alphaId)
    return { ...row, ...fields, analysis: row.analysis && analysis ? { ...row.analysis, ...analysis } : row.analysis }
  })
  if (byId.size) throw Error('币种列表已变化')
  return { ...meta, rows }
}

// Maintain a private base per connection. A manual HTTP refresh may finish
// between two deltas and must not change the base of the next patch.
export function subscribeAlphaFeed(receive: (feed: AlphaPerpetuals | null) => void) {
  let source: EventSource | undefined
  let timer: ReturnType<typeof setTimeout>
  let attempts = 0
  function reset() {
    stop()
    timer = setTimeout(connect, Math.min(15_000, 1500 * 2 ** Math.min(attempts++, 4)))
    receive(null)
  }
  function connect() {
    let base: AlphaPerpetuals | undefined
    if (typeof EventSource === 'undefined') { receive(null); return }
    try { source = new EventSource('/api/monitor/alpha-perpetuals/stream') } catch { reset(); return }
    timer = setTimeout(reset, 12_000)
    source.onmessage = event => {
      try { base = applyAlphaFrame(base, JSON.parse(event.data)) } catch { reset(); return }
      clearTimeout(timer)
      timer = setTimeout(reset, 6500)
      attempts = 0
      receive(base)
    }
    source.onerror = reset
  }
  function stop() {
    clearTimeout(timer)
    if (!source) return
    source.onmessage = source.onerror = null
    source.close()
    source = undefined
  }
  connect()
  return stop
}
