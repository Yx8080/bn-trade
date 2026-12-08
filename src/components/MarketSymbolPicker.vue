<script setup lang="ts">
import { computed, nextTick, ref, useId, useTemplateRef } from 'vue'
import { ArrowDown, Search } from '@element-plus/icons-vue'
import { formatNumber } from '../trades'

const props = defineProps<{ history: { symbol: string; price: string }[] }>()
const input = defineModel<string>({ required: true })
const emit = defineEmits<{ select: [symbol: string] }>()
const inputId = useId()
const listId = `${inputId}-history`
const inputField = useTemplateRef('inputField')
const expanded = ref(false)
const filter = ref('')
const highlighted = ref('')
const options = computed(() => props.history.filter(entry => entry.symbol.includes(filter.value)))
const activeOption = computed(() => options.value.find(entry => entry.symbol === highlighted.value))
const optionId = (symbol: string) => `${listId}-${symbol}`

function closeHistory() {
  expanded.value = false
  filter.value = ''
  highlighted.value = ''
}

function toggleHistory() {
  if (expanded.value) {
    closeHistory()
  } else {
    inputField.value?.focus()
    expanded.value = true
  }
}

function filterHistory(event: Event) {
  filter.value = (event.target as HTMLInputElement).value.trim().toUpperCase()
  highlighted.value = ''
  expanded.value = true
}

function moveHighlight(event: KeyboardEvent, direction: number) {
  if (event.isComposing) return
  event.preventDefault()
  expanded.value = true
  const last = options.value.length - 1
  if (last < 0) return
  const current = options.value.findIndex(entry => entry.symbol === highlighted.value)
  const next = direction < 0 && current < 0 ? last : Math.max(0, Math.min(last, current + direction))
  highlighted.value = options.value[next].symbol
  const id = optionId(highlighted.value)
  void nextTick(() => document.getElementById(id)?.scrollIntoView({ block: 'nearest' }))
}

function choose(symbol: string) {
  closeHistory()
  emit('select', symbol)
}

function selectHighlighted(event: KeyboardEvent) {
  if (event.isComposing || !expanded.value || !activeOption.value) return
  event.preventDefault()
  choose(activeOption.value.symbol)
}
</script>

<template>
  <form class="symbol-search" @submit.prevent="choose(input)">
    <div class="field">
      <label :for="inputId">USDT 交易对</label>
      <div class="symbol-combobox">
        <input
          :id="inputId"
          ref="inputField"
          v-model="input"
          role="combobox"
          aria-autocomplete="list"
          :aria-controls="listId"
          :aria-expanded="expanded"
          :aria-activedescendant="expanded && activeOption ? optionId(activeOption.symbol) : undefined"
          placeholder="BTCUSDT"
          autocomplete="off"
          spellcheck="false"
          required
          @focus="expanded = true"
          @click="expanded = true"
          @input="filterHistory"
          @blur="closeHistory"
          @keydown.down="moveHighlight($event, 1)"
          @keydown.up="moveHighlight($event, -1)"
          @keydown.enter="selectHighlighted"
          @keydown.esc="closeHistory"
        />
        <button
          class="symbol-history-toggle"
          type="button"
          tabindex="-1"
          :aria-label="expanded ? '收起查询记录' : '展开查询记录'"
          :aria-controls="listId"
          :aria-expanded="expanded"
          @mousedown.prevent
          @click="toggleHistory"
        >
          <ArrowDown aria-hidden="true" />
        </button>
        <div v-show="expanded" class="symbol-history" @mousedown.prevent>
          <div v-if="options.length" class="symbol-history-heading" aria-hidden="true">
            <span>最近查询</span>
            <span>最近报价</span>
          </div>
          <p v-else class="symbol-history-empty" role="status">{{ filter ? '没有匹配的查询记录' : '暂无查询记录' }}</p>
          <ul :id="listId" class="symbol-history-options" role="listbox" aria-label="交易对查询记录">
            <li
              v-for="entry in options"
              :id="optionId(entry.symbol)"
              :key="entry.symbol"
              role="option"
              :aria-selected="entry.symbol === highlighted"
              @click="choose(entry.symbol)"
            >
              <span :title="entry.symbol">{{ entry.symbol.slice(0, -4) }}</span>
              <strong>{{ entry.price ? formatNumber(Number(entry.price)) + ' USDT' : '—' }}</strong>
            </li>
          </ul>
        </div>
      </div>
    </div>
    <button class="btn" type="submit">
      <Search aria-hidden="true" />
      查询
    </button>
  </form>
</template>
