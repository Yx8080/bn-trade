<script setup lang="ts">
import { computed, ref } from 'vue'
import type { LiveRow, OrderTrace } from '../funding-live'
import { ms, relativeMs } from '../funding-timing'
import { formatTradeTimeMs } from '../trades'

const props = defineProps<{ row: LiveRow }>()
const expanded = ref(false)
function onToggle(event: Event) {
  expanded.value = (event.currentTarget as HTMLDetailsElement).open
}
const fallback = {
  connecting: '正在连接', checking: '探测还未返回', disconnected: '连接已断开',
  buffered: '仍有待写数据', unverified: '连接未通过验证', expired: '验证已过期', unavailable: '通道不可用',
}
const time = (at: number) => formatTradeTimeMs(at).slice(11)
const duration = (start?: number, end?: number) => start != null && end != null && end >= start ? ms(end - start) : '—'
const earlier = computed(() => props.row.closeIssues?.filter(i => i.timing && i.clientOrderId !== props.row.closeId) ?? [])

function stages(id: 'entry' | 'exit', trace: OrderTrace) {
  const row = props.row
  const entry = id === 'entry'
  const target = entry ? row.openAt : row.closeAt
  const channel = row[`${id}Channel`]
  const journal = row[`${id}SentAt`]
  const ack = row[`${id}AckAt`]
  const warm = trace.warm
  const write = channel === 'ws' ? trace.dispatchedAt : trace.writtenAt
  const fills = row.pnl?.fillTimes?.[id]
  const multiple = !entry && (row.attempts ?? 0) > 1
  const last = fills?.last
  const steps: { name: string; at?: number; elapsed: string }[] = []
  function add(name: string, start?: number, at?: number, required = false) {
    if (expanded.value && (at != null || required)) steps.push({ name, at, elapsed: duration(start, at) })
  }
  if (warm) {
    add('WS 建连', warm.connectAt, warm.openedAt)
    add('最近一次盘口验证', warm.sentAt, warm.readyAt)
    add('预热失败', warm.startedAt, warm.failedAt)
  }
  const rest = trace.restWarm
  if (rest) add(rest.failedAt ? 'REST 预热失败' : 'REST 预热', rest.startedAt, rest.readyAt ?? rest.failedAt, true)
  if (entry) {
    add('选币及开仓检查', trace.startedAt, trace.inspectedAt)
    add('设置杠杆', trace.inspectedAt, trace.leverageAt)
    add('复核持仓与模式', trace.recheckAt, trace.preparedAt)
  } else add('平仓准备', trace.startedAt, trace.preparedAt)
  add('计划到触发', target, trace.triggeredAt)
  if (channel === 'ws') add('签名', trace.signAt, trace.signedAt)
  add('本地订单记录', journal, trace.journaledAt)
  if (channel === 'rest') {
    add('签名', trace.signAt, trace.signedAt)
    add('REST 排队及写出', trace.dispatchedAt, trace.writtenAt)
  }
  add(channel === 'ws' ? '触发到 WS 提交' : '触发到 REST 写出', trace.triggeredAt, write, true)
  add('本地提交到币安创建', write, trace.createdAt, true)
  if (!multiple) add('创建到首笔成交', trace.createdAt, fills?.first)
  if (last) add('创建到末笔成交', trace.createdAt, last)
  else add('创建到订单更新', trace.createdAt, trace.exchangeAt)
  if (trace.headersAt) add('REST 写出到响应头', write, trace.headersAt)
  if (trace.lookups || trace.failedAt) {
    add('提交到首次响应', write, trace.responseAt)
    add('提交到异常', write, trace.failedAt)
    add('原单核对（' + trace.lookups + ' 次）', trace.lookupAt, trace.lookupDoneAt, !!trace.lookups)
  } else add('订单更新到收到回执', trace.exchangeAt, trace.responseAt)
  add('本地处理回执', trace.lookups ? trace.lookupDoneAt : trace.responseAt, ack)
  if (!entry) add('确认空仓', trace.verifyAt, row.flatAt)
  return { id, label: entry ? '开仓' : multiple ? '平仓末次' : '平仓', target, channel, trace, steps,
    complete: last != null ? duration(target, last) : undefined }
}

const legs = computed(() => (['entry', 'exit'] as const).flatMap(id => {
  const trace = props.row[`${id}Timing`]
  return trace && props.row[`${id}SentAt`] ? [stages(id, trace)] : []
}))
</script>

<template>
  <details v-if="legs.length" class="order-timing" @toggle="onToggle">
    <summary>开平仓耗时
      <span v-for="leg in legs" :key="leg.id">{{ leg.label }} {{ leg.channel?.toUpperCase() }}{{ leg.complete ? ' · 计划到成交 ' + leg.complete : '' }}</span>
    </summary>
    <div v-if="expanded" class="columns">
      <section v-for="leg in legs" :key="leg.id">
        <h4>{{ leg.label }} · {{ leg.channel?.toUpperCase() }} <span>计划 {{ time(leg.target) }}</span></h4>
        <p v-if="leg.trace.fallback" class="loss">WS {{ fallback[leg.trace.fallback] }}，已改用 REST</p>
        <div class="stage"><span>阶段</span><span>北京时间</span><span>耗时</span></div>
        <div v-for="step in leg.steps" :key="step.name" class="stage">
          <span>{{ step.name }}</span><span>{{ step.at ? time(step.at) : '—' }}</span><b>{{ step.elapsed }}</b>
        </div>
        <p v-if="leg.trace.createdAt">币安创建距结算 {{ relativeMs(leg.trace.createdAt - row.scheduledAt) }}</p>
      </section>
    </div>
    <p v-for="issue in earlier" :key="issue.clientOrderId">
      前次平仓 {{ issue.channel?.toUpperCase() }} · {{ time(issue.at) }} · {{ issue.reason }}
      触发到提交 {{ duration(issue.timing?.triggeredAt, issue.timing?.writtenAt ?? issue.timing?.dispatchedAt) }}
      · 提交到响应 {{ duration(issue.timing?.writtenAt ?? issue.timing?.dispatchedAt, issue.timing?.responseAt) }}
    </p>
    <p v-if="row.timingCheckAt">已确认空仓，正在后台核对币安创建时间。</p>
    <p>WS 提交以本地发送调用返回为准。跨端耗时含校时误差，无法单独区分网络和交易所排队。各项可能重叠，缺失或时间倒置显示为 —。</p>
  </details>
</template>

<style scoped>
.order-timing { color: var(--muted); font-size: 12px; line-height: 1.65; font-variant-numeric: tabular-nums; text-align: left; }
summary { cursor: pointer; color: var(--green); }
summary span { display: inline-block; margin-left: 12px; }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 12px; margin: 8px 0; }
section { padding: 10px 12px; background: #f3f7f4; border-radius: 8px; }
h4 { display: flex; flex-wrap: wrap; justify-content: space-between; margin: 0 0 5px; }
.stage { display: grid; grid-template-columns: minmax(0, 1fr) 80px 64px; text-align: right; gap: 6px; padding: 3px 0; border-top: 1px solid var(--line); }
.stage span:first-child { text-align: left; }
.stage b { color: var(--green); }
p { margin: 5px 0 0; }
</style>
