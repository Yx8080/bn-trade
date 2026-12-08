<script setup lang="ts">
import { ref } from 'vue'
import { Delete, Plus } from '@element-plus/icons-vue'
import { okxLeadCode, parseOkxLeadId } from '../../shared/lead-portfolios.js'
import { parsePortfolioId } from '../trades'
import type { LeadExchange, LeadPortfolio } from '../portfolios'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ portfolios: LeadPortfolio[]; exchange: LeadExchange; adding?: boolean; saving?: boolean; saveError?: string }>()
const emit = defineEmits<{ close: []; save: [entries: LeadPortfolio[]] }>()
const okx = props.exchange === 'okx'
const parse = okx ? parseOkxLeadId : parsePortfolioId
const exchangeName = okx ? '欧易' : '币安'
let nextId = 0
function makeRow(id = '', name = '') {
  return { key: ++nextId, id: okxLeadCode(id) ?? id, name }
}
const rows = ref(props.portfolios.map((item) => makeRow(item.id, item.name)))
if (props.adding || !rows.value.length) rows.value.push(makeRow())
const error = ref('')

function pasteIds(event: ClipboardEvent, index: number) {
  const text = event.clipboardData?.getData('text').trim()
  if (!text) return
  const values = text.split(/[\s,，]+/).filter(Boolean)
  if (values.length < 2) return
  event.preventDefault()
  const ids = values.map(parse)
  if (ids.some((id) => !id)) {
    error.value = `批量粘贴的内容中有无效的${exchangeName}带单 ID 或链接。`
    return
  }
  const names = new Map(rows.value.map((row) => [parse(row.id), row.name]))
  rows.value.splice(index, 1, ...ids.map((id) => makeRow(id, names.get(id))))
  error.value = ''
}

function save() {
  const entries: LeadPortfolio[] = []
  const ids = new Set<string>()
  for (const [index, row] of rows.value.entries()) {
    if (!row.id.trim() && !row.name.trim()) continue
    const id = parse(row.id)
    if (!id || ids.has(id)) {
      error.value = id
        ? `第 ${index + 1} 行的组合已存在。`
        : `请检查第 ${index + 1} 行的${exchangeName}带单主页链接或 ID。`
      return
    }
    ids.add(id)
    entries.push({ id, name: row.name.trim() })
  }
  emit('save', entries)
}
</script>

<template>
  <WorkspaceDialog :title="okx ? '管理欧易带单员' : '管理带单组合'" @close="emit('close')">
    <p class="dialog-description">
      {{ okx ? '粘贴欧易合约带单主页链接，或输入 16 位或 18 位带单 ID。可按行批量添加。' :
        '可按行批量粘贴组合 ID 或币安带单链接。保存后，服务会在后台持续监控这些组合。' }}
    </p>
    <form :aria-busy="saving" @submit.prevent="save">
      <div class="edit-rows">
        <div v-for="(row, i) in rows" :key="row.key" class="edit-row">
          <label class="field">
            <span>{{ okx ? '带单主页链接或 ID' : '组合 ID 或带单链接' }}</span>
            <input
              v-model="row.id"
              :aria-label="`组合 ${i + 1} 的 ID 或带单链接`"
              :autofocus="adding && i === rows.length - 1"
              placeholder="输入 ID 或粘贴链接"
              @paste="pasteIds($event, i)"
            />
          </label>
          <label class="field">
            <span>备注名称</span>
            <input
              v-model="row.name"
              :aria-label="`组合 ${i + 1} 的名称`"
              maxlength="80"
              placeholder="选填"
            />
          </label>
          <button
            type="button"
            class="icon-button"
            :aria-label="`移除组合 ${i + 1}`"
            @click="rows.splice(i, 1)"
          >
            <Delete />
          </button>
        </div>
      </div>
      <button type="button" class="text-button add-combo" @click="rows.push(makeRow())">
        <Plus />
        {{ okx ? '添加带单员' : '添加组合' }}
      </button>
      <p v-if="error || saveError" class="notice error" role="alert">{{ error || saveError }}</p>
      <div class="dialog-actions">
        <button type="button" class="btn" @click="emit('close')">取消</button>
        <button class="btn primary" type="submit" :disabled="saving">{{ saving ? '正在保存…' : okx ? '保存带单员' : '保存组合' }}</button>
      </div>
    </form>
  </WorkspaceDialog>
</template>
