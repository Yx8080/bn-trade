import { isDeepStrictEqual } from 'node:util'

export const alphaStreamPath = '/api/monitor/alpha-perpetuals/stream'
const encoder = new TextEncoder()
const encode = data => encoder.encode('data: ' + JSON.stringify(data) + '\n\n')

// Reuse the existing local event-stream transport. Send the full list once,
// then only changed fields (in particular, don't resend 7 days of candles).
function diff(before, after, skip) {
  const patch = {}
  for (const key of Object.keys(after)) {
    if (key !== skip && !isDeepStrictEqual(before[key], after[key])) patch[key] = after[key]
  }
  for (const key of Object.keys(before)) {
    if (key !== skip && !Object.hasOwn(after, key)) patch[key] = null
  }
  return patch
}

export function alphaChanges(previous, current) {
  const { rows, ...meta } = current
  if (!previous || previous.rows.length !== rows.length) return current
  const changes = []
  for (const [i, row] of rows.entries()) {
    const old = previous.rows[i]
    if (old.alphaId !== row.alphaId || !!old.analysis !== !!row.analysis) return current
    const patch = diff(old, row, 'analysis')
    if (row.analysis) {
      const analysis = diff(old.analysis, row.analysis)
      if (Object.keys(analysis).length) patch.analysis = analysis
    }
    if (Object.keys(patch).length) changes.push({ alphaId: row.alphaId, ...patch })
  }
  return { ...meta, previousAt: previous.updatedAt, changes }
}

export function createAlphaPush() {
  const listeners = new Map()
  function stream(current) {
    let subscriber
    const body = new ReadableStream({
      start(controller) {
        subscriber = controller
        controller.enqueue(encoder.encode('retry: 1500\n\n'))
        if (current) controller.enqueue(encode(current))
        listeners.set(controller, !!current)
      },
      cancel() { listeners.delete(subscriber) },
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } })
  }

  function publish(previous, current) {
    let full, delta
    for (const [listener, synced] of listeners) {
      if (listener.desiredSize <= 0) {
        listeners.set(listener, false)
        continue
      }
      // A client that missed a patch due to backpressure needs a fresh base.
      if (synced) listener.enqueue(delta ??= encode(alphaChanges(previous, current)))
      else listener.enqueue(full ??= encode(current))
      listeners.set(listener, true)
    }
  }

  function close() {
    for (const listener of listeners.keys()) listener.close()
    listeners.clear()
  }
  return { stream, publish, close }
}
