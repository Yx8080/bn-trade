<script setup lang="ts">
import { computed } from 'vue'
import { ArrowRight, BottomRight, TopRight } from '@element-plus/icons-vue'
import { amount, color, pct, quote, signalLabels, statusText, type Opportunity, type SignalKind } from '../alpha'
import { formatTradeTime, type AlphaRow } from '../trades'
import AlphaRoundRange from './AlphaRoundRange.vue'

const props = defineProps<{ entries: { row: AlphaRow; item: Opportunity }[]; ready: number; supported: number }>()
defineEmits<{ open: [row: AlphaRow, kind: SignalKind]; market: []; rules: [kind: 'breakout' | 'short'] }>()
const rank = { triggered: 0, weak: 1, syncing: 1, pending: 2, warning: 3, extended: 4 }
function jumpToRisk() { document.getElementById('alpha-extended')?.scrollIntoView({ block: 'start' }) }
const extended = computed(() => props.entries.filter(e => e.item.status === 'extended')
  .sort((a,b) => (b.row.analysis?.active?.at ?? 0) - (a.row.analysis?.active?.at ?? 0) || a.row.symbol.localeCompare(b.row.symbol)))
const sections = computed(() => {
  const ordered = props.entries.filter(e => e.item.status !== 'extended').sort((a, b) =>
    rank[a.item.status] - rank[b.item.status] ||
    (b.row.analysis?.active?.at ?? 0) - (a.row.analysis?.active?.at ?? 0) ||
    a.item.kind.localeCompare(b.item.kind) || a.row.symbol.localeCompare(b.row.symbol))
  return [true, false].map(long => {
    const list = ordered.filter(({ item }) => long === (item.kind === 'base' || item.kind === 'breakout'))
    return { long, list, triggered: list.filter(x => ['triggered', 'syncing'].includes(x.item.status)).length,
      weak: list.filter(x => x.item.status === 'weak').length,
      pending: list.filter(x => x.item.status === 'pending').length, warning: list.filter(x => x.item.status === 'warning').length }
  })
})
</script>

