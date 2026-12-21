<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { ArrowLeft } from '@element-plus/icons-vue'
import { portfolioDisplayId } from '../portfolios'
import type { MonitoredPosition } from '../usePortfolioHistory'
import HyperliquidFills from './HyperliquidFills.vue'
import MonitoredPositionTrades from './MonitoredPositionTrades.vue'
import MonitoredPositionsTable from './MonitoredPositionsTable.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{
  underlying: string
  rows: MonitoredPosition[]
  names: ReadonlyMap<string, string>
  visible: boolean
}>()
const emit = defineEmits<{ quote: [symbol: string]; close: [] }>()
const activity = shallowRef<MonitoredPosition>()
const activityRow = computed(() => props.rows.find(row => row.key === activity.value?.key))
const viewReductions = ref(false)
const scrollHost = ref<HTMLElement>()
const backButton = ref<HTMLButtonElement>()
let activityTrigger: HTMLButtonElement | undefined
let previousScrollTop = 0

function name(row: MonitoredPosition) {
  return props.names.get(row.portfolioId) ?? portfolioDisplayId(row.portfolioId)
}

function openActivity(row: MonitoredPosition, trigger: HTMLButtonElement, reductions: boolean) {
  previousScrollTop = scrollHost.value?.scrollTop ?? 0
  activityTrigger = trigger
  viewReductions.value = reductions
  activity.value = row
  void nextTick(() => {
    if (scrollHost.value) scrollHost.value.scrollTop = 0
    backButton.value?.focus({ preventScroll: true })
  })
}

function returnToPositions() {
  activity.value = undefined
  void nextTick(() => {
    if (scrollHost.value) scrollHost.value.scrollTop = previousScrollTop
    const target = activityTrigger?.isConnected ? activityTrigger : scrollHost.value
    target?.focus({ preventScroll: true })
    activityTrigger = undefined
  })
}
</script>

<template>
  <WorkspaceDialog class="asset-position-dialog" :class="{ 'showing-activity': activity }"
    :title="underlying + ' 持仓'" @close="emit('close')">
    <div v-if="activity" class="activity-navigation">
      <button ref="backButton" class="text-button" type="button" @click="returnToPositions">
        <ArrowLeft aria-hidden="true" />返回持仓
      </button>
    </div>
    <div ref="scrollHost" class="position-panel-body" tabindex="-1">
      <div v-show="!activity">
        <template v-if="rows.length">
          <p class="position-count">{{ rows.length }} 个仓位</p>
          <MonitoredPositionsTable :rows="rows" :names="names" :visible="visible && !activity" holdings
            @activity="openActivity" @quote="emit('quote', $event)" />
        </template>
        <p v-else class="blank-row" role="status">暂无符合当前筛选条件的仓位。</p>
      </div>
      <div v-if="activity" class="position-activity">
        <HyperliquidFills v-if="activity.source === 'hyperliquid'" :portfolio-id="activity.portfolioId"
          :name="name(activity)" :symbol="activity.symbol" :position="activityRow ?? activity"
          :initial-reductions="viewReductions" embedded />
        <MonitoredPositionTrades v-else-if="activity.source === 'binance'" :portfolio-id="activity.portfolioId"
          :name="name(activity)" :group="activityRow ?? activity" :visible="visible" :manual="false" embedded />
      </div>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.asset-position-dialog {
  --position-dialog-top: clamp(20px, 12dvh, 160px);
  position: fixed;
  inset: var(--position-dialog-top) 0 auto;
  margin: 0 auto;
  width: min(1560px, calc(100% - 48px));
  max-height: calc(100dvh - var(--position-dialog-top) - 24px);
  padding: 0;
  overflow: hidden;
}
.asset-position-dialog[open] { display: grid; grid-template-rows: auto minmax(0, 1fr); }
.asset-position-dialog.showing-activity[open] { grid-template-rows: auto auto minmax(0, 1fr); }
.asset-position-dialog :deep(.dialog-heading) {
  margin: 0;
  padding: 14px clamp(16px, 2.4vw, 27px);
  border-bottom: 1px solid var(--line);
}
.asset-position-dialog :deep(.dialog-heading h2) { font-size: 22px; }
:global(html:has(.asset-position-dialog[open])) { overflow: hidden; scrollbar-gutter: stable; }
.position-panel-body {
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 16px clamp(16px, 2.4vw, 27px) 20px;
}
.position-count { margin: 0 0 9px; color: var(--muted); font-size: 13px; }
.activity-navigation { padding: 11px clamp(16px, 2.4vw, 27px); border-bottom: 1px solid var(--line); background: #f8faf7; }
.position-activity :deep(td) { font-size: 14px; }
.position-activity :deep(.monitor-trade-inline .scrolling-table) { max-height: min(58dvh, 740px); }
@media (max-width: 750px) {
  .asset-position-dialog { --position-dialog-top: 12px; width: calc(100% - 24px); }
  .asset-position-dialog :deep(.dialog-heading h2) { font-size: 20px; }
  .position-panel-body { padding-block: 14px; }
}
</style>
