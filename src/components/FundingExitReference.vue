<script setup lang="ts">
import { computed } from 'vue'
import { ms, openingReference, timingGroup, timingReference, type FundingTiming } from '../funding-timing'
import type { OrderChannel } from '../funding-live'

const props = defineProps<{ timing: FundingTiming; symbol?: string; at: number; channel: OrderChannel;
  delay: number; editable?: boolean }>()
defineEmits<{ apply: [delay: number] }>()
const group = computed(() => timingGroup(props.at).key)
const entry = computed(() => openingReference(props.timing, group.value, props.channel, props.symbol))
const exit = computed(() => timingReference(props.timing, group.value, props.symbol)[props.channel])
</script>

<template>
  <dl class="reference" :aria-label="channel.toUpperCase() + ' 开平仓发单参考'">
    <div>
      <dt title="按历史发单到成交耗时推算">开仓参考 · 按延迟</dt>
      <dd>{{ entry == null ? '样本不足' : '提前 ' + ms(entry) }}</dd>
    </div>
    <div>
      <dt title="按历史结算记录时间和成交通道耗时推算">平仓参考 · 按延迟</dt>
      <dd>{{ exit == null ? '暂无参考' : exit === 0 ? '结算时发单' : '延后 ' + ms(exit) }}
        <button v-if="editable && exit != null && exit !== delay" type="button" class="text-button"
          aria-label="填入平仓延后" @click="$emit('apply', exit)">填入</button>
      </dd>
    </div>
  </dl>
</template>

<style scoped>
.reference { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; padding: 10px 12px;
  color: var(--muted); font-size: 12px; background: #f4f7f4; border: 1px solid var(--line); border-radius: 8px; }
dd { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; margin-top: 4px;
  color: var(--ink); font-size: 14px; font-weight: 650; font-variant-numeric: tabular-nums; }
.text-button { padding: 0; font-size: 12px; }
</style>
