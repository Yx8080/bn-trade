<script setup lang="ts">
import { computed, ref } from 'vue'
import { liveLabels, type FundingLiveController, type LiveRow, type OrderConnection } from '../funding-live'
import { relativeMs } from '../funding-timing'
import { formatNumber, formatPnlAmount, formatTradeTimeMs, formatFundingRate } from '../trades'
import FundingPnlDetails from './FundingPnlDetails.vue'
import FundingOrderTiming from './FundingOrderTiming.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ live: FundingLiveController; token: string; connected: boolean; now: number }>()
defineEmits<{ positions: [] }>()
const rows = computed(() => props.live.rows.filter(r => (r.state !== 'skipped' || (r.rankBy === 'profit' && r.candidateCount))
  && !(r.continuous && r.state === 'waiting')).sort((a, b) => {
  const priority = (r: LiveRow) => props.live.urgent.some(p => p.id === r.id) ? 0 : props.live.active.some(p => p.id === r.id) ? 1 : 2
  return priority(a) - priority(b) || (priority(a) === 1 ? a.openAt - b.openAt : b.openAt - a.openAt)
}))
const moment = (at: number) => formatTradeTimeMs(at).slice(5)
const legs = [{ id: 'entry', label: '开仓', target: 'openAt' }, { id: 'exit', label: '平仓', target: 'closeAt' }] as const
const watchingWs = computed(() => props.live.active.some(r => r.orderChannel === 'ws'
  && !r.awaitingNext && r.openAt - props.now <= 15000 && r.closeAt >= props.now))
function connectionText(status?: OrderConnection) {
  if (!status) return '暂无状态'
  if (status.state === 'ready') return '已验证 · 往返 ' + status.rttMs + ' ms'
  return { idle: '待预热', warming: '正在预热', unavailable: '未就绪', limited: '已限流' }[status.state]
}
function deviation(row: LiveRow, leg: 'entry' | 'exit') {
  const target = leg === 'entry' ? row.openAt : row.closeAt
  const sent = row[`${leg}SentAt`]
  if (!sent) return ''
  const label = leg === 'exit' && (row.attempts ?? 0) > 1 ? '末次发单' : '发单'
  const fills = row.pnl?.fillTimes?.[leg]
  const fill = fills ? ' · 末笔成交 ' + relativeMs(fills.last - target) : Number(row[leg]?.executedQty) > 0 ? ' · 逐笔待核对' : ''
  return label + ' ' + relativeMs(sent - target) + fill
}
const flatWithoutSend = (row: LiveRow) => row.state === 'closed' && !!row.entry && !row.exitSentAt && !row.attempts
const flatWithoutFill = (row: LiveRow) => row.state === 'closed' && !Number(row.exit?.executedQty)
const review = ref<LiveRow>()
const pnlId = ref<string>()
const pnlRow = computed(() => rows.value.find(r => r.id === pnlId.value))
const sign = (v: number) => v > 0 ? 'gain' : v < 0 ? 'loss' : ''
function timing(row: LiveRow, leg: 'entry' | 'exit') {
  const channel = row[`${leg}Channel`]
  const sent = row[`${leg}SentAt`]
  const ack = row[`${leg}AckAt`]
  const via = channel === 'ws' ? 'WS' : row.orderChannel === 'ws' ? 'REST（WS 未就绪）' : 'REST'
  return via + (sent && ack && ack >= sent ? ' · 确认 ' + (ack - sent) + ' ms' : '')
}
async function resolve() {
  if (!review.value) return
  const id = review.value.id
  review.value = undefined
  await props.live.update({ action: 'resolve', id, confirmFlat: true })
}
</script>

