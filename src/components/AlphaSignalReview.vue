<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatTradeTime } from '../trades'
import { amount, capBucket, color, pct, priceChange, priceOnly, quote, roundStatus, reviewHours, reviewStats, share, signalLabels, type AlphaReview, type Horizon, type EventKind } from '../alpha'

const props = defineProps<{ report: AlphaReview; focus?: number }>()
const horizon = ref<Horizon>(1)
const filter = ref<EventKind | 'all'>('all')
const version = ref<'all' | 'screened' | 'legacy'>('all')
const expanded = ref<number | undefined>(props.focus)
const ranges = { all: '全部触发市值', micro: '低于 1000 万', small: '1000 万至不足 5000 万',
  mid: '5000 万至不足 1 亿', large: '1 亿及以上', unknown: '未记录市值' }
const range = ref<keyof typeof ranges>('all')
const cohort = computed(() => props.report.rows.filter(e =>
  (range.value === 'all' || capBucket(e.marketCap) === range.value) &&
  (version.value === 'all' || (version.value === 'screened' ? !!e.entry : e.kind === 'breakout' && !e.entry))))
const stats = computed(() => reviewStats(cohort.value, horizon.value))
const events = computed(() => cohort.value.filter(event => filter.value === 'all' || event.kind === filter.value)
  .sort((a,b) => Number(b.id === props.focus) - Number(a.id === props.focus))
  .map(e => ({ ...e, change: priceChange(e.latest, e.price) })))
const merged = computed(() => cohort.value.reduce((n,e) => n + (e.members ?? 1) - 1, 0))
const pending = computed(() => cohort.value.filter(e => !e.outcomes[horizon.value]).length)
const periods = { 1: '1 小时', 4: '4 小时', 24: '24 小时', 72: '3 天' }
</script>

