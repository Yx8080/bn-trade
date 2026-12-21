<script setup lang="ts">
import { computed } from 'vue'
import { Check, Close, Minus } from '@element-plus/icons-vue'
import { breakoutState, pct, quote, ratio, type AlphaAnalysis } from '../alpha'
import { formatTradeTime } from '../trades'

const props = defineProps<{ metrics: AlphaAnalysis }>()
const clock = (at: number) => formatTradeTime(at).slice(5, 16)
const steps = computed(() => {
  const m = props.metrics, proof = m.active?.breakoutProof ?? m.breakoutProof
  const ready = !!m.barAt && m.series.length >= 24
  const level = proof?.level ?? (ready ? m.high24 : null)
  const cap = level ? quote(level * 1.01) : '—'
  const first = proof ? clock(proof.at) + ' 收盘 ' + quote(proof.close) + ' > 前高 ' + quote(proof.level)
    : ready ? '本小时需收在 ' + quote(level) + ' 之上，盘中越过仍要等收盘。' : '等待完整的 24 根已收盘小时线。'
  let retest = '突破后再看接下来 1 至 3 根小时线。'
  if (proof?.lost) retest = clock(proof.lost.at) + ' 收盘 ' + quote(proof.lost.close) + '，跌回前高下方。'
  else if (proof?.retest) retest = clock(proof.retest.at) + ' 最低 ' + quote(proof.retest.low) +
    '，收盘 ' + quote(proof.retest.close) + '。回踩上限 ' + cap + '。'
  else if (proof) retest = proof.phase === 'expired' ? '已过 3 根小时线，未回踩至 ' + cap + ' 以内。'
    : '等待最低价 ≤ ' + cap + '，且收盘 ≥ ' + quote(proof.level) + '。已过 ' + proof.elapsed + ' / 3 根。'
  const held = proof?.phase === 'held'
  const guard = m.entry
  return [
    { label: '1h 收盘突破前 24h 高点', detail: first, met: proof ? true : null },
    { label: '随后 3 根小时线内回踩，收盘守住', detail: retest, met: held ? true : !proof || proof.phase === 'waiting' ? null : false },
    { label: '当前合约价仍在前高或以上', detail: '最新 ' + quote(m.price) + (proof ? ' · 前高 ' + quote(proof.level) : ''),
      met: proof && m.price ? m.price >= proof.level : null },
    { label: 'Alpha 4h 量比 ≥ 3 倍', detail: '当前 ' + ratio(m.ratio) + ' · 对比前 7 天同长度成交额中位数', met: m.checks.breakout[1].met },
    { label: '合约 4h 持仓量增长 > 0%', detail: '当前 ' + pct(m.oiChange) + (m.oiAt ? ' · 截至 ' + clock(m.oiAt) : ''), met: m.checks.breakout[2].met },
    { label: '合约价高出参考位不超过 3%',
      detail: guard ? '前高与回踩低点取较低值 ' + quote(guard.reference) + ' · 当前偏离 ' + pct(guard.distance) +
        ' · 价格上限 ' + quote(guard.cap) : '等待回踩确认', met: held && guard ? guard.distance <= 3 + 1e-10 : null },
    { label: '合约 4h 涨幅 < 10%，Alpha 24h 涨幅 < 15%',
      detail: guard ? '最近 4 个完整小时 ' + pct(guard.contract4h) + ' · Alpha 24h ' + pct(guard.alpha24h) : '等待完整行情',
      met: guard?.complete ? guard.contract4h! < 10 - 1e-10 && guard.alpha24h! < 15 : null },
  ]
})
</script>

<template>
  <section class="evidence" aria-label="突破确认过程">
    <header>
      <strong>{{ breakoutState(metrics) }}</strong>
      <span>{{ metrics.symbol }} · 北京时间</span>
    </header>
    <div v-if="metrics.active?.entry?.blocked || metrics.active?.kind === 'extended'" class="caution">
      <b>本轮已转入观察</b>
      <p v-if="metrics.active.entry">首次记录价 {{ quote(metrics.active.price) }}，回到前高 {{ pct(metrics.active.entry.toLevel) }}。{{ metrics.active.entry.reasons.join('，') }}。</p>
      <p>{{ metrics.active.kind === 'extended' ? '本轮不计做多胜率。' : '原信号仍按原规则复盘。' }}价格回落后不会自动补发做多信号。</p>
    </div>
    <ol>
      <li v-for="step in steps" :key="step.label" :class="{ pass: step.met, fail: step.met === false }">
        <span class="mark" role="img" :aria-label="step.met == null ? '待核对' : step.met ? '已满足' : '未满足'">
          <component :is="step.met == null ? Minus : step.met ? Check : Close" aria-hidden="true" />
        </span>
        <div><b>{{ step.label }}</b><p>{{ step.detail }}</p></div>
      </li>
    </ol>
    <p class="note">前高取突破前 24 根小时线的最高价。满足突破、回踩和量仓条件后，仍需通过价格距离和涨幅过滤。前高只用于观察，不能限定亏损。</p>
  </section>
</template>

<style scoped>
.evidence { margin-top: 14px; }
.caution { margin-top: 10px; background: #fff8e9; color: #895417; padding: 10px 12px; border-radius: 7px; }
header { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 8px; }
header strong { font-size: 15px; }
header span, p { color: var(--muted); font-size: 12px; line-height: 1.6; }
ol { margin: 12px 0; padding: 0; list-style: none; }
li { display: flex; align-items: flex-start; position: relative; gap: 10px; padding-bottom: 12px; }
li:last-child { padding-bottom: 0; }
li:not(:last-child)::before { content: ''; position: absolute; left: 9px; top: 20px; bottom: 1px; border-left: 1px solid var(--line); }
.mark { display: grid; place-items: center; flex: none; width: 19px; height: 19px; border-radius: 50%; color: var(--muted); background: #edf0ee; }
.mark svg { width: 12px; }
.pass .mark { color: var(--green); background: #e1f3e7; }
.fail .mark { color: #b15134; background: #fff0e3; }
b { line-height: 19px; font-weight: 600; }
p { margin: 2px 0 0; }
.note { background: #f6f8f6; border-radius: 7px; padding: 9px 11px; }
</style>
