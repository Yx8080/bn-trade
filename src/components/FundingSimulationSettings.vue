<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowDown } from '@element-plus/icons-vue'
import { automaticSimulationFloorPercent as floor, automaticSettingsError, simulationMaxNotional } from '../../shared/funding-simulation.js'
import type { AutoSimulation } from '../funding-arbitrage'
import { formatNumber } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ settings: AutoSimulation; saving: boolean; error: string }>()
const emit = defineEmits<{ close: []; save: [settings: AutoSimulation] }>()
// Keep edits separate from the periodically refreshed server report.
const draft = ref({ ...props.settings })
const advanced = ref<HTMLDetailsElement>()
const validation = computed(() => !Number.isFinite(draft.value.minimumPercent) || draft.value.minimumPercent < floor
  ? '最低绝对费率不能低于 ' + floor + '%。' : automaticSettingsError(draft.value))
function save() {
  if (!props.saving && !validation.value) emit('save', { ...draft.value, enabled: props.settings.enabled })
}
function revealAdvanced() {
  if (advanced.value) advanced.value.open = true
}
</script>

<template>
  <WorkspaceDialog title="策略设置" @close="emit('close')">
    <form class="simulation-settings" @submit.prevent="save">
      <p>每轮选绝对费率最高的合约，低于门槛就跳过。</p>
      <div class="sizing-options">
        <div role="group" aria-label="金额方式">
          <button type="button" :aria-pressed="draft.sizingMode === 'margin'" @click="draft.sizingMode = 'margin'">按保证金</button>
          <button type="button" :aria-pressed="draft.sizingMode === 'notional'" @click="draft.sizingMode = 'notional'">按名义仓位</button>
        </div>
        <span class="status active">最高可用杠杆</span>
      </div>
      <div class="fields">
        <label class="field">{{ draft.sizingMode === 'margin' ? '保证金（U）' : '名义仓位（U）' }}
          <input v-model.number="draft.amount" type="number" :min="draft.sizingMode === 'notional' ? 1 : 0.00000001" :max="simulationMaxNotional" step="any" required />
        </label>
        <label class="field">最低绝对费率（%）<input v-model.number="draft.minimumPercent" type="number" :min="floor" max="100" step="any" required /></label>
      </div>
      <p v-if="!validation" class="formula">{{ draft.sizingMode === 'margin' ? '名义仓位' : '保证金' }} = {{ formatNumber(draft.amount) }} U {{ draft.sizingMode === 'margin' ? '×' : '÷' }} 当轮杠杆倍数</p>
      <details ref="advanced" @invalid.capture="revealAdvanced">
        <summary>开平仓时间与费用
          <span>提前 {{ draft.openBeforeMs }} ms · 延后 {{ draft.closeAfterMs }} ms</span>
          <ArrowDown aria-hidden="true" />
        </summary>
        <div class="fields">
          <label class="field">结算前开仓（毫秒）<input v-model.number="draft.openBeforeMs" type="number" min="1" max="3599999" step="1" required /></label>
          <label class="field">结算后平仓（毫秒）<input v-model.number="draft.closeAfterMs" type="number" min="0" max="3599999" step="1" required /></label>
          <label class="field">单边手续费（%）<input v-model.number="draft.feePercent" type="number" min="0" max="5" step="any" required /></label>
          <label class="field">单边额外滑点（%）<input v-model.number="draft.slippagePercent" type="number" min="0" max="5" step="any" required /></label>
        </div>
      </details>
      <p v-if="validation || error" role="alert" class="loss">{{ validation || error }}</p>
      <p v-else>按币安公开档位计算，不下单，不计强平。{{ settings.enabled ? '' : '保存后仍暂停。' }}</p>
      <div class="filter-actions">
        <button type="button" class="btn" @click="emit('close')">取消</button>
        <button type="submit" class="btn primary" :disabled="saving || !!validation">{{ saving ? '保存中…' : '保存设置' }}</button>
      </div>
    </form>
  </WorkspaceDialog>
</template>

<style scoped>
.simulation-settings { display: grid; gap: 16px; }
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.sizing-options { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.sizing-options div { display: flex; padding: 3px; border-radius: 7px; background: #f0f3ef; }
.sizing-options button { border: 0; border-radius: 5px; background: none; padding: 7px 12px; color: var(--muted); font-size: 13px; }
.sizing-options button[aria-pressed="true"] { background: white; color: var(--green); font-weight: 650; box-shadow: 0 1px 3px #12352a1a; }
p { font-size: 13px; line-height: 1.55; }
p:not(.loss), summary span { color: var(--muted); }
.formula { margin-top: -8px; font-size: 12px; }
details { border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
summary { display: flex; align-items: center; gap: 8px; cursor: pointer; padding: 12px; font-size: 13px; font-weight: 600; }
summary::-webkit-details-marker { display: none; }
summary span { flex: 1; text-align: right; font-size: 12px; font-weight: 400; }
summary svg { width: 14px; height: 14px; color: var(--green); }
details[open] svg { transform: rotate(180deg); }
details .fields { border-top: 1px solid var(--line); padding: 12px; }
.filter-actions { justify-content: end; }
@media (max-width: 460px) {
  summary span { display: none; }
  summary svg { margin-left: auto; }
  .sizing-options button { padding-inline: 8px; }
}
</style>
