import { onMounted, onUnmounted, shallowReactive } from 'vue'
import { formatTradeTime } from './trades'

export const channelNames = { announcements: '币安英文公告', contracts: '币安合约', instruments: '欧易现货与永续' }
export const channelStates = { connecting: '连接中', live: '已订阅', reconnecting: '重连中', missing: '未配置密钥', rejected: '订阅失败，等待重试' }
type Channel = keyof typeof channelNames
export interface NewsEvent {
  id: string
  source: 'binance' | 'okx'
  channel: Channel
  title: string
  category: string
  body: string
  receivedAt: number
  publishedAt: number | null
}
interface Status {
  channels: Record<Channel, keyof typeof channelStates>
  persistent: boolean
  mail: boolean | null
  mailFailed: boolean
}
interface Feed extends Status {
  connection: 'connecting' | 'live' | 'reconnecting'
  items: NewsEvent[]
  notification?: NewsEvent
  selected?: NewsEvent
  unread: number
  desktop: boolean
  savingMail: boolean
  error: string
}
export function newsTime(at: number) {
  return formatTradeTime(at).slice(5) + '.' + String(at % 1000).padStart(3, '0')
}
const desktopKey = 'trade.news.desktop'
export function useLiveNews() {
  const feed = shallowReactive<Feed>({
    connection: 'connecting', items: [], unread: 0, desktop: false, savingMail: false, error: '',
    persistent: true, mail: null, mailFailed: false,
    channels: { announcements: 'connecting', contracts: 'connecting', instruments: 'connecting' },
  })
  let stream: EventSource | undefined
  let watchdog: number
  let initialized = false
  let stopped = false
  function dismiss() {
    feed.notification = undefined
    feed.unread = 0
  }
  function show(item: NewsEvent) {
    feed.selected = item
    if (feed.notification?.id === item.id) dismiss()
  }
  function notify(items: NewsEvent[]) {
    const [item] = items
    if (!item) return
    feed.notification = item
    feed.unread += items.length
    if (!feed.desktop || !document.hidden) return
    try {
      const notice = new Notification(channelNames[item.channel] + ' · ' + item.category, {
        body: item.title, tag: item.id,
      })
      notice.onclick = () => { window.focus(); show(item); notice.close() }
    } catch { feed.error = '浏览器未能显示桌面通知，请检查通知权限。' }
  }
  function reconnect() {
    if (stopped) return
    stream?.close()
    clearTimeout(watchdog)
    feed.connection = 'reconnecting'
    watchdog = window.setTimeout(connect, 1500)
  }
  function connect() {
    if (stopped) return
    if (typeof EventSource === 'undefined') { feed.connection = 'reconnecting'; return }
    try { stream = new EventSource('/api/monitor/market-news/stream') } catch { reconnect(); return }
    watchdog = window.setTimeout(reconnect, 12_000)
    stream.onerror = reconnect
    stream.onmessage = event => {
      let data: Partial<Status> & { items?: NewsEvent[]; events?: NewsEvent[] }
      try { data = JSON.parse(event.data) } catch { reconnect(); return }
      clearTimeout(watchdog)
      watchdog = window.setTimeout(reconnect, 40_000)
      feed.connection = 'live'
      if (data.channels) {
        feed.channels = data.channels
        feed.persistent = !!data.persistent
        feed.mail = data.mail ?? null
        feed.mailFailed = !!data.mailFailed
      }
      const batch = data.items ?? data.events
      if (!Array.isArray(batch)) return
      const seen = new Set(feed.items.map(item => item.id))
      const fresh = batch.filter(item => !seen.has(item.id))
      feed.items = data.items ?? [...fresh, ...feed.items].slice(0, 100)
      // The first frame is history. On reconnect, surface only previously unseen recent events.
      if (initialized) notify(fresh.filter(item => Date.now() - (item.publishedAt ?? item.receivedAt) < 300_000))
      initialized = true
    }
  }
  async function toggleDesktop() {
    feed.error = ''
    try {
      if (!feed.desktop && (typeof Notification === 'undefined' || await Notification.requestPermission() !== 'granted')) {
        feed.error = '请在浏览器中允许桌面通知。'
        return
      }
      feed.desktop = !feed.desktop
      localStorage.setItem(desktopKey, feed.desktop ? '1' : '0')
    } catch { feed.error = '当前浏览器无法保存通知设置。' }
  }
  async function toggleMail() {
    if (feed.mail == null || feed.savingMail) return
    feed.savingMail = true
    feed.error = ''
    try {
      const response = await fetch('/api/monitor/market-news/alerts', { method: 'PUT',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !feed.mail }),
        signal: AbortSignal.timeout(6000) })
      const result = await response.json()
      if (!response.ok || typeof result.enabled !== 'boolean') throw Error()
      feed.mail = result.enabled
    } catch { feed.error = '快讯邮件设置未确认，请检查本地服务。' }
    finally { feed.savingMail = false }
  }
  onMounted(() => {
    try { feed.desktop = localStorage.getItem(desktopKey) === '1' && Notification.permission === 'granted' } catch { /* Optional. */ }
    connect()
  })
  onUnmounted(() => {
    stopped = true
    clearTimeout(watchdog)
    stream?.close()
  })
  return { feed, dismiss, show, toggleDesktop, toggleMail }
}
export type LiveNews = ReturnType<typeof useLiveNews>
