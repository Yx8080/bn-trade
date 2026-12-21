<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { portfolioDisplayName } from '../portfolios'
import { fetchHyperliquidLeaderboard, formatAmount, formatTradeTime, monitorDetailUrl, type HyperliquidCandidate } from '../trades'
import { formatReturnRate } from '../pnl'

defineProps<{ selected: ReadonlySet<string>; saved: ReadonlySet<string>; disabled?: boolean }>()
const emit = defineEmits<{ add: [row: HyperliquidCandidate] }>()
const kind = ref<'whales' | 'smart'>('whales')
const data = shallowRef<Awaited<ReturnType<typeof fetchHyperliquidLeaderboard>>>()
const rows = computed(() => data.value?.[kind.value] ?? [])
const error = ref('')
const loading = ref(false)
const controller = new AbortController()
async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    data.value = await fetchHyperliquidLeaderboard(controller.signal)
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error && cause.name !== 'TimeoutError'
      ? cause.message : '暂时无法读取 Hyperliquid 榜单。'
  } finally { loading.value = false }
}
void load()
onScopeDispose(() => controller.abort())
</script>

<template>
  <section class="wallet-discovery" aria-label="Hyperliquid 钱包发现" :aria-busy="loading">
    <div class="discovery-head">
      <div class="ledger-tabs" role="group" aria-label="钱包榜单">
        <button type="button" :aria-pressed="kind === 'whales'" @click="kind = 'whales'">活跃巨鲸</button>
        <button type="button" :aria-pressed="kind === 'smart'" @click="kind = 'smart'">聪明钱候选</button>
      </div>
      <a href="https://app.hyperliquid.xyz/leaderboard" target="_blank" rel="noopener noreferrer">Hyperliquid 榜单 ↗</a>
    </div>
    <p class="discovery-note">
      {{ kind === 'whales' ? '周成交额至少 $10 万、月成交额至少 $100 万，按账户权益排序。'
        : '满足活跃门槛，权益至少 $25 万、周月均盈利且月度回报为正，按月度盈亏排序。' }}
    </p>
    <p v-if="error || data?.error" class="discovery-note" role="status">
      {{ error || data?.error }} <button type="button" class="text-button" @click="load">重试</button>
    </p>
      <table v-if="rows.length" class="wallet-candidates" aria-label="可添加的 Hyperliquid 钱包">
        <thead><tr><th>钱包</th><th class="numeric">账户权益（USD）</th><th class="numeric">月度盈亏（USD）</th>
          <th class="numeric">月度回报</th><th>操作</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td class="candidate-name">
              <a class="trader-link" :href="monitorDetailUrl(row.id)" :title="row.id.slice('hyperliquid:'.length)"
                target="_blank" rel="noopener noreferrer">{{ portfolioDisplayName(row) }}</a>
            </td>
            <td class="numeric" data-label="账户权益（USD）">{{ formatAmount(row.equity) }}</td>
            <td class="numeric" data-label="月度盈亏（USD）"
              :class="{ gain: (row.pnl ?? 0) > 0, loss: (row.pnl ?? 0) < 0 }">{{ formatAmount(row.pnl, true) }}</td>
            <td class="numeric" data-label="月度回报">{{ formatReturnRate(row.roi) }}</td>
            <td class="candidate-action">
              <button type="button" class="btn small join-wallet" :aria-disabled="selected.has(row.id) || disabled"
                @click="!selected.has(row.id) && !disabled && emit('add', row)">
                {{ selected.has(row.id) ? saved.has(row.id) ? '已监控' : '待保存' : '加入监控' }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    <p v-else-if="!error" class="blank-row" role="status">{{ loading ? '正在读取榜单…' : '暂无符合条件的钱包。' }}</p>
    <p v-if="data" class="discovery-note">榜单{{ data.asOf ? '更新于 ' + formatTradeTime(data.asOf) : '读取于 ' + formatTradeTime(data.fetchedAt) }} · UTC+8</p>
  </section>
</template>

<style scoped>
.wallet-discovery { padding: 0 16px 12px; }
.discovery-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 8px; border-bottom: 1px solid var(--line); }
.discovery-head a { color: var(--green); font-size: 12px; }
.ledger-tabs button { min-height: 38px; font-size: 13px; }
.ledger-tabs button[aria-pressed='true'] { border-color: var(--green); color: var(--green); }
.discovery-note { padding: 9px 0; color: var(--muted); font-size: 12px; }
.wallet-candidates { width: 100%; table-layout: fixed; }
.wallet-candidates td, .wallet-candidates th { padding: 8px 9px; white-space: normal; overflow-wrap: anywhere; }
.wallet-candidates th { position: sticky; top: 0; z-index: 1; }
.wallet-candidates th:first-child { width: 30%; }
.wallet-candidates th:nth-child(4) { width: 13%; }
.wallet-candidates th:last-child { width: 104px; }
.candidate-action, .wallet-candidates th:last-child { text-align: right; }
.join-wallet[aria-disabled='true'] { background: #f2f6f1; border-color: var(--line); color: var(--muted); cursor: default; }
@media (max-width: 640px) {
  .wallet-candidates, .wallet-candidates tbody { display: block; }
  .wallet-candidates thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .wallet-candidates tbody tr {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    align-items: center;
    gap: 7px 8px;
    padding: 10px 0;
    border-bottom: 1px solid var(--line);
  }
  .wallet-candidates td { padding: 0; border: 0; text-align: left; }
  .wallet-candidates td[data-label]::before { content: attr(data-label); display: block; margin-bottom: 2px; color: var(--muted); font-size: 11px; }
  .candidate-name { grid-column: 1 / 3; }
  .wallet-candidates .candidate-action { grid-column: 3; grid-row: 1; justify-self: end; }
}
</style>