<template>
  <template v-for="section in sections" :key="String(section.long)">
  <section class="panel ledger-card board"
    :class="{ bearish: !section.long }" :aria-label="section.long ? '做多机会' : '做空机会'">
    <div class="ledger-heading">
      <div class="direction-heading">
        <span class="icon"><component :is="section.long ? TopRight : BottomRight" aria-hidden="true" /></span>
        <h2>{{ section.long ? '做多机会' : '做空机会' }}</h2>
        <span class="counter">跟踪中 <b>{{ section.triggered }}</b></span>
        <a v-if="section.long && extended.length" class="heat-link" href="#alpha-extended" @click.prevent="jumpToRisk">追高观察 {{ extended.length }} ↓</a>
        <span v-if="section.weak" class="counter">转弱 <b>{{ section.weak }}</b></span>
        <span class="counter">待确认 <b>{{ section.pending }}</b></span>
        <span v-if="!section.long" class="counter">风险提示 <b>{{ section.warning }}</b></span>
      </div>
      <button type="button" class="text-button" @click="$emit('rules', section.long ? 'breakout' : 'short')">
        {{ section.long ? '怎样确认突破？' : '怎样确认破位？' }}
      </button>
    </div>
    <div v-if="section.list.length" class="table-scroll">
      <table>
        <thead>
          <tr><th>币种</th><th class="numeric">流通市值</th><th class="numeric">Alpha 现价</th>
            <th class="numeric">{{ section.long ? '24h 涨跌' : '7 日涨跌' }}</th>
            <th v-if="!section.long" class="numeric">资金费率</th>
            <th>策略</th><th>当前状态</th><th>触发依据 / 等待条件</th><th aria-label="详情"></th></tr>
        </thead>
        <tbody>
          <template v-for="{ row, item } in section.list" :key="row.alphaId">
          <tr :class="[item.status, { tracked: row.analysis?.active }]" @click="$emit('open', row, item.kind)">
            <td>
              <button class="asset-button" type="button" :aria-label="'查看 ' + row.symbol + ' ' + signalLabels[item.kind] + ' 依据'"
                @click.stop="$emit('open', row, item.kind)">
                <img v-if="row.icon" :src="row.icon" alt="" referrerpolicy="no-referrer"
                  @error="($event.target as HTMLImageElement).hidden = true" />
                <strong>{{ row.symbol }}</strong>
              </button>
            </td>
            <td class="numeric">{{ amount(row.marketCap) }}</td>
            <td class="numeric">{{ quote(row.price) }}
              <small v-if="row.analysis?.price" title="折算为单币的最新永续合约成交价">永续 {{ quote(row.analysis.price / row.multiplier) }}</small>
            </td>
            <td v-if="section.long" class="numeric" :class="color(row.change24h)">{{ pct(row.change24h) }}</td>
            <template v-else>
              <td class="numeric" :class="color(row.analysis?.change7d)">{{ pct(row.analysis?.change7d) }}</td>
              <td class="numeric">{{ pct(row.analysis?.rate, 4) }}</td>
            </template>
            <td class="strategy">{{ signalLabels[item.kind] }}
              <small v-if="row.analysis?.active?.promotedAt">低位埋伏后突破</small>
              <small v-else-if="item.kind === 'breakout' && row.analysis?.breakoutProof && !row.analysis.active">
                前高 {{ quote(row.analysis.breakoutProof.level) }}
              </small>
              <small v-if="item.kind === 'base' && row.analysis?.position != null">30 日位置 {{ row.analysis.position.toFixed(1) }}%</small>
            </td>
            <td><span class="state">{{ statusText[item.status] }}</span>
              <small v-if="row.analysis?.active">{{ formatTradeTime(row.analysis.active.at).slice(11) }}</small>
            </td>
            <td class="explanation">{{ item.reason }}<small>{{ item.value }}</small></td>
            <td class="end"><ArrowRight aria-hidden="true" /></td>
          </tr>
          <tr v-if="row.analysis?.active" class="range-row" :class="item.status" @click="$emit('open', row, item.kind)">
            <td :colspan="section.long ? 8 : 9">
              <AlphaRoundRange :round="row.analysis.active" :price="row.analysis.fresh ? row.analysis.price : null" compact />
            </td>
          </tr>
          </template>
        </tbody>
      </table>
    </div>
    <div v-else class="quiet">
      <strong v-if="ready < supported">正在核对小时线 · {{ ready }} / {{ supported }}</strong>
      <template v-else-if="section.long">
        <strong>暂时没有符合条件的做多机会</strong>
        <span>低位筛选或突破回踩达标后，仅差一项确认的币种会出现在这里。</span>
        <button class="text-button" type="button" @click="$emit('market')">查看全部行情</button>
      </template>
      <template v-else>
        <strong>暂时没有做空信号或高位预警</strong>
        <span>高位预警后跟踪 48 小时，结合破位反抽、量能、买盘和费率回升确认。</span>
      </template>
    </div>
  </section>
  <section v-if="section.long && extended.length" id="alpha-extended"
    class="panel ledger-card board extended-board" aria-label="追高观察">
    <div class="ledger-heading">
      <div class="direction-heading">
        <h2>追高观察</h2><span class="counter">{{ extended.length }} 个 · 仅跟踪价格</span>
      </div>
      <button type="button" class="text-button" @click="$emit('rules','breakout')">查看过滤规则</button>
    </div>
    <div class="table-scroll">
      <table>
        <thead><tr>
          <th>币种</th><th class="numeric">合约现价</th><th class="numeric">突破前高</th>
          <th class="numeric">回到前高</th><th>观察原因</th><th>记录状态</th><th aria-label="详情"></th>
        </tr></thead>
        <tbody>
          <template v-for="{ row, item } in extended" :key="row.alphaId">
            <tr :class="{tracked: row.analysis?.active}" @click="$emit('open',row,'breakout')">
              <td>
                <button type="button" class="asset-button" :aria-label="'查看 ' + row.symbol + ' 追高风险'"
                  @click.stop="$emit('open',row,'breakout')">
                  <img v-if="row.icon" :src="row.icon" alt="" referrerpolicy="no-referrer"
                    @error="($event.target as HTMLImageElement).hidden = true" />
                  <strong>{{ row.symbol }}</strong>
                </button>
              </td>
              <td class="numeric">{{ quote(row.analysis?.price) }}</td>
              <td class="numeric">{{ quote(row.analysis?.entry?.level ?? row.analysis?.active?.level) }}</td>
              <td class="numeric">
                <b v-if="row.analysis?.fresh && row.analysis.entry" class="loss">
                  {{ row.analysis.entry.toLevel > 0 ? '已跌破' : pct(row.analysis.entry.toLevel) }}
                </b><template v-else>—</template>
              </td>
              <td>{{ item.reason }}
                <small>{{ item.when }}</small>
              </td>
              <td><span class="state">{{ row.analysis?.active?.kind === 'breakout' ? '原信号跟踪' : '仅观察' }}</span>
                <small v-if="row.analysis?.active">{{ formatTradeTime(row.analysis.active.at).slice(11) }}</small>
              </td>
              <td class="end"><ArrowRight aria-hidden="true" /></td>
            </tr>
            <tr v-if="row.analysis?.active" class="range-row" @click="$emit('open',row,'breakout')">
              <td colspan="7"><AlphaRoundRange :round="row.analysis.active" :price="row.analysis.fresh ? row.analysis.price : null" compact /></td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p class="explain">按合约现价计算回到前高的涨跌幅。价格可能继续下跌，前高不能限定亏损。原有信号保留首次触发记录。</p>
  </section>
  </template>
  <p class="footnote">涨跌幅从首次触发的合约价算起。盘中转弱仍跟踪，恢复后沿用原记录。待确认和风险提示均不计入模拟交易。</p>
