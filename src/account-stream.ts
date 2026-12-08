export interface AccountUpdate {
  state: 'connecting' | 'live' | 'reconnecting'
  update?: 'account' | 'funding'
}

export function subscribeAccountUpdates(token: string, receive: (event: AccountUpdate) => void) {
  let current: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let attempts = 0
  let stopped = false

  async function connect() {
    const controller = new AbortController()
    current = controller
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let watchdog: ReturnType<typeof setTimeout> | undefined
    let authorized = true
    const expectData = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => controller.abort(), 28_000)
    }
    try {
      expectData()
      const response = await fetch('/api/futures/account/stream', { signal: controller.signal, cache: 'no-store',
        headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' } })
      authorized = response.status !== 401 && response.status !== 403
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel()
        throw new Error('Account stream unavailable')
      }
      reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (!stopped) {
        const { done, value } = await reader.read()
        if (done) break
        expectData()
        buffer += decoder.decode(value, { stream: true })
        if (buffer.length > 64_000) throw new Error('Invalid account stream packet')
        let boundary: number
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          if (!frame.startsWith('data: ')) continue
          let event: AccountUpdate
          try { event = JSON.parse(frame.slice(6)) } catch { continue }
          if (event?.state !== 'connecting' && event?.state !== 'live' && event?.state !== 'reconnecting') continue
          if (event.state === 'live') attempts = 0
          receive(event)
        }
      }
    } catch {
      // The caller keeps its account snapshot and enables its fallback refresh during a disconnect.
    } finally {
      clearTimeout(watchdog)
      await reader?.cancel().catch(() => undefined)
      if (!stopped) {
        receive({ state: 'reconnecting' })
        if (authorized) retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5)))
      }
    }
  }

  void connect()
  return () => { stopped = true; clearTimeout(retry); current?.abort() }
}
