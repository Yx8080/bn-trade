<script setup lang="ts">
import { computed } from 'vue'
import { ms, relativeMs, timingGroup, timingGroups, timingReference, type FundingTiming } from '../funding-timing'

const props = defineProps<{ timing: FundingTiming; symbol?: string; next?: number }>()
defineEmits<{ select: [symbol: string] }>()
const selected = computed(() => props.symbol ? props.timing.symbols[props.symbol]?.all : props.timing.all)
const contracts = computed(() => Object.entries(props.timing.symbols)
  .filter(([s]) => !props.symbol || props.symbol === s)
  .map(([symbol, groups]) => ({ symbol, ...groups.all }))
  .sort((a, b) => b.ledger.count - a.ledger.count || b.count - a.count || a.symbol.localeCompare(b.symbol)))
const channels = ['rest', 'ws'] as const
const legs = ['entry', 'exit'] as const
const windows = computed(() => timingGroups.map(({ label, key }) => ({
  ...timingReference(props.timing, key, props.symbol), label, key,
  upcoming: !!props.next && timingGroup(props.next).key === key,
})))
</script>

<template>
  <section class="timing" aria-label="资金费结算与平仓参考">
    <div class="intro">
      <h3>{{ symbol || '各币种' }} · 实测中位数</h3>
      <span>本账户近 30 天 · 全时段 · 仅计重测后的样本</span>
    </div>
    <div v-if="contracts.length" class="table-scroll coins" tabindex="0" aria-label="按币种查看实测中位数">
      <table>
        <thead>
          <tr><th>合约</th><th>资金费流水</th><th>账户事件 T</th><th>私有推送收到</th>
            <th>开仓发单 / 末笔成交</th><th>平仓发单 / 末笔成交</th><th>正向流水 / 已核对</th></tr>
        </thead>
        <tbody>
          <tr v-for="row in contracts" :key="row.symbol">
            <td><button type="button" class="text-button" @click="$emit('select', row.symbol)">{{ row.symbol }}</button></td>
            <td v-for="(item, index) in [row.ledger, row, row.arrival]" :key="index">
              <b>{{ item.p50 == null ? '—' : relativeMs(item.p50) }}</b> <small>{{ item.count }} 条</small>
            </td>
            <td v-for="leg in legs" :key="leg">
              <template v-for="channel in channels" :key="channel">
                <div v-if="row.orders[channel]?.[leg]">
                  {{ channel.toUpperCase() }} {{ relativeMs(row.orders[channel]![leg]!.sent) }} / {{ relativeMs(row.orders[channel]![leg]!.filled) }}
                  <small>{{ row.orders[channel]![leg]!.count }} 笔</small>
                </div>
              </template>
              <template v-if="!row.orders.ws?.[leg] && !row.orders.rest?.[leg]">—</template>
            </td>
            <td>{{ row.bills.received }} / {{ row.bills.count }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="notes">
      <p v-if="!contracts.length">暂未采集到{{ symbol || '本账户' }}的实盘样本。首轮有记录就会显示中位数。</p>
      <p v-else>流水、事件和收到时间从结算整点起算。开平仓两列从各自的计划发单时刻起算，正数表示晚。只统计一次平完且成交量核对完整的实盘，按实际通道分组。</p>
    </div>
    <div class="intro">
      <h3>结算时间与平仓参考</h3>
      <span>近 30 天 · {{ symbol || '本账户全部合约' }} · 北京时间</span>
    </div>
    <dl class="numbers">
      <div><dt>资金费流水中位数</dt><dd>{{ ms(selected?.ledger.p50) }}</dd>
        <span>{{ selected?.ledger.count ?? 0 }} 条 · {{ selected?.ledger.periods ?? 0 }} 轮</span></div>
      <div><dt>资金费流水 P95</dt><dd>{{ ms(selected?.ledger.p95) }}</dd>
        <span>从计划结算时刻起算</span></div>
      <div><dt>账户事件 T 中位数</dt><dd>{{ ms(selected?.p50) }}</dd>
        <span>{{ selected?.count ?? 0 }} 条 · P95 {{ ms(selected?.p95) }}</span></div>
      <div><dt>实盘查到正向流水</dt><dd>{{ selected?.bills.received ?? 0 }} / {{ selected?.bills.count ?? 0 }}</dd>
        <span>仅计一次平完且核过账的计划</span></div>
    </dl>
    <div class="table-scroll" tabindex="0" aria-label="各时段平仓延迟参考">
      <table>
        <thead><tr><th>计划结算时段</th><th>取样范围</th><th>中位数 / P95</th>
          <th>WS 发单参考</th><th>REST 发单参考</th><th>正向流水 / 已核对</th></tr></thead>
        <tbody>
          <tr v-for="w in windows" :key="w.key" :class="{ next: w.upcoming }">
            <td>{{ w.label }} <strong v-if="w.upcoming">· 下次</strong></td>
            <td>{{ w.local ? symbol : '账户跨合约' }} · {{ w.source }} · {{ w.basis.count }} 条 / {{ w.basis.periods }} 轮</td>
            <td><b>{{ ms(w.basis.p50) }}</b> / {{ ms(w.basis.p95) }}</td>
            <td><b>{{ ms(w.ws) }}</b></td><td><b>{{ ms(w.rest) }}</b></td>
            <td>{{ w.sample.bills.received }} / {{ w.sample.bills.count }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="notes">
      <p>发单参考 = 同时段中位数 − 该通道从发单到末笔成交的中位耗时，向上取整。
        WS {{ ms(timing.ws.p50) }}（{{ timing.ws.count }} 笔），REST {{ ms(timing.rest.p50) }}（{{ timing.rest.count }} 笔）。</p>
      <p>单合约不足 3 轮时参考账户同时段数据，流水不足 3 轮时用账户事件 T。两者均少于 3 轮或通道少于 3 笔时不推算。
        账户事件 T 和流水时间都无法确定仓位采样时点。中位数仅供比较，不保证收款或盈利。</p>
      <p v-if="selected?.bills.count">有正向流水的最早平仓成交 {{ ms(selected.bills.earliestPaid) }}，
        暂无流水的最晚平仓成交 {{ ms(selected.bills.latestEmpty) }}。同合约其他持仓也可能产生流水。</p>
    </div>
  </section>
</template>

<style scoped>
.timing { border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.intro { display: flex; gap: 6px 14px; align-items: baseline; flex-wrap: wrap; padding: 16px 22px 10px; }
h3 { color: var(--ink); font-size: 15px; margin: 0; }
.numbers { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); padding: 6px 22px 16px; gap: 14px; }
dd { color: var(--ink); font-weight: 650; font-size: 22px; margin: 4px 0; }
.numbers div:first-child dd, .next strong { color: var(--green); }
.coins { max-height: 280px; }
.coins th { position: sticky; top: 0; background: #f4f7f4; }
.coins small { color: var(--muted); margin-left: 3px; font-size: 11px; }
.coins button { padding: 0; font-size: 13px; }
.coins td:nth-child(2) { color: var(--green); }
th, td { padding: 10px 14px; }
td { color: var(--ink); }
.next { background: #eff7f2; }
.notes { padding: 10px 22px 14px; line-height: 1.75; }
@media (max-width: 760px) {
  .numbers { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .intro, .numbers, .notes { padding-inline: 14px; }
  dd { font-size: 19px; }
}
</style>