</template>

<style scoped>
.board { --side: #137455; --tint: #e5f4ec; }
.board.bearish { --side: #ab493e; --tint: #faebe8; margin-top: 16px; }
.extended-board { margin-top: 16px; scroll-margin-top: 16px; }
.extended-board .ledger-heading { background: #fff9ee; }
.extended-board h2, .heat-link { color: #945600; }
.heat-link { margin-left: 6px; font-size: 12px; text-decoration: none; }
.heat-link:hover { text-decoration: underline; }
.extended-board .state { color: #895417; background: #fff2d8; }
.explain { padding: 11px 20px; line-height: 1.6; font-size: 12px; color: var(--muted); }
.ledger-heading { display: flex; align-items: center; flex-wrap: wrap; padding: 15px 20px; }
.direction-heading, .asset-button { display: inline-flex; align-items: center; gap: 9px; }
.icon { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 8px; background: var(--tint); color: var(--side); }
.icon svg { width: 18px; }
h2 { font-size: 17px; }
.counter { margin-left: 6px; font-size: 12px; color: var(--muted); }
.counter b { color: var(--ink, #1a332c); margin-left: 2px; font-variant-numeric: tabular-nums; }
.text-button { font-size: 12px; }
th, td { padding: 11px 10px; }
th:first-child, td:first-child { padding-left: 20px; }
tbody tr { cursor: pointer; }
tbody tr.triggered { background: color-mix(in srgb, var(--tint) 40%, white); }
tbody tr.triggered td:first-child { box-shadow: inset 3px 0 var(--side); }
tbody tr.weak, tbody tr.syncing { background: #fffbf1; }
tbody tr.weak td:first-child, tbody tr.syncing td:first-child { box-shadow: inset 3px 0 #ce933b; }
.tracked td { border-bottom: 0; padding-bottom: 6px; }
.range-row td { padding: 6px 20px 12px; border-top: 0; }
tbody tr:hover { background: #f4f8f5; }
.asset-button { background: transparent; border: none; padding: 0; font-size: 14px; }
.asset-button img { width: 26px; height: 26px; border-radius: 50%; }
small { display: block; font-size: 11px; margin-top: 3px; }
.strategy { padding-left: 18px; }
.state { padding: 3px 8px; border-radius: 5px; font-weight: 600; font-size: 12px; background: #eef2f7; color: #425873; }
.triggered .state { color: var(--side); background: var(--tint); }
.warning .state, .weak .state, .syncing .state { background: #fff3d9; color: #925611; }
.explanation { white-space: normal; min-width: 164px; max-width: 225px; line-height: 1.45; }
.end { width: 32px; padding-left: 0; padding-right: 16px; color: #869990; }
.end svg { width: 14px; }
.quiet { padding: 23px 16px 28px; display: grid; justify-items: center; gap: 7px; text-align: center; border-top: 1px solid var(--line); line-height: 1.6; }
.quiet strong { font-size: 14px; font-weight: 600; }
.quiet span, .footnote { font-size: 12px; color: var(--muted); }
.footnote { margin: 13px 2px; line-height: 1.7; }
@media(max-width: 1200px) {
  th, td, .strategy { padding-inline: 7px; }
  th:first-child, td:first-child { padding-left: 12px; }
  .asset-button img { display: none; }
}
@media(max-width: 760px) {
  .ledger-heading { gap: 8px; padding: 12px; }
  .direction-heading { flex-wrap: wrap; gap: 6px; }
  .counter { margin: 0; }
  th:first-child, td:first-child:not([colspan]) { position: sticky; left: 0; background: white; }
  th:first-child { background: #f5f7f3; }
}
</style>