<template>
  <p v-if="report.failed" class="notice warning" role="status">最近一轮扫描异常，显示已保存的复盘记录。</p>
  <section class="panel ledger-card">
    <div class="ledger-heading">
      <div><h2>信号表现</h2><p>共 {{ cohort.length }} 轮 · {{ pending }} 轮待计算<template v-if="merged"> · 已合并 {{ merged }} 条重复触发</template></p></div>
      <label class="field"><select v-model="version" aria-label="筛选突破规则">
        <option value="all">全部规则</option>
        <option value="screened">新突破规则及追高观察</option>
        <option value="legacy">原突破规则</option>
      </select></label>
      <label class="field"><select v-model="range" aria-label="按触发时流通市值筛选（美元）">
        <option v-for="(name, key) in ranges" :key="key" :value="key">{{ name }}</option>
      </select></label>
      <nav class="trade-tabs" aria-label="复盘周期">
        <button v-for="h in reviewHours" :key="h" type="button" :aria-pressed="horizon === h" @click="horizon = h">
          {{ periods[h] }}
        </button>
      </nav>
    </div>
    <div class="table-scroll">
      <table aria-label="按信号汇总">
        <thead>
          <tr><th>信号</th><th>已复盘 / 触发</th><th>胜率</th><th>平均净收益</th>
            <th title="已复盘事件中最大的单次回撤，按分钟收盘价计算">最大回撤</th>
            <th title="相对触发价的最大有利波动，不扣费用">最大浮盈</th>
            <th title="相对触发价的最大不利波动，不扣费用">最大浮亏</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in stats" :key="item.kind">
            <td><button class="text-button" type="button" @click="filter = item.kind">{{ signalLabels[item.kind] }}</button></td>
            <td>{{ item.settled }} / {{ item.total }}</td>
            <td>{{ share(item.win) }}</td>
            <td :class="color(item.average)">{{ pct(item.average) }}</td>
            <td>{{ share(item.drawdown) }}</td>
            <td>{{ priceOnly(item.kind) ? '—' : share(item.favorable) }}</td>
            <td>{{ priceOnly(item.kind) ? '—' : share(item.adverse) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="note">
      低位埋伏、突破做多按多头模拟，破位做空按空头模拟。追高观察、高位预警仅跟踪价格变化和回撤，不计胜率。原规则信号保留原统计。
      以触发时合约价为基准，计入持有期间的实际结算资金费及单边 {{ (report.feePerSide * 100).toFixed(2) }}% 手续费假设，未计滑点、杠杆和强平。
    </p>
  </section>
  <section class="panel ledger-card records">
    <div class="ledger-heading">
      <div><h2>每轮跟踪</h2><p>以首次触发价为基准 · 持续跟踪 72 小时 · 北京时间</p></div>
      <label class="field">
        <select v-model="filter" aria-label="筛选信号类型">
          <option value="all">全部信号</option>
          <option v-for="(label, value) in signalLabels" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
    </div>
    <div v-if="events.length" class="table-scroll">
      <table aria-label="信号触发记录">
        <thead><tr><th>币种 / 信号</th><th>首次记录</th><th>记录后涨跌</th>
          <th>最大涨幅</th><th>最大跌幅</th><th class="current">{{ periods[horizon] }}表现</th><th>信号状态</th></tr></thead>
        <tbody>
          <template v-for="event in events" :key="event.id">
            <tr class="summary-row" :class="{ selected: expanded === event.id }" @click="expanded = event.id === expanded ? undefined : event.id">
              <td>
                <button class="text-button" type="button" :aria-expanded="event.id === expanded">{{ event.symbol }} {{ event.id === expanded ? '−' : '+' }}</button>
                <small>{{ signalLabels[event.kind] }}<template v-if="(event.members ?? 1) > 1"> · 合并 {{ event.members }} 条</template></small>
              </td>
              <td :title="formatTradeTime(event.at)">{{ quote(event.price) }}<small>{{ formatTradeTime(event.at).slice(5) }}</small></td>
              <td><span :class="color(event.change)">{{ pct(event.change) }}</span><small>{{ event.finished ? '期末' : '最新' }} {{ quote(event.latest) }}</small></td>
              <td><b :class="color(event.range?.rise)">{{ pct(event.range?.rise) }}</b><small>最高 {{ quote(event.range?.high) }}</small></td>
              <td><b :class="color(event.range?.fall)">{{ pct(event.range?.fall) }}</b><small>最低 {{ quote(event.range?.low) }}</small></td>
              <td class="current">
                <template v-if="event.outcomes[horizon]">
                  <span :class="color(event.outcomes[horizon]?.net ?? event.outcomes[horizon]?.change)">{{ pct(event.outcomes[horizon]?.net ?? event.outcomes[horizon]?.change) }}</span>
                  <small>{{ priceOnly(event.kind) ? '价格涨跌' : '净收益' }}</small>
                </template>
                <span v-else class="muted">{{ event.delayed && Date.now() >= event.at + horizon * 3600000 ? '待补数据' : '待到期' }}</span>
              </td>
              <td><span :class="{ muted: event.endedAt, weak: event.progress?.weakReason }">{{ roundStatus(event) }}</span>
                <small v-if="event.range?.partial" class="weak">部分成交待补</small>
                <small v-else-if="event.range && event.range.through < Math.min(event.at + 72 * 3600000, (report.scannedAt ?? 0) - 600000)" class="weak">极值回补中</small>
                <small v-else>{{ event.finished ? '跟踪已结束' : event.endedAt ? '仍记录涨跌' : '记录涨跌中' }}</small>
              </td>
            </tr>
            <tr v-if="expanded === event.id">
              <td class="detail" colspan="7">
                <div v-if="event.detectedAt && event.detectedAt < event.at">首次发现 {{ formatTradeTime(event.detectedAt) }} · 合约价 {{ quote(event.detectedPrice) }}</div>
                <div>{{ event.kind === 'extended' ? '首次观察' : '首次触发' }} {{ formatTradeTime(event.at) }} · 合约价 {{ quote(event.price) }}
                  <template v-if="(event.members ?? 1) > 1"> · 原始 {{ event.members }} 条按首笔计算，保留最后一次状态</template>
                </div>
                <div v-if="event.originalDistance != null">
                  {{ event.entry ? '新规则' : '原规则' }} · 首次记录价距前高 {{ pct(event.originalDistance) }}
                  <template v-if="event.entry"> · 距参考位 {{ pct(event.entry.distance) }} · 合约 4h {{ pct(event.entry.contract4h) }} · Alpha 24h {{ pct(event.entry.alpha24h) }}</template>
                </div>
                <div v-if="event.range" class="extremes">
                  <span>最高 {{ quote(event.range.high) }} <b :class="color(event.range.rise)">{{ pct(event.range.rise) }}</b> · {{ formatTradeTime(event.range.highAt).slice(5,16) }}</span>
                  <span>最低 {{ quote(event.range.low) }} <b :class="color(event.range.fall)">{{ pct(event.range.fall) }}</b> · {{ formatTradeTime(event.range.lowAt).slice(5,16) }}</span>
                </div>
                <div><strong>触发时资金费率 {{ pct(event.rate, 4) }}</strong> · 触发时流通市值 {{ event.marketCap == null ? '未记录' : amount(event.marketCap) + ' 美元' }}</div>
                <div>{{ event.reasons.join(' ｜ ') }}</div>
                <div v-if="event.breakoutProof?.retest">
                  前高 {{ quote(event.breakoutProof.level) }} · {{ formatTradeTime(event.breakoutProof.at) }} 突破收盘 {{ quote(event.breakoutProof.close) }}
                  · {{ formatTradeTime(event.breakoutProof.retest.at) }} 回踩最低 {{ quote(event.breakoutProof.retest.low) }}，收盘 {{ quote(event.breakoutProof.retest.close) }}
                </div>
                <div v-if="event.progress?.weakReason" class="weak">{{ event.progress.weakReason }}</div>
                <div v-if="event.endedAt">{{ formatTradeTime(event.endedAt) }} {{ roundStatus(event) }} · {{ event.endReason }}</div>
                <div v-for="h in reviewHours" :key="h">
                  <template v-if="event.outcomes[h]">
                    {{ periods[h] }} · 参考价 {{ quote(event.outcomes[h]?.price) }} · 价格涨跌 {{ pct(event.outcomes[h]?.change) }}
                    · 资金费 {{ pct(event.outcomes[h]?.funding) }} · 回撤 {{ share(event.outcomes[h]?.drawdown) }}
                    · {{ priceOnly(event.kind) ? '最大上涨' : '最大浮盈' }} {{ share(event.outcomes[h]?.favorable) }}
                    · {{ priceOnly(event.kind) ? '最大下跌' : '最大浮亏' }} {{ share(event.outcomes[h]?.adverse) }}
                  </template>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state" role="status">
      <strong>{{ report.rows.length ? '当前筛选没有匹配记录' : '尚无信号触发' }}</strong>
      <p v-if="!report.rows.length">首次监控后开始记录。信号触发满 1 小时后，首份结果会自动出现在这里。</p>
      <button v-else type="button" class="text-button" @click="filter = 'all'; range = 'all'; version = 'all'">清除筛选</button>
    </div>
    <p class="note">每轮只统计第一次触发。最大涨幅和最大跌幅按合约价格计算，未扣费用。失效后仍跟踪至首次触发满 72 小时。分周期模拟收益按完整分钟线计算，到期约 2 分钟后更新。最多展示最近 1000 轮。</p>
  </section>
</template>

<style scoped>
.ledger-heading { flex-wrap: wrap; }
.ledger-heading p, .note { color: var(--muted); font-size: 12px; margin-top: 4px; line-height: 1.7; }
.trade-tabs { margin: 0; }
.trade-tabs button { font-size: 13px; }
.note { padding: 10px 20px 14px; }
.records { margin-top: 16px; }
.records .table-scroll { max-height: 62vh; }
th, td { text-align: right; padding: 10px 12px; font-variant-numeric: tabular-nums; }
th { position: sticky; top: 0; }
th:first-child, td:first-child { text-align: left; }
.current { background: #f0f6ee; font-weight: 600; }
.summary-row { cursor: pointer; }
.summary-row:hover, .selected { background: #f6faf7; }
.extremes { display: flex; gap: 4px 24px; flex-wrap: wrap; font-size: 13px; margin: 3px 0 6px; }
.weak { color: #9c5f08; }
td small { display: block; font-size: 11px; }
td.detail { font-size: 12px; background: #f8faf7; white-space: normal; line-height: 1.9; }
@media (max-width: 570px) {
  .ledger-heading { padding: 12px; }
  .trade-tabs button { padding: 6px 9px; }
  .note { padding: 10px 12px; }
}
</style>
