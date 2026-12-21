<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, Minus, Close } from '@element-plus/icons-vue'
import { formatTradeTime, type AlphaRow } from '../trades'
import { amount, color, opportunity, pct, quote, ratio, share, signalKinds, signalLabels, statusText, trendLine, type SignalKind } from '../alpha'
import AlphaBreakoutEvidence from './AlphaBreakoutEvidence.vue'
import AlphaRoundRange from './AlphaRoundRange.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ row: AlphaRow; initial: SignalKind }>()
defineEmits<{ close: [] }>()
const selected = ref(props.initial)
const metrics = computed(() => props.row.analysis)
const active = computed(() => metrics.value?.active)
const item = computed(() => opportunity(metrics.value))
const details = computed(() => {
  const m = metrics.value
  if (!m) return []
  return [
    ['流通市值', amount(props.row.marketCap)], ['完全稀释估值', amount(props.row.fdv)],
    ['Alpha 24h 成交额', amount(props.row.volume24h)], ['30 日价格位置', share(m.position)],
    ['合约历史高点', quote(m.high)], ['距历史高点', pct(m.fromHigh)],
    ['1h 涨跌', pct(m.change1h)], ['4h 涨跌', pct(m.change4h)],
    ['近 7 日收涨', m.upDays == null ? '—' : m.upDays + ' / 7 天'], ['连续上涨', m.streak == null ? '—' : m.streak + ' 天'],
    ['Alpha 4h 量比', ratio(m.ratio)], ['4h 成交额 · ' + props.row.alphaPair, amount(m.volume4h)],
    ['链上 1h 买入占比', share(m.buy1h)], ['链上 4h 买入占比', share(m.buy4h)],
    ['合约持仓量（OI）', amount(m.oi)], ['4h OI 变化', pct(m.oiChange)],
    ['合约与 Alpha 价差', pct(m.spread)], ['当前资金费率', pct(m.rate, 4)],
    ['费率较 1h 前', m.trend == null ? '—' : m.trend.toFixed(4) + ' 个百分点'],
    ['下次结算（北京时间）', m.nextAt ? formatTradeTime(m.nextAt).slice(5) : '—'],
  ]
})
</script>

<template>
  <WorkspaceDialog :title="row.symbol + ' · 信号详情'" drawer class="alpha-detail" @close="$emit('close')">
    <div class="body">
      <div class="identity-row">
        <div>
          <span class="muted">{{ row.name }} · {{ row.chain }}</span>
          <b>{{ quote(row.price) }} <small>USD</small></b>
          <small>{{ row.liveAt ? 'Alpha 推送 ' + formatTradeTime(row.liveAt).slice(11) : 'Alpha 行情快照' }}</small>
        </div>
        <div class="numeric">
          <span class="muted">Alpha 24h</span>
          <b :class="color(row.change24h)">{{ pct(row.change24h) }}</b>
        </div>
      </div>
      <div v-for="pair in row.contracts" :key="pair.symbol" class="pair">
        <span>{{ pair.symbol }}<template v-if="row.multiplier > 1"> · 每 {{ row.multiplier.toLocaleString() }} 枚</template>
          · {{ pair.liveAt ? '成交推送 ' + formatTradeTime(pair.liveAt).slice(11) : '行情快照' }}
        </span>
        <strong>{{ quote(pair.price) }} {{ pair.quoteAsset }}</strong>
      </div>
      <template v-if="metrics">
        <div v-if="item" class="active" :class="[item.status, item.kind]">
          <b>{{ item.status === 'extended' ? '追高风险' : signalLabels[item.kind] }} · {{ statusText[item.status] }}</b>
          <div v-if="item.status === 'extended'">{{ item.when }}{{ item.reason }} · {{ item.value }}</div>
          <div v-else-if="active">{{ item.reason }}<template v-if="active.promotedAt"> · {{ formatTradeTime(active.promotedAt) }} 确认突破</template></div>
          <div v-else>{{ item.reason }} · {{ item.value }}</div>
        </div>
        <AlphaRoundRange v-if="active" :round="active" :price="metrics.fresh ? metrics.price : null" />
        <p v-if="active" class="meta">从首次记录起跟踪 72 小时的高低价，转弱或失效后仍保留。涨跌幅未扣费用。</p>
        <h3>信号条件</h3>
        <nav aria-label="查看各类信号条件">
          <button v-for="kind in signalKinds" :key="kind" type="button" :aria-pressed="selected === kind" @click="selected = kind">
            {{ signalLabels[kind] }}
          </button>
        </nav>
        <AlphaBreakoutEvidence v-if="selected === 'breakout'" :metrics="metrics" />
        <ul v-else>
          <li v-for="check in metrics.checks[selected]" :key="check.label">
            <span class="check-icon" :class="{ passed: check.met, missing: check.met == null }">
              <component :is="check.met == null ? Minus : check.met ? Check : Close" aria-hidden="true" />
              <span class="sr">{{ check.met == null ? '数据不足' : check.met ? '已满足' : '未满足' }}</span>
            </span>
            <span>{{ check.label }}</span><b>{{ check.value }}</b>
          </li>
        </ul>
        <p v-if="selected === 'risk' || selected === 'short'" class="notice warning">
          <template v-if="metrics.warning">预警时间 {{ formatTradeTime(metrics.warning.at) }}，预警高点 {{ quote(metrics.warning.peak) }}。
            {{ metrics.warning.invalid ? '已突破该高点，原观察失效。' : '最晚跟踪至 ' + formatTradeTime(metrics.warning.at + 48 * 3600000) + '。' }}
          </template>
          高位预警只提示风险。即便资金费率达到 −2%，仍需确认破位、反抽、买盘和费率回升。
        </p>
        <div v-if="metrics.series.length" class="chart">
          <div class="pair">
            <span>{{ metrics.symbol }} · 近 7 日小时收盘价</span>
            <strong :class="color(metrics.change7d)">{{ pct(metrics.change7d) }}</strong>
          </div>
          <svg viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label="合约近 7 日走势" :class="color(metrics.change7d)">
            <polyline :points="trendLine(metrics.series)" fill="none" stroke="currentColor" stroke-width="1.7" vector-effect="non-scaling-stroke" />
          </svg>
        </div>
        <h3>市场数据</h3>
        <dl>
          <div v-for="[label, value] in details" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></div>
        </dl>
        <p class="meta">价格趋势与持仓量取自 {{ metrics.symbol }}，市值与估值以美元计。缺少数据时显示「—」。</p>
        <p class="meta" v-if="metrics.sampledAt">链上与持仓指标采样 {{ formatTradeTime(metrics.sampledAt) }}
          <template v-if="metrics.barAt"> · 小时线截至 {{ formatTradeTime(metrics.barAt).slice(11) }}</template>
        </p>
      </template>
      <p v-else class="notice warning">该币种暂时没有可用于分析的 U 本位永续合约。</p>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.alpha-detail { --workspace-drawer-width: 560px; }
