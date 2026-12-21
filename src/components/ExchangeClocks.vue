<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { formatTradeTime, getExchangeClocks, type ExchangeClock, type ExchangeClocks } from '../trades'

const venues = [
  { id: 'binance', label: '币安', source: '币安合约服务器校时' },
  { id: 'hyperliquid', label: 'HY', source: 'Hyperliquid 用响应时间范围核对 UTC，通过时共用币安的毫秒基准' },
] as const
const labels: Record<ExchangeClock['state'], string> = {
  synced: '已校时', verified: '已核对', shared: '共用币安', coarse: '秒级估时', holdover: '沿用上次', local: '待校时',
}
const sample = shallowRef<{ clocks: ExchangeClocks; origin: number; tick: number }>()
const tick = ref(0)
const failed = ref(false)
const readings = computed(() => venues.map(({ id, label, source }) => {
  const anchor = sample.value
  const clock = anchor?.clocks[id]
  const state = clock?.state ?? 'local'
  const late = anchor && tick.value - anchor.tick > 12000
  const offline = failed.value || late
  const time = anchor && clock && state !== 'local' && tick.value - anchor.tick <= 120000
    ? Math.round(anchor.origin + tick.value) + clock.offsetMs : null
  const date = time == null ? '' : formatTradeTime(time)
  const status = offline ? '连接中断' : labels[state]
  const offset = clock && state !== 'local' ? ' · 相对电脑 ' + (clock.offsetMs > 0 ? '+' : '') + clock.offsetMs + ' ms' : ''
  return { id, label, status, date: date.slice(0, 10), time: date.slice(11) || '--:--:--',
    ms: time != null && state !== 'coarse' ? String(time % 1000).padStart(3, '0') : '---',
    ready: !offline && (state === 'synced' || state === 'verified'),
    title: source + ' · 北京时间 · ' + status + offset + (clock?.rttMs != null ? ' · 往返 ' + clock.rttMs + ' ms' : '') }
}))
const date = computed(() => (readings.value.find(r => r.date)?.date ?? '').replaceAll('-', '.'))

let request: AbortController | undefined
let timer: number
let poll: number
async function sync() {
  const controller = new AbortController()
  request = controller
  const sent = performance.now()
  try {
    const clocks = await getExchangeClocks(controller.signal)
    if (controller.signal.aborted) return
    const received = performance.now()
    if (received - sent > 300 || !Number.isSafeInteger(clocks.sampledAt)) throw Error('Slow clock read')
    // Anchor both displays to the same local API response, independent of
    // browser clock changes and delayed rendering in a background tab.
    sample.value = { clocks, origin: clocks.sampledAt - (sent + received) / 2, tick: received }
    tick.value = received
    failed.value = false
  } catch {
    if (!controller.signal.aborted) failed.value = true
  } finally {
    if (!controller.signal.aborted) {
      const waiting = failed.value || venues.some(v => sample.value?.clocks[v.id].state === 'local')
      poll = window.setTimeout(sync, waiting ? 1500 : 5000)
    }
  }
}
function stop() {
  request?.abort()
  window.clearTimeout(poll)
  window.clearInterval(timer)
}
function resume() {
  stop()
  if (document.hidden) return
  tick.value = performance.now()
  timer = window.setInterval(() => { tick.value = performance.now() }, 50)
  void sync()
}
onMounted(() => {
  document.addEventListener('visibilitychange', resume)
  resume()
})
onUnmounted(() => {
  document.removeEventListener('visibilitychange', resume)
  stop()
})
</script>

<template>
  <div class="exchange-clocks" role="timer" aria-label="交易所服务器时间，北京时间">
    <div class="clock-date"><span>北京时间</span>{{ date || 'UTC+8' }}</div>
    <div v-for="item in readings" :key="item.id" class="venue" :title="item.title">
      <div class="caption"><i :class="{ ready: item.ready }" />{{ item.label }}服务器<small>{{ item.status }}</small></div>
      <time>{{ item.time }}<span>.{{ item.ms }}</span></time>
    </div>
  </div>
</template>

<style scoped>
.exchange-clocks { display: flex; align-items: center; gap: 18px; color: var(--muted); font-variant-numeric: tabular-nums;
  white-space: nowrap; line-height: 1.2; font-size: 12px; }
.clock-date, .venue { display: grid; gap: 4px; }
.clock-date { text-align: right; }
.venue { padding-left: 18px; border-left: 1px solid var(--line); min-width: 136px; }
.caption { display: flex; align-items: center; gap: 5px; }
.caption i { width: 6px; height: 6px; border-radius: 50%; background: #b37517; }
.caption .ready { background: #1a9169; }
small { font-size: 10px; margin-left: auto; }
time { color: var(--ink); font-size: 18px; letter-spacing: .02em; font-weight: 650; }
time span { color: var(--muted); font-size: 14px; font-weight: 500; }
@media (max-width: 790px) {
  .clock-date { display: none; }
  .exchange-clocks { gap: 12px; }
  .venue { min-width: 0; padding: 0; border: 0; }
  .venue + .venue { padding-left: 12px; border-left: 1px solid var(--line); }
  .caption { gap: 4px; font-size: 11px; }
  time { font-size: 16px; }
  time span { font-size: 13px; }
}
@media (max-width: 420px) {
  .exchange-clocks { width: 100%; justify-content: space-evenly; }
  .venue + .venue { padding-left: 22px; }
}
</style>