<template>
  <section class="panel ledger-card">
    <div class="ledger-heading">
      <h2>币安实盘记录</h2>
      <button v-if="live.pendingAuto && !live.continuous" type="button" class="btn small loss" :disabled="live.saving" @click="live.update({ action: 'stopAuto' })">停止后续自动计划（{{ live.pendingAuto }}）</button>
      <button type="button" class="btn small" @click="$emit('positions')">查看合约持仓</button>
    </div>
    <p class="note">每轮只开一次。到点直接按开仓成交量发市价平仓单。明确失败时重试，部分成交只平剩余量，回执不明先查原单。停止自动计划只取消仍在等待的轮次。时间为北京时间，偏差相对各自计划发单时刻，正数表示晚。</p>
    <p v-if="watchingWs && live.report?.orderConnections" class="note">
      <span v-for="leg in legs" :key="leg.id">{{ leg.label }} WS {{ connectionText(live.report.orderConnections[leg.id]) }}　</span>
    </p>
    <p v-if="rows.length" class="note">结算一分钟后核对币安资金费账单。账单按本账户、本合约和本轮结算匹配，可能含同合约其他交易。未查到记录时可重新核对。</p>
    <div v-if="rows.length" class="table-scroll">
      <table>
        <thead><tr><th>合约 / 轮次</th><th>状态</th><th>名义仓位</th><th>开仓</th><th>平仓</th><th>资金费账单</th><th>盈亏</th><th>操作</th></tr></thead>
        <tbody v-for="row in rows" :key="row.id">
          <tr v-if="row.task" class="explain">
            <td colspan="8"><b>{{ row.selection === 'auto' ? '自动切换' : row.symbol }} · 持续任务已停止</b>　已处理 {{ row.roundCount ?? 0 }} 轮
              <span v-if="row.reason" class="loss">　{{ row.reason }}</span>
            </td>
          </tr>
          <tr v-else-if="row.state === 'skipped'" class="explain">
            <td colspan="8">
              <b>{{ moment(row.scheduledAt) }} · 已跳过</b>　{{ row.candidateCount }} 个候选
              <template v-if="row.expectation"> · {{ row.expectation.symbol }} 预期净额 {{ formatPnlAmount(row.expectation.net, true) }} U</template>
              <p>{{ row.reason }}</p>
            </td>
          </tr>
          <tr v-else>
            <td><b>{{ row.symbol ?? (row.state === 'waiting' ? '待选币' : row.state === 'preparing' ? '选币中' : '未选定合约') }}</b> {{ row.side === 'LONG' ? '开多' : row.side ? '开空' : '' }}
              <small>{{ row.roundNumber ? (row.selection === 'auto' ? '自动切换' : '持续') + ' · 第 ' + row.roundNumber + ' 轮' : row.continuous ? '持续执行' : row.automatic ? '按轮执行' : '单次执行' }}
                · {{ row.leverageMode === 'max' ? '最高可用' : '' }}{{ row.leverage == null ? '（待核定）' : row.leverage + '×' }}</small>
              <small>≥ {{ row.minimumPercent }}% · {{ row.orderChannel === 'ws' ? 'WS 优先' : '仅 REST' }}</small></td>
            <td><span v-if="row.stoppedByLoss" class="status loss">达到亏损上限</span>
              <span v-else-if="flatWithoutFill(row)" class="status loss">{{ flatWithoutSend(row) ? '计划未发平仓单' : '平仓成交未确认' }}</span>
              <span v-else class="status" :class="{ loss: ['review','retrying','failed'].includes(row.state), active: row.state === 'open' }">{{ liveLabels[row.state] }}</span>
              <small v-if="row.flatAt">已确认空仓</small>
              <small v-else-if="row.remainingQty && row.remainingQty !== '0' && row.state !== 'resolved'">待平 {{ row.remainingQty }}</small>
              <small v-if="row.attempts">平仓已发 {{ row.attempts }} 次</small>
            </td>
            <td>{{ row.notional == null ? '待核定' : formatNumber(row.notional) + ' U' }}<small v-if="row.margin != null">预估保证金 {{ formatNumber(row.margin) }} U</small></td>
            <td>{{ moment(row.entrySentAt ?? row.openAt) }}<small>{{ row.entry ? row.entry.executedQty + ' @ ' + row.entry.avgPrice : row.state === 'failed' ? '未成交' : row.entrySentAt ? '已请求' : '计划时刻' }}</small>
              <small v-if="row.entryChannel">{{ timing(row, 'entry') }}</small>
              <small v-if="row.entrySentAt">{{ deviation(row, 'entry') }}</small>
            </td>
            <td v-if="row.pnl?.externalExit">{{ moment(row.pnl.externalExit.time) }}
              <small>其他订单平仓 · {{ row.pnl.externalExit.quantity }} @ {{ row.pnl.externalExit.price }}</small>
            </td>
            <td v-else-if="flatWithoutSend(row)">未发单<small>计划 {{ moment(row.closeAt) }}</small></td>
            <td v-else>{{ row.state === 'failed' ? '—' : moment(row.exitSentAt ?? row.closeAt) }}
              <small v-if="row.state !== 'failed'">{{ row.exit ? ((row.attempts ?? 0) > 1 ? '末笔 ' : '') + row.exit.executedQty + ' @ ' + row.exit.avgPrice : row.exitSentAt ? '已请求' : '计划时刻' }}</small>
              <small v-if="row.exitChannel">{{ timing(row, 'exit') }}</small>
              <small v-if="row.exitSentAt">{{ deviation(row, 'exit') }}</small>
              <small v-if="row.exit?.status === 'FILLED' && row.exit.exchangeAt && row.exitSentAt">
                距结算整点 · 本地记录 +{{ row.exitSentAt - row.scheduledAt }} ms · 全成回报 +{{ row.exit.exchangeAt - row.scheduledAt }} ms
              </small>
            </td>
            <td>
              <template v-if="row.income?.entries.length">
                <div v-for="(line, i) in row.income.entries" :key="i" :class="Number(line.income) < 0 ? 'loss' : 'gain'">
                  {{ Number(line.income) > 0 ? '+' : '' }}{{ line.income }} {{ line.asset }}
                  <small>{{ moment(line.time) }}</small>
                </div>
              </template>
              <template v-else-if="row.entrySentAt && row.state !== 'failed'">
                {{ row.income ? '暂无记录' : '待核对' }}
                <small v-if="now >= row.scheduledAt + 60000">
                  <button type="button" class="text-button" :disabled="live.saving" @click="live.update({ action: 'income', id: row.id })">核对资金费</button>
                </small>
              </template>
              <span v-else>—</span>
            </td>
            <td>
              <template v-if="row.pnl?.totals">
                <div v-for="t in row.pnl.totals" :key="t.asset" :class="sign(t.net)">{{ formatPnlAmount(t.net, true) }} {{ t.asset }}</div>
                <small>{{ row.income?.entries.length ? '含资金费净额' : '交易净额 · 未计资金费' }}</small>
              </template>
              <template v-else-if="row.pnl?.last?.remaining === '0' && row.pnl.last.realized != null">
                <span :class="sign(row.pnl.last.realized)">{{ formatPnlAmount(row.pnl.last.realized, true) }} U</span>
                <small>回执价差 · 待核算</small>
              </template>
              <template v-else-if="row.pnl?.last?.floating != null && !['closed','resolved','review'].includes(row.state)">
                <span :class="sign(row.pnl.last.floating)">{{ formatPnlAmount(row.pnl.last.floating, true) }} U</span>
                <small>浮动 · {{ moment(row.pnl.last.time).slice(6) }}</small>
              </template>
              <span v-else>{{ row.entry ? '待核算' : '—' }}</span>
              <small v-if="row.pnl?.error" class="loss">采集异常</small>
            </td>
            <td>
              <button v-if="row.entry" type="button" class="text-button" @click="pnlId = row.id">盈亏明细</button>
              <button v-if="row.state === 'waiting' && !row.continuous" type="button" class="text-button" :disabled="live.saving" @click="live.update({ action: 'cancel', id: row.id })">取消计划</button>
              <button v-else-if="row.state === 'review'" type="button" class="text-button" @click="review = row">核对持仓</button>
              <span v-else-if="!row.entry">—</span>
            </td>
          </tr>
          <tr v-if="!row.task && row.state !== 'skipped'" class="explain"><td colspan="8">
            <p v-if="row.expectation">预期净额 {{ formatPnlAmount(row.expectation.net, true) }} U · 拿费概率 {{ (row.expectation.probability * 100).toFixed(1) }}%
              （同币 {{ row.expectation.samples }} 笔，其他同向 {{ row.expectation.peerSamples }} 笔）
              · 预计资金费 {{ formatPnlAmount(row.expectation.funding) }} U · 逆向价差 {{ formatPnlAmount(row.expectation.priceLoss) }} U
              · 手续费 {{ formatPnlAmount(row.expectation.fees) }} U · 滑点 {{ formatPnlAmount(row.expectation.slippage) }} U</p>
            <p v-if="flatWithoutSend(row)" class="loss">本计划未发出平仓单。{{ row.pnl?.externalExit ? '根据币安逐笔成交核对，另一笔订单已平仓。' : '已核实空仓，实际平仓成交待核对。' }}</p>
            <p v-else-if="row.reason" class="loss">{{ row.reason }}</p>
            <p v-if="row.skippedSymbols?.length">选币时跳过 {{ row.skippedSymbols.map(item => item.symbol + '（已有' + item.reason + '）').join('、') }}</p>
            <p v-if="row.limit && !row.continuous">
              <template v-if="row.limit.netUsdt != null">本计划已核算 {{ row.limit.settledRounds }} 轮 · 累计净盈亏 {{ formatPnlAmount(row.limit.netUsdt, true) }} USDT · </template>净亏损达到 {{ row.maxLossUsdt }} USDT 停止
              <span v-if="row.limit.pending" class="loss"> · {{ row.limit.pending }}，暂停新开仓</span>
            </p>
            <FundingOrderTiming v-if="row.entryTiming || row.exitTiming" :row="row" />
            <details>
              <summary>计划结算 {{ moment(row.scheduledAt) }} · 提前 {{ row.openBeforeMs }} ms 开仓 · 延后 {{ row.closeAfterMs }} ms 平仓</summary>
              <p>费率门槛 {{ row.minimumPercent }}%　{{ row.entryRate != null ? '发单时费率 ' + formatFundingRate(row.entryRate) : '' }}</p>
              <p v-if="row.entryChannel || row.exitChannel">确认耗时从本地记录发单到确认订单结果，包含可能的查单时间。多次平仓显示末笔耗时。</p>
              <template v-for="leg in legs" :key="leg.id">
                <p v-if="row.pnl?.fillTimes?.[leg.id]">
                  {{ leg.label }}计划 {{ moment(row[leg.target]) }}　首笔成交 {{ moment(row.pnl.fillTimes[leg.id]!.first) }}
                  （{{ relativeMs(row.pnl.fillTimes[leg.id]!.first - row[leg.target]) }}）　末笔成交 {{ moment(row.pnl.fillTimes[leg.id]!.last) }}
                  （{{ relativeMs(row.pnl.fillTimes[leg.id]!.last - row[leg.target]) }}）
                </p>
              </template>
              <p v-if="row.maxLossUsdt">本计划累计净亏损上限 {{ row.maxLossUsdt }} USDT</p>
              <p v-if="row.entrySentAt">开仓客户订单号 {{ row.openId }}　币安订单号 {{ row.entry?.orderId ?? (row.state === 'failed' ? '—' : '待核对') }}　{{ row.entryAckAt ? '收到回执 ' + moment(row.entryAckAt) : '' }}</p>
              <p v-if="row.exitSentAt">平仓客户订单号 {{ row.closeId }}　币安订单号 {{ row.exit?.orderId ?? '待核对' }}　{{ row.exitForOrderId ? '关联开仓单 ' + row.exitForOrderId : '' }}　{{ row.exitAckAt ? '收到回执 ' + moment(row.exitAckAt) : '' }}</p>
              <p v-if="row.pnl?.externalExit">计划平仓 {{ moment(row.closeAt) }}　其他平仓订单号 {{ row.pnl.externalExit.orderId }}　实际成交 {{ moment(row.pnl.externalExit.time) }}</p>
              <p v-if="row.flatAt">确认空仓 {{ moment(row.flatAt) }}</p>
              <p v-if="row.retries">平仓或核对重试 {{ row.retries }} 次，显示最近 10 条原因</p>
              <p v-for="(issue, index) in row.closeIssues" :key="index">{{ moment(issue.at) }}　{{ issue.channel?.toUpperCase() }} {{ issue.reason }}
                <template v-if="issue.clientOrderId">客户订单号 {{ issue.clientOrderId }}</template>
                <template v-if="issue.orderId">　币安订单号 {{ issue.orderId }}，成交 {{ issue.executedQty }}</template>
              </p>
            </details>
          </td></tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state"><strong>{{ live.continuous ? '等待下一轮执行' : connected ? '暂无实盘记录' : '请先连接币安合约账户' }}</strong>
      <p v-if="live.continuous">每轮进入开仓检查后会单独记录，成交后可查看盈亏明细。</p>
    </div>
  </section>
  <FundingPnlDetails v-if="pnlRow" :row="pnlRow" :token="token" @close="pnlId = undefined" />
  <WorkspaceDialog v-if="review" title="核对币安持仓" @close="review = undefined">
    <p v-if="review.continuous && review.selection === 'auto'">请先在币安确认 {{ review.symbol }} 本轮订单已结束且合约已空仓。系统会复查仓位和本轮挂单，不会补发订单或改动其他订单。</p>
    <p v-else>请先在币安确认 {{ review.symbol }} 的订单已结束、没有剩余仓位和挂单。系统会再次检查是否空仓，此操作不会补发订单。</p>
    <div class="filter-actions">
      <button type="button" class="btn" @click="review = undefined">返回</button>
      <button type="button" class="btn primary" @click="resolve">我已核对，检查空仓</button>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.ledger-heading { display: flex; align-items: center; flex-wrap: wrap; }
.ledger-heading h2 { margin-right: auto; }
.note, .explain td { font-size: 12px; color: var(--muted); padding: 0 20px 14px; line-height: 1.7; }
small { display: block; font-size: 11px; margin-top: 5px; }
.explain td { padding-block: 9px; white-space: normal; overflow-wrap: anywhere; background: #fafcf9; }
td .text-button { display: block; }
tbody > .explain:only-child td { padding: 15px 20px; }
summary { cursor: pointer; }
.filter-actions { justify-content: end; margin-top: 20px; }
</style>