.body { padding: 20px; font-size: 13px; font-variant-numeric: tabular-nums; }
.identity-row, .pair { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 7px; }
.identity-row { margin-bottom: 14px; }
.identity-row b { display: block; margin-top: 4px; font-size: 22px; }
.identity-row small, .pair, .meta, dt { color: var(--muted); font-size: 12px; }
.pair { padding-block: 4px; }
.chart { padding: 8px 12px; margin-top: 10px; border-radius: 9px; background: #f6f8f6; }
.chart svg { width: 100%; height: 86px; }
.active { margin-top: 12px; background: #eaf4ed; color: var(--green); line-height: 1.8; border-radius: 8px; padding: 10px 12px; }
.active.short { background: #fcece7; color: #a04637; }
.active.pending { background: #eef3f8; color: #435f7b; }
.active.warning, .active.weak, .active.syncing, .active.extended { background: #fff6e2; color: #916117; }
h3 { margin: 20px 0 10px; font-size: 15px; }
nav { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; }
nav button { padding: 7px 1px; font-size: 12px; color: var(--muted); border: 1px solid var(--line); background: white; border-radius: 7px; }
nav button[aria-pressed=true] { color: var(--green); background: #edf6f0; border-color: #94bca7; }
ul { list-style: none; margin: 7px 0; padding: 0; }
li { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 8px; padding: 10px 0; border-bottom: 1px solid #edf1ee; }
li b { max-width: 165px; font-size: 12px; text-align: right; overflow-wrap: anywhere; }
.check-icon { display: grid; place-items: center; border-radius: 50%; width: 17px; height: 17px; color: #ac5142; background: #faece9; }
.check-icon.passed { background: #e2f3e9; color: var(--green); }
.check-icon.missing { color: var(--muted); background: #eff1f0; }
.check-icon svg { width: 12px; height: 12px; }
.sr { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
dl { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; padding: 1px; background: var(--line); border-radius: 9px; overflow: hidden; }
dl > div { background: white; padding: 10px 12px; min-width: 0; overflow-wrap: anywhere; }
dd { margin-top: 3px; font-weight: 600; }
.meta { margin-top: 9px; line-height: 1.6; }
@media (max-width: 440px) { .body { padding: 12px; } li b { max-width: 118px; } nav { grid-template-columns: 1fr 1fr; } }
</style>
