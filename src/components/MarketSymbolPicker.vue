<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, useId, watch } from 'vue'
import { Search } from '@element-plus/icons-vue'
import { isUsdtFuturesSymbol } from '../futures'
import { fetchPriceMarkets, normalizePriceQuery, suggestPriceSymbols } from '../trades'

const symbol = defineModel<string>({ required: true })
const input = ref(symbol.value)
const inputId = useId()
const listId = `${inputId}-suggestions`
const catalog = shallowRef<Set<string>>()
const searching = ref(false)
const highlighted = ref(-1)
const issue = ref('')
const query = computed(() => normalizePriceQuery(input.value))
const suggestions = computed(() => catalog.value ? suggestPriceSymbols(catalog.value, query.value) : [])
const expanded = computed(() => searching.value && suggestions.value.length > 0)
const activeOption = computed(() => expanded.value ? suggestions.value[highlighted.value] : undefined)
const optionId = (pair: string) => `${listId}-${pair}`

let catalogRequest: AbortController | undefined
async function loadCatalog() {
  if (catalog.value || catalogRequest) return
  const controller = new AbortController()
  catalogRequest = controller
  try {
    const markets = await fetchPriceMarkets(controller.signal)
    if (!controller.signal.aborted) {
      catalog.value = new Set(markets.filter(market => market.quoteAsset === 'USDT' && isUsdtFuturesSymbol(market.symbol))
        .map(market => market.symbol))
    }
  } catch {
    // A full USDT symbol can still be queried while the catalog is unavailable.
  } finally {
    catalogRequest = undefined
  }
}

function closeSuggestions() {
  searching.value = false
  highlighted.value = -1
  issue.value = ''
}

function reset() {
  input.value = symbol.value
  closeSuggestions()
}

function select(pair: string) {
  symbol.value = pair
  input.value = pair
  closeSuggestions()
}

function focus(event: FocusEvent) {
  (event.target as HTMLInputElement).select()
  void loadCatalog()
}

function search() {
  searching.value = true
  highlighted.value = -1
  issue.value = ''
}

function moveHighlight(event: KeyboardEvent, direction: number) {
  if (event.isComposing || !suggestions.value.length) return
  event.preventDefault()
  searching.value = true
  const last = suggestions.value.length - 1
  highlighted.value = direction < 0 && highlighted.value < 0 ? last
    : Math.max(0, Math.min(last, highlighted.value + direction))
  const pair = activeOption.value
  if (pair) void nextTick(() => document.getElementById(optionId(pair))?.scrollIntoView({ block: 'nearest' }))
}

function submit() {
  if (activeOption.value) {
    select(activeOption.value)
    return
  }
  const pair = query.value.endsWith('USDT') ? query.value : query.value + 'USDT'
  if (catalog.value?.has(pair) ?? isUsdtFuturesSymbol(query.value)) {
    select(pair)
    return
  }
  searching.value = true
  issue.value = suggestions.value.length ? '请选择一个交易对。'
    : catalog.value ? '未找到该 USDT 交易对。' : '请输入完整的 USDT 交易对，例如 BTCUSDT。'
}

function cancel(event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  reset()
}

watch(symbol, reset)
onMounted(loadCatalog)
onUnmounted(() => catalogRequest?.abort())
</script>

<template>
  <form class="field" @submit.prevent="submit">
    <label :for="inputId">USDT 交易对</label>
    <div class="symbol-combobox">
      <Search aria-hidden="true" />
      <input
        :id="inputId"
        v-model="input"
        type="search"
        role="combobox"
        aria-autocomplete="list"
        :aria-controls="expanded ? listId : undefined"
        :aria-expanded="expanded"
        :aria-activedescendant="activeOption ? optionId(activeOption) : undefined"
        :aria-invalid="!!issue || undefined"
        placeholder="搜索交易对"
        autocomplete="off"
        enterkeyhint="search"
        spellcheck="false"
        required
        @focus="focus"
        @input="search"
        @blur="reset"
        @keydown.down="moveHighlight($event, 1)"
        @keydown.up="moveHighlight($event, -1)"
        @keydown.esc="cancel"
      />
      <ul v-if="expanded" :id="listId" class="symbol-options" role="listbox" aria-label="交易对建议">
        <li v-for="pair in suggestions" :id="optionId(pair)" :key="pair" role="option"
          :aria-selected="pair === activeOption" @mousedown.prevent @click="select(pair)">
          {{ pair }}
        </li>
      </ul>
    </div>
    <p v-if="issue" class="symbol-issue" role="status">{{ issue }}</p>
  </form>
</template>

<style scoped>
.symbol-combobox { position: relative; }
.symbol-combobox > svg {
  position: absolute;
  inset: 0 auto 0 10px;
  width: 15px;
  height: 15px;
  margin-block: auto;
  color: var(--muted);
  pointer-events: none;
}
.symbol-combobox input { padding-inline-start: 32px; }
.symbol-options {
  position: absolute;
  z-index: 2;
  inset: calc(100% + 4px) 0 auto;
  max-height: min(15rem, 50dvh);
  overflow-y: auto;
  margin: 0;
  padding: 4px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: #fff;
  box-shadow: 0 6px 18px #172e2e18;
  list-style: none;
}
.symbol-options li {
  padding: 8px;
  border-radius: 4px;
  color: var(--ink);
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
}
.symbol-options li:hover,
.symbol-options li[aria-selected='true'] {
  background: #f0f7eb;
  color: var(--green);
}
.symbol-issue { color: #943f2d; font-weight: 500; }
</style>
