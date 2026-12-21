<script setup lang="ts">
import { computed } from 'vue'
import { formatNumber, formatTradeAmount, formatTradeTime, type PositionAdjustment } from '../trades'

const props = defineProps<{ adjustment: PositionAdjustment }>()
const position = computed(() => props.adjustment.currentPosition)
</script>

<template>
  <div class="adjustment-holding">
    <template v-if="position?.state === 'open'">
      <strong>{{ position.side === 'LONG' ? '多' : '空' }} {{ formatNumber(position.quantity) }} {{ adjustment.quantityUnit }}</strong>
      <small v-if="position.notional != null && adjustment.notionalAsset" class="muted">
        名义价值 {{ formatTradeAmount(position.notional) }} {{ adjustment.notionalAsset }}
      </small>
    </template>
    <strong v-else-if="position?.state === 'flat'">当前无仓</strong>
    <span v-else class="muted">仓位待更新</span>
    <small v-if="position?.sampledAt != null" class="muted" :title="formatTradeTime(position.sampledAt) + '（北京时间）'">
      {{ position.state === 'unavailable' ? '上次采样' : '截至' }} {{ formatTradeTime(position.sampledAt).slice(5, 19) }}
    </small>
  </div>
</template>

<style scoped>
.adjustment-holding small { display: block; margin-top: 2px; font-size: 11px; }
</style>
