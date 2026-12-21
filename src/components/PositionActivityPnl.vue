<script setup lang="ts">
import { computed } from 'vue'
import { formatPnlAmount, type PositionActivityValuation } from '../trades'

const props = defineProps<{ position: PositionActivityValuation | null; estimated?: boolean }>()
const pnl = computed(() => props.position?.pnl)
</script>

<template>
  <template v-if="pnl != null">
    <strong :class="{ gain: pnl > 0, loss: pnl < 0 }">
      {{ pnl > 0 ? '浮盈' : pnl < 0 ? '浮亏' : '持平' }} {{ formatPnlAmount(pnl, true) }} {{ position?.pnlAsset }}
    </strong>
    <small v-if="estimated" class="estimate muted">标记价估算</small>
  </template>
  <span v-else class="muted">{{ position ? '待更新' : '—' }}</span>
</template>

<style scoped>
.estimate { display: block; margin-top: 2px; }
</style>
