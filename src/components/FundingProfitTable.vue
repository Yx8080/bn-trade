<script setup lang="ts">
import { computed, ref } from 'vue'
import { defaultSimulation, profitSettingsError, rankFundingProfits, type ProfitOrder, type ProfitSettings } from '../funding-arbitrage'
import { useFundingProfit } from '../useFundingProfit'
import { formatFundingRate, formatTradeTime, type FundingMarket } from '../trades'
import { formatFundingCountdown } from '../position-funding'

const props = defineProps<{
  token: string; plan?: ProfitSettings; markets: FundingMarket[]; now: number; stale: boolean; emptyMessage: string
}>()
const order = ref<ProfitOrder>('net')
const margin = ref<number | string>('')
const settings = computed<ProfitSettings>(() => props.plan ?? {
  ...defaultSimulation, amount: Number(margin.value), leverageMode: 'max', leverage: null,
})
const validation = computed(() => profitSettingsError(settings.value))
const { snapshot, refresh, loading, expired, error } = useFundingProfit(() => props.token, () => props.now)
const rows = computed(() => {
  const info = snapshot.value
  if (!info || validation.value || props.stale || expired.value) return []
  return rankFundingProfits(props.markets.filter(row => row.nextFundingTime > props.now),
    settings.value, info.limits, info.held, order.value, info.profiles)
})
const message = computed(() => {
  if (!props.token) return '请先连接币安合约账户以读取杠杆档位。'
  if (loading.value) return '正在核对币安杠杆档位、持仓和市价规则…'
  if (error.value) return error.value
  if (expired.value) return '账户档位快照已超过 5 分钟，请刷新档位和持仓。'
  if (props.stale) return '等待币安更新行情，已暂停试算。'
  if (!props.plan && !margin.value) return '请输入试算保证金。'
  return validation.value || props.emptyMessage
})
const number = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const profit = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 4, maximumFractionDigits: 6, signDisplay: 'exceptZero' })
function color(value: number | null) {
  return value && value > 0 ? 'gain' : value && value < 0 ? 'loss' : ''
}
</script>

<template>
  <section aria-label="币安加权净收益试算">
    <div class="weights">
      <div class="inputs">
        <strong v-if="plan">沿用持续任务 · {{ settings.sizingMode === 'margin' ? '保证金' : '名义仓位' }} {{ settings.amount }} U</strong>
        <label v-else>试算保证金 <input v-model="margin" type="number" min="0.00000001" step="any" placeholder="USDT" /></label>
        <span>{{ settings.leverageMode === 'max' ? '最高可用杠杆' : settings.leverage + '× 固定杠杆' }}</span>
        <span>单边手续费 {{ settings.feePercent }}% · 滑点 {{ settings.slippagePercent }}%</span>
      </div>
      <div class="actions">
        <span v-if="snapshot">账户快照 {{ formatTradeTime(snapshot.checkedAt).slice(11) }}</span>
        <button type="button" class="text-button" :disabled="!token || loading" @click="refresh++">刷新档位和持仓</button>
      </div>
    </div>
    <div class="explain">
      <span>资金费按历史拿费概率折算，扣除历史额外逆向价差、双边手续费和滑点。每小时按结算周期均摊。未核实余额，不保证盈利。</span>
      <span>近 30 天同币同方向不足 5 笔时参考其他同方向实盘。不同结算时间不能在同一轮替换。</span>
    </div>
    <div v-if="rows.length" class="table-scroll" tabindex="0" role="region" aria-label="加权净收益排行">
      <table>
        <thead>
          <tr>
            <th scope="col">合约</th>
            <th scope="col">下次结算（北京时间）</th>
            <th scope="col" class="numeric">预计费率</th>
            <th scope="col" class="numeric">杠杆</th>
            <th scope="col" class="numeric">数量 / 仓位（U）</th>
            <th scope="col" class="numeric">拿费概率 / 同币样本</th>
            <th scope="col" class="numeric">预期资金费 / 总成本（U）</th>
            <th v-for="key in (['net', 'hourly'] as const)" :key="key" scope="col" class="numeric" :aria-sort="order === key ? 'descending' : 'none'">
              <button type="button" class="sort-profit" @click="order = key">
                {{ key === 'net' ? '单轮净收益' : '每小时净收益' }}（U）{{ order === key ? '↓' : '' }}
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="{ row, estimate } in rows" :key="row.symbol">
            <td><strong>{{ row.symbol }}</strong><small>{{ row.rate < 0 ? '做多' : '做空' }} · {{ row.intervalHours ? row.intervalHours + ' 小时' : '周期未知' }}</small></td>
            <td>{{ formatTradeTime(row.nextFundingTime).slice(5, 16) }}<small>{{ formatFundingCountdown(row.nextFundingTime, now) }}</small></td>
            <td class="numeric" :class="color(row.rate)">{{ formatFundingRate(row.rate) }}<small>标记价 {{ row.markPrice || '—' }}</small></td>
            <td v-if="'reason' in estimate" colspan="6" class="excluded">{{ estimate.reason }}</td>
            <template v-else>
              <td class="numeric">{{ estimate.leverage }}×</td>
              <td class="numeric">{{ estimate.quantity }}<small>{{ number.format(estimate.notional) }} U</small></td>
              <td class="numeric">{{ ((estimate.probability ?? 0) * 100).toFixed(1) }}%<small>同币 {{ estimate.samples }} 笔<span v-if="estimate.peerSamples"> · 参考 {{ estimate.peerSamples }} 笔</span></small></td>
              <td class="numeric">{{ number.format(estimate.funding) }}<small>−{{ number.format(estimate.costs) }}</small></td>
              <td class="numeric" :class="color(estimate.net)"><strong>{{ profit.format(estimate.net) }}</strong></td>
              <td class="numeric" :class="color(estimate.hourly)">{{ estimate.hourly == null ? '—' : profit.format(estimate.hourly) }}</td>
            </template>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state" role="status"><strong>{{ message }}</strong></div>
  </section>
</template>

<style scoped>
.weights, .inputs, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; }
.weights { justify-content: space-between; padding: 12px 22px; font-size: 13px; background: #f2f7f4; }
.inputs input { width: 100px; height: 32px; margin-left: 6px; }
.actions, .explain, small, .excluded { color: var(--muted); font-size: 12px; }
.explain { padding: 10px 22px; line-height: 1.7; }
.explain span, small { display: block; }
small { margin-top: 4px; }
.sort-profit { font: inherit; color: inherit; padding: 4px 0; border: 0; background: transparent; cursor: pointer; }
.sort-profit:hover, th[aria-sort="descending"] .sort-profit { color: var(--green); text-decoration: underline; text-underline-offset: 4px; }
td { font-variant-numeric: tabular-nums; }
@media (max-width: 820px) {
  .weights, .explain { padding-inline: 16px; }
}
</style>
