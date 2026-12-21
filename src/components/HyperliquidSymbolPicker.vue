<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { Search } from '@element-plus/icons-vue'
import { hyperliquidSymbols, type HyperliquidMarket } from '../hyperliquid-trading'

const props = defineProps<{ markets: HyperliquidMarket[]; error: string; invalid: string }>()
const value = defineModel<string>({ required: true })
const id = useId()
const listId = id + '-options'
const input = ref<HTMLInputElement>()
const expanded = ref(false)
const index = ref(-1)
const cursor = ref(0)
const token = computed(() => {
  const start = value.value.slice(0, cursor.value).search(/[^\s,，、]*$/)
  const tail = value.value.slice(cursor.value).search(/[\s,，、]/)
  const end = tail < 0 ? value.value.length : cursor.value + tail
  return { start, end, query: value.value.slice(start, end).toUpperCase() }
})
const matches = computed(() => {
  const { query, start, end } = token.value
  const other = new Set(hyperliquidSymbols(value.value.slice(0, start) + ' ' + value.value.slice(end)))
  const result = props.markets.filter(({ coin }) => !other.has(coin.toUpperCase()) && coin.toUpperCase().includes(query))
  const rank = (coin: string) => coin.toUpperCase() === query ? 0 : coin.toUpperCase().startsWith(query) ? 1 : 2
  return result.sort((a, b) => rank(a.coin) - rank(b.coin)).slice(0, 12)
})
const show = computed(() => expanded.value && matches.value.length > 0)
function search() {
  cursor.value = input.value?.selectionStart ?? value.value.length
  expanded.value = true
  index.value = -1
}
function choose(coin: string) {
  const { start, end } = token.value
  const prefix = value.value.slice(0, start) + coin + ', '
  value.value = prefix + value.value.slice(end).replace(/^[\s,，、]+/, '')
  expanded.value = false
  void nextTick(() => input.value?.setSelectionRange(prefix.length, prefix.length))
}
function onKey(event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    expanded.value = false
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (!expanded.value) search()
    const length = matches.value.length
    if (!length) return
    index.value = event.key === 'ArrowDown' ? (index.value + 1) % length : index.value <= 0 ? length - 1 : index.value - 1
    void nextTick(() => document.getElementById(listId + '-' + index.value)?.scrollIntoView({ block: 'nearest' }))
  } else if (event.key === 'Enter') {
    event.preventDefault()
    if (show.value && (index.value >= 0 || token.value.query)) choose(matches.value[Math.max(index.value, 0)].coin)
  }
}
watch(() => token.value.query, () => { index.value = -1 })
</script>

<template>
  <div class="field">
    <label :for="id">跟单标的白名单</label>
    <div class="hy-symbols">
      <Search aria-hidden="true" />
      <input :id="id" ref="input" v-model="value" role="combobox" autocomplete="off" spellcheck="false"
        aria-autocomplete="list" :aria-expanded="show" :aria-controls="show ? listId : undefined"
        :aria-activedescendant="show && index >= 0 ? listId + '-' + index : undefined"
        :aria-invalid="!!invalid" placeholder="搜索合约，例如 BTC、ETH" maxlength="1300"
        @focus="search" @click="search" @input="search" @keydown="onKey" @keyup.left="search" @keyup.right="search"
        @blur="expanded = false" />
      <ul v-if="show" :id="listId" role="listbox" aria-label="Hyperliquid 永续合约">
        <li v-for="(market, i) in matches" :id="listId + '-' + i" :key="market.coin" role="option"
          :aria-selected="index === i" @mousedown.prevent @click="choose(market.coin)">
          <strong>{{ market.coin }}</strong><span>永续 · 最高 {{ market.maxLeverage }}×{{ market.isolatedOnly ? ' · 仅逐仓' : '' }}</span>
        </li>
      </ul>
    </div>
    <p v-if="error" role="status" class="ticket-hint">{{ error }} 请刷新合约列表。</p>
    <p v-else-if="!markets.length" role="status" class="ticket-hint">正在读取 Hyperliquid 合约…</p>
    <p v-else-if="invalid && !show" role="status" class="hy-invalid">{{ invalid }}</p>
    <p v-else class="ticket-hint">可多选或用逗号分隔，留空跟随全部受支持合约。</p>
  </div>
</template>

<style scoped>
.hy-symbols { position: relative; }
.hy-symbols > svg { position: absolute; top: 12px; left: 10px; width: 15px; color: var(--muted); pointer-events: none; }
.hy-symbols input { padding-left: 32px; }
.hy-symbols ul {
  position: absolute; z-index: 3; inset: calc(100% + 4px) 0 auto; margin: 0; padding: 4px; list-style: none;
  background: white; border: 1px solid var(--line); border-radius: 7px; box-shadow: 0 6px 18px #172e2e18;
  max-height: min(212px, 42dvh); overflow: auto;
}
.hy-symbols li { display: flex; align-items: center; justify-content: space-between; padding: 9px; cursor: pointer; border-radius: 4px; font-size: 13px; }
.hy-symbols li:hover, .hy-symbols li[aria-selected='true'] { color: var(--green); background: #f0f7eb; }
.hy-symbols li span { color: var(--muted); font-size: 12px; font-weight: 400; }
.hy-invalid { margin: 0; color: #a33c22; }
</style>
