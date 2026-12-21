<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowRight } from '@element-plus/icons-vue'
import { automaticSimulationFloorPercent as floor } from '../../shared/funding-simulation.js'
import WorkspaceDialog from './WorkspaceDialog.vue'
import type { SimulationReport, SimulationRun } from '../funding-arbitrage'
import { compareExits, strategyResults } from '../funding-replay'
import { ms, timingGroup, timingReference, type FundingTiming } from '../funding-timing'
import { formatFundingRate, formatNumber, formatPnlAmount, formatTradeTime } from '../trades'

const props = defineProps<{ rows: SimulationRun[]; timing?: FundingTiming; next?: SimulationReport['nextSignal']; enabled: boolean }>()
const reviewing = ref(false)
const result = computed(() => strategyResults(props.rows))
const replay = computed(() => compareExits(props.rows, row => props.timing
  ? timingReference(props.timing, timingGroup(row.scheduledAt).key, row.symbol).target : null))
const money = (v: number) => formatPnlAmount(v, true) + ' U'
const color = (v: number) => v > 0 ? 'gain' : v < 0 ? 'loss' : ''
const signalLabels = { watch: '仅观察', skip: '建议跳过', candidate: '符合条件' }
</script>

<template>
  <section class="signal" aria-label="下一轮筛选">
    <div class="forecast">
      <div class="line">
        <h3>下一轮</h3>
        <template v-if="next">
          <span>{{ formatTradeTime(next.scheduledAt).slice(5, 16) }}</span>
          <b>{{ next.symbol }} <span v-if="next.leverage" :class="next.rate < 0 ? 'gain' : 'loss'">{{ next.rate < 0 ? '开多' : '开空' }}</span></b>
          <span v-if="!next.loadingLeverage" class="status" :class="{ active: next.action === 'candidate' }">{{ signalLabels[next.action] }}</span>
          <span v-if="next.action === 'watch' && next.count != null">同条件记录 {{ next.count }} / 5 笔</span>
          <span v-else-if="next.action !== 'candidate'">{{ next.reason }}</span>
        </template>
        <span v-else>{{ enabled ? '等待行情更新' : '已暂停' }}</span>
      </div>
      <div v-if="next" class="line">
        <span>费率 {{ formatFundingRate(next.rate) }}</span>
        <template v-if="next.leverage">
          <span>最高可用 <b>{{ next.leverage }}×</b></span>
          <span>名义仓位 <b>{{ formatNumber(next.notional) }} U</b></span>
        </template>
      </div>
    </div>
    <button type="button" class="text-button" @click="reviewing = true">分析详情<ArrowRight aria-hidden="true" /></button>
  </section>
  <WorkspaceDialog v-if="reviewing" title="分析详情" class="review-dialog" @close="reviewing = false">
    <div class="analysis">
      <section>
        <h3>盈亏构成 <small>{{ result.count }} 笔已核算</small></h3>
        <dl v-if="result.count" class="breakdown">
          <div><dt>预估资金费</dt><dd :class="color(result.funding)">{{ money(result.funding) }}</dd></div>
          <div><dt>价差盈亏</dt><dd :class="color(result.price)">{{ money(result.price) }}</dd></div>
          <div><dt>手续费和滑点</dt><dd>{{ money(-result.costs) }}</dd></div>
          <div><dt>含资金费净盈亏</dt><dd :class="color(result.net)">{{ money(result.net) }}</dd></div>
        </dl>
        <p>统计开仓绝对费率 ≥ {{ floor }}%、已平仓且有结算数据的自动记录，包括仅观察和建议跳过的样本。收益率按成交保证金计算。</p>
      </section>
      <section>
        <h3>筛选依据</h3>
        <p v-if="next"><b>{{ next.symbol }} · {{ signalLabels[next.action] }}</b>　{{ next.reason }}。
          <template v-if="next.count != null">近 30 天有 {{ next.count }} 笔可比记录。</template>
          <template v-if="next.typical != null && next.average != null">按成交额计算，净收益率中位数 {{ formatFundingRate(next.typical) }}，均值 {{ formatFundingRate(next.average) }}。</template>
        </p>
        <p>比较相同合约、方向、仓位、时间和费用的记录。至少 5 笔，含资金费收益率的均值和中位数都为正，且本轮费率能覆盖历史成本，才算符合条件。开仓时再检查盘口。</p>
        <p v-if="result.candidates + result.skipped + result.watch">
          符合条件 {{ result.candidates }} 笔<span v-if="result.candidates">（{{ money(result.candidateNet) }}）</span>
          · 仅观察 {{ result.watch }} 笔 · 建议跳过 {{ result.skipped }} 笔<span v-if="result.skipped">（{{ money(result.skippedNet) }}）</span>
        </p>
      </section>
      <section v-if="result.count">
        <h3>平仓时间回放 <small>可比 {{ replay.count }} 笔 · 排除 {{ replay.excluded }} 笔</small></h3>
        <p v-if="replay.atMedian">按同时段结算中位数平仓，含资金费净盈亏
          <b :class="color(replay.atMedian.withFunding)">{{ money(replay.atMedian.withFunding) }}</b>。提前平仓可能收不到资金费。</p>
        <p v-else-if="!timing">暂无账户结算时间，仅对比固定时点。</p>
        <div v-if="replay.count" class="table-scroll" tabindex="0" aria-label="模拟退出时点比较">
          <table>
            <thead><tr><th>平仓目标</th><th>取样中位数</th><th v-if="replay.atMedian" class="numeric">早于结算</th><th class="numeric">全收盈利笔数</th>
              <th class="numeric">全收净额</th><th class="numeric">未收净额</th><th class="numeric">保本占比</th></tr></thead>
            <tbody>
              <tr v-for="row in replay.results" :key="row.label" :class="{ highlight: row === replay.atMedian }">
                <td>{{ row.label }}</td><td>+{{ ms(row.median) }}</td>
                <td v-if="replay.atMedian" class="numeric">{{ row.early }} / {{ replay.count }}</td>
                <td class="numeric">{{ row.wins }} / {{ replay.count }}</td>
                <td class="numeric" :class="color(row.withFunding)">{{ money(row.withFunding) }}</td>
                <td class="numeric" :class="color(row.without)">{{ money(row.without) }}</td>
                <td class="numeric">{{ row.breakEven == null ? '—' : row.breakEven > 1 ? '全收仍亏' : (row.breakEven * 100).toFixed(1) + '%' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else>盘口数据不足，暂时无法比较。</p>
        <p v-if="replay.count">按目标后 200 毫秒内的首个盘口估算并扣除成本。任一时点缺少足够深度，整笔排除。保本占比指抵消亏损所需的资金费比例。</p>
        <p v-if="replay.atMedian">结算参考取近 30 天同组时段的中位数。同合约不足 3 轮时参考账户同组数据，流水不足时用账户事件时间。</p>
      </section>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.signal, .analysis { color: var(--muted); font-size: 13px; line-height: 1.65; font-variant-numeric: tabular-nums; }
.signal { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0 20px 16px; }
.forecast { display: grid; gap: 3px; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; }
.line + .line { font-size: 12px; }
.signal .text-button { flex: none; gap: 3px; }
.signal .text-button svg { width: 13px; }
.review-dialog { width: min(870px, calc(100% - 28px)); }
.analysis > section + section { margin-top: 16px; border-top: 1px solid var(--line); padding-top: 14px; }
.analysis p { margin-top: 5px; }
.breakdown { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); padding: 12px; gap: 10px; background: #f5f8f5; border-radius: 8px; margin-block: 10px; }
.breakdown dt { font-size: 12px; }
.breakdown dd { font-size: 15px; font-weight: 650; overflow-wrap: anywhere; }
h3 { font-size: 14px; margin: 0; }
h3:not(.loss), b:not(.gain,.loss), td { color: var(--ink); }
h3 small { margin-left: 8px; font-size: 12px; color: var(--muted); font-weight: 400; }
.table-scroll { margin-block: 10px; }
.highlight { background: #edf6ef; font-weight: 600; }
td, th { padding: 7px 10px; }
td.gain { color: var(--green); }
td.loss { color: #ab493e; }
@media (max-width: 630px) {
  .signal { margin-inline: 14px; display: grid; grid-template-columns: 1fr auto; align-items: start; gap: 6px; }
  .forecast { display: contents; }
  .signal .text-button { grid-row: 1; grid-column: 2; }
  .line + .line { grid-column: 1 / -1; }
  .line { gap: 5px 9px; }
  .breakdown { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
