<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { ArrowLeft, ArrowRight, Compass, List, Plus, Sort } from '@element-plus/icons-vue'
import { defaultLeadMailMode, isBinancePortfolioId, isLeadMailMode, parseHyperliquidId, parseOkxLeadId,
  type LeadMailMode, type LeadSource } from '../../shared/lead-portfolios.js'
import { leadSourceNames, portfolioDisplayId, portfolioDisplayName, type LeadPortfolio, type MonitorPortfolio } from '../portfolios'
import { formatReturnRate } from '../pnl'
import { fetchCloseMailStatus, fetchPositionPnl, formatTradeTime, monitorDetailUrl, parsePortfolioId, sendCloseMailTest,
  type CloseMailStatus, type HyperliquidCandidate, type PositionPnlSummary } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'
import HyperliquidDiscovery from './HyperliquidDiscovery.vue'
import HyperliquidFills from './HyperliquidFills.vue'

const props = defineProps<{
  portfolios: MonitorPortfolio[]
  adding?: boolean
  persist: (entries: LeadPortfolio[]) => Promise<MonitorPortfolio[]>
}>()
const emit = defineEmits<{ close: []; positions: [id: string] }>()
const placeholders: Record<LeadSource, string> = {
  binance: '币安组合 ID 或带单链接', okx: '欧易带单 ID 或带单链接', hyperliquid: '0x 钱包地址或 Hyperliquid 链接',
}
const parsers = {
  binance: (input: string) => {
    const id = parsePortfolioId(input)
    return isBinancePortfolioId(id) ? id : undefined
  },
  okx: parseOkxLeadId,
  hyperliquid: parseHyperliquidId,
}
interface Row { key: number; source: LeadSource; id: string; name: string; mailMode?: LeadMailMode }
let nextId = 0
function makeRow(source: LeadSource = 'binance', id = '', name = ''): Row {
  return { key: ++nextId, source, id: portfolioDisplayId(id), name }
}
type View = 'list' | 'discover' | 'fills'
const baseline = shallowRef(props.portfolios.map(item => makeRow(item.source, item.id, item.name)))
const rows = ref(baseline.value.map(row => ({ ...row })))
const activeKey = ref(rows.value[0]?.key)
const view = ref<View>('list')
const discoveryOpened = ref(false)
const mobileDetail = ref(false)
const query = ref('')
const sourceFilter = ref<LeadSource | ''>('')
const sorting = ref(false)
const saving = ref(false)
const saved = ref(false)
const error = ref('')
const scroller = ref<HTMLElement>()
const rowList = ref<HTMLElement>()
const detailHeading = ref<HTMLElement>()
const idInput = ref<HTMLInputElement>()
const placement = ref<{ key: number; before: number }>()
const sortAnnouncement = ref('')
const mailModes = { 'open-close': '仅开仓和平仓', all: '全部（含操作明细）' }
const mailModeLabel = (source: LeadSource, mode: LeadMailMode) =>
  source === 'hyperliquid' && mode === 'open-close' ? '开平仓及大额加空、减空' : mailModes[mode]
const savedModes = computed(() => new Map(props.portfolios.map(({ id, mailMode }) => [id, mailMode])))
const savedWallets = computed(() => new Set(props.portfolios.filter(row => row.source === 'hyperliquid').map(row => row.id)))

const parseId = (row: Row) => parsers[row.source](row.id)
const blank = (row: Row) => !row.id.trim() && !row.name.trim()
const rowName = (row: Row) => portfolioDisplayName({ id: parseId(row) ?? row.id.trim(), name: row.name.trim() }) || '新组合'
function selectedMode(row: Row) {
  const id = parseId(row)
  return row.mailMode ?? (id ? savedModes.value.get(id) : undefined) ?? defaultLeadMailMode(row.source)
}
function changeMode(row: Row, event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (isLeadMailMode(value)) row.mailMode = value
}
function snapshot(list: Row[]) {
  return JSON.stringify(list.filter(row => !blank(row)).map(row => [
    row.source, parseId(row) ?? row.id.trim(), row.name.trim(), selectedMode(row),
  ]))
}
const dirty = computed(() => snapshot(rows.value) !== snapshot(baseline.value))
const filteredRows = computed(() => {
  if (sorting.value) return rows.value
  const search = query.value.trim().toLocaleLowerCase()
  return rows.value.filter(row => (!sourceFilter.value || row.source === sourceFilter.value) &&
    (!search || [row.name, row.id, parseId(row)].some(value => value?.toLocaleLowerCase().includes(search))))
})
const activeRow = computed(() => rows.value.find(row => row.key === activeKey.value))
const original = computed(() => baseline.value.find(row => row.key === activeKey.value))
const originalId = computed(() => original.value && parseId(original.value))
const closedPositionStats = shallowRef<PositionPnlSummary['closedPositions']>([])
const closedStatsUnavailable = ref(false)
const closed = computed(() => closedPositionStats.value.find(row => row.portfolioId === originalId.value))
const winRate = computed(() => closed.value?.withPnl ? closed.value.wins / closed.value.withPnl : null)
const listedWallets = computed(() => new Set(rows.value.flatMap(row => {
  const id = row.source === 'hyperliquid' ? parseId(row) : undefined
  return id ? [id] : []
})))
const draftCount = computed(() => rows.value.filter(row => !blank(row)).length)
const canSave = computed(() => !saving.value && (dirty.value || (!saved.value && draftCount.value > 0)))
function resetDraft(portfolios: MonitorPortfolio[]) {
  const selectedId = activeRow.value && parseId(activeRow.value)
  baseline.value = portfolios.map(item => makeRow(item.source, item.id, item.name))
  rows.value = baseline.value.map(row => ({ ...row }))
  activeKey.value = (rows.value.find(row => parseId(row) === selectedId) ?? rows.value[0])?.key
}
watch(() => props.portfolios, portfolios => {
  if (!dirty.value && !saving.value) resetDraft(portfolios)
})

function switchView(next: View) {
  if (next === 'discover') discoveryOpened.value = true
  view.value = next
  mobileDetail.value = false
  if (scroller.value) scroller.value.scrollTop = 0
}

function selectRow(key: number, focusId = false) {
  const narrow = window.matchMedia('(max-width: 670px)').matches
  const restorePosition = view.value !== 'list' || (narrow && !mobileDetail.value)
  view.value = 'list'
  mobileDetail.value = true
  activeKey.value = key
  void nextTick(() => {
    if (restorePosition && scroller.value) scroller.value.scrollTop = 0
    if (focusId) idInput.value?.focus()
    else if (narrow) detailHeading.value?.focus({ preventScroll: true })
    else detailHeading.value?.scrollIntoView({ block: 'nearest' })
  })
}

function returnToList() {
  switchView('list')
  void nextTick(() => rowList.value?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus())
}

function addPortfolio() {
  const row = rows.value.find(blank) ?? makeRow()
  if (!rows.value.includes(row)) rows.value.push(row)
  query.value = ''
  sourceFilter.value = ''
  sorting.value = false
  error.value = ''
  selectRow(row.key, true)
}

function removeRow(row: Row) {
  const index = rows.value.indexOf(row)
  rows.value.splice(index, 1)
  activeKey.value = (rows.value[index] ?? rows.value.at(-1))?.key
  if (!activeKey.value) mobileDetail.value = false
  error.value = ''
}

function discard() {
  resetDraft(props.portfolios)
  if (!activeKey.value && view.value === 'list') mobileDetail.value = false
  error.value = ''
  saved.value = false
}

interface RowDrag { key: number; pointerId: number; startY: number; y: number; scroller: HTMLElement; frame?: number }
let drag: RowDrag | undefined

function addCandidate(candidate: HyperliquidCandidate) {
  if (saving.value || listedWallets.value.has(candidate.id)) return
  const empty = rows.value.findIndex(blank)
  const row = makeRow('hyperliquid', candidate.id, candidate.name)
  if (empty === -1) rows.value.push(row)
  else rows.value.splice(empty, 1, row)
  activeKey.value = row.key
  error.value = ''
}

function pasteIds(event: ClipboardEvent, row: Row) {
  const text = event.clipboardData?.getData('text').trim()
  if (!text) return
  const values = text.split(/[\s,，]+/).filter(Boolean)
  if (values.length < 2) return
  event.preventDefault()
  const { source } = row
  const ids = values.map(parsers[source])
  if (ids.some(id => !id)) {
    error.value = `批量粘贴中有无效的${leadSourceNames[source]} ID、地址或链接。`
    return
  }
  const existing = new Set(rows.value.filter(item => item !== row).map(parseId))
  const [first, ...rest] = [...new Set(ids)].filter((id): id is string => !!id && !existing.has(id))
  if (!first) {
    error.value = '粘贴的组合都已在列表中。'
    return
  }
  row.id = portfolioDisplayId(first)
  rows.value.splice(rows.value.indexOf(row) + 1, 0, ...rest.map(id => makeRow(source, id)))
  error.value = ''
}

function moveRow(key: number, destination: number) {
  const current = rows.value.findIndex(row => row.key === key)
  if (current < 0 || destination < 0 || destination >= rows.value.length || current === destination) return
  const [row] = rows.value.splice(current, 1)
  rows.value.splice(destination, 0, row)
  sortAnnouncement.value = `${row.name || '组合'}已移到第 ${destination + 1} 行。`
  error.value = ''
}

function moveWithKey(event: KeyboardEvent, index: number) {
  if (drag || saving.value) return
  const steps: Record<string, number> = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.value.length - 1 }
  if (!Object.hasOwn(steps, event.key)) return
  event.preventDefault()
  const button = event.currentTarget as HTMLButtonElement
  moveRow(rows.value[index].key, steps[event.key])
  void nextTick(() => {
    if (!button.isConnected) return
    button.focus({ preventScroll: true })
    button.scrollIntoView({ block: 'nearest' })
  })
}

function startRowDrag(event: PointerEvent, key: number) {
  const body = scroller.value
  if (saving.value || drag || rows.value.length < 2 || !body || event.button !== 0 || !event.isPrimary ||
    !(event.currentTarget instanceof HTMLElement)) return
  event.preventDefault()
  event.currentTarget.setPointerCapture(event.pointerId)
  drag = { key, pointerId: event.pointerId, startY: event.clientY, y: event.clientY, scroller: body }
}

function findPlacement(gesture: RowDrag) {
  const items = rowList.value?.children
  if (!items) return
  let start = 0
  let end = items.length
  while (start < end) {
    const middle = Math.floor((start + end) / 2)
    const rect = items[middle].getBoundingClientRect()
    if (gesture.y < rect.top + rect.height / 2) end = middle
    else start = middle + 1
  }
  if (placement.value?.before !== start) placement.value = { key: gesture.key, before: start }
}

function scrollAndPlace(gesture: RowDrag) {
  const bounds = gesture.scroller.getBoundingClientRect()
  const upper = bounds.top + 34
  const lower = bounds.bottom - 34
  if (gesture.y < upper) gesture.scroller.scrollTop -= Math.min(18, (upper - gesture.y) / 3)
  else if (gesture.y > lower) gesture.scroller.scrollTop += Math.min(18, (gesture.y - lower) / 3)
  findPlacement(gesture)
  gesture.frame = requestAnimationFrame(() => scrollAndPlace(gesture))
}

function moveRowDrag(event: PointerEvent) {
  const gesture = drag
  if (gesture?.pointerId !== event.pointerId) return
  gesture.y = event.clientY
  if (gesture.frame === undefined && Math.abs(gesture.y - gesture.startY) >= 4) scrollAndPlace(gesture)
}

function cancelRowDrag() {
  if (drag?.frame !== undefined) cancelAnimationFrame(drag.frame)
  drag = undefined
  placement.value = undefined
}

function finishRowDrag(event: PointerEvent, drop = false) {
  const gesture = drag
  if (gesture?.pointerId !== event.pointerId) return
  if (drop && !saving.value && placement.value) {
    gesture.y = event.clientY
    findPlacement(gesture)
    const current = rows.value.findIndex(row => row.key === gesture.key)
    const before = placement.value.before
    moveRow(gesture.key, before > current ? before - 1 : before)
  }
  cancelRowDrag()
}

async function save() {
  if (!canSave.value) return
  const entries: LeadPortfolio[] = []
  const ids = new Set<string>()
  for (const row of rows.value) {
    if (blank(row)) continue
    const id = parseId(row)
    if (!id || ids.has(id)) {
      error.value = id ? '这个组合已在列表中。'
        : `请检查${leadSourceNames[row.source]}的 ID、地址或链接。`
      selectRow(row.key, true)
      return
    }
    ids.add(id)
    entries.push({ id, name: row.name.trim(), mailMode: selectedMode(row) })
  }
  error.value = ''
  saving.value = true
  try {
    resetDraft(await props.persist(entries))
    saved.value = true
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存监控组合失败。'
  } finally {
    saving.value = false
  }
}

const mailRequest = new AbortController()
const binanceIds = computed(() => props.portfolios.filter(row => row.source === 'binance').map(row => row.id).join(','))
let closedStatsRequest: AbortController | undefined
let closedStatsTimer: number | undefined
async function refreshClosedStats() {
  closedStatsRequest?.abort()
  window.clearTimeout(closedStatsTimer)
  if (!binanceIds.value) {
    closedPositionStats.value = []
    closedStatsUnavailable.value = false
    return
  }
  const request = new AbortController()
  closedStatsRequest = request
  try {
    const summary = await fetchPositionPnl(binanceIds.value.split(','), request.signal)
    if (request.signal.aborted) return
    closedPositionStats.value = summary.closedPositions
    closedStatsUnavailable.value = false
  } catch {
    if (!request.signal.aborted) closedStatsUnavailable.value = true
  } finally {
    if (!request.signal.aborted) closedStatsTimer = window.setTimeout(refreshClosedStats, 8_000)
  }
}
watch(binanceIds, () => { void refreshClosedStats() })

const mail = shallowRef<CloseMailStatus>()
const mailUnavailable = ref(false)
let mailRefreshTimer: number | undefined
const mailLabels = { enabled: '已配置', disabled: '未启用', invalid: '配置不全' }
const sendingTest = ref(false)
const mailResult = ref<{ message: string; error?: boolean }>()
async function refreshMail() {
  try {
    mail.value = await fetchCloseMailStatus(mailRequest.signal)
    mailUnavailable.value = false
  } catch {
    if (!mailRequest.signal.aborted) mailUnavailable.value = true
  } finally {
    if (!mailRequest.signal.aborted) mailRefreshTimer = window.setTimeout(refreshMail, 15_000)
  }
}
async function testMail() {
  if (sendingTest.value || mailUnavailable.value || mail.value?.state !== 'enabled') return
  sendingTest.value = true
  mailResult.value = undefined
  try {
    mailResult.value = { message: await sendCloseMailTest(mailRequest.signal) }
  } catch (cause) {
    if (!mailRequest.signal.aborted) mailResult.value = {
      error: true, message: cause instanceof Error && cause.name !== 'TimeoutError' ? cause.message : '未确认发送结果，请先查看收件箱。',
    }
  } finally {
    sendingTest.value = false
  }
}
onMounted(() => {
  if (props.adding) addPortfolio()
  void refreshClosedStats()
  void refreshMail()
})
onScopeDispose(() => {
  cancelRowDrag()
  closedStatsRequest?.abort()
  window.clearTimeout(closedStatsTimer)
  mailRequest.abort()
  window.clearTimeout(mailRefreshTimer)
})
</script>

<template>
  <WorkspaceDialog class="monitor-manager" title="监控组合" drawer @close="!saving && emit('close')">
    <div class="manager-toolbar">
      <div class="ledger-tabs" role="group" aria-label="监控组合视图">
        <button type="button" :aria-pressed="view !== 'discover'" :disabled="saving" @click="switchView('list')">
          <List aria-hidden="true" />组合列表 <span class="portfolio-count">{{ draftCount }}</span>
        </button>
        <button type="button" :aria-pressed="view === 'discover'" :disabled="saving" @click="switchView('discover')">
          <Compass aria-hidden="true" />发现钱包
        </button>
      </div>
      <button class="btn primary small" type="button" :disabled="saving" @click="addPortfolio">
        <Plus aria-hidden="true" />添加组合
      </button>
    </div>

    <div ref="scroller" class="manager-body" :aria-busy="saving">
      <div v-if="view === 'list'" class="manager-split" :class="{ 'mobile-detail': mobileDetail }">
        <section class="manager-list" aria-label="监控组合列表">
          <div class="manager-filters">
            <label v-if="!sorting" class="field">
              <span>名称或 ID</span>
              <input v-model="query" type="search" placeholder="搜索组合" autocomplete="off" />
            </label>
            <div class="manager-filter-actions">
              <label v-if="!sorting" class="field">
                <span>监控来源</span>
                <select v-model="sourceFilter">
                  <option value="">全部来源</option>
                  <option v-for="(label, source) in leadSourceNames" :key="source" :value="source">{{ label }}</option>
                </select>
              </label>
              <p v-else>拖动手柄，或用方向键调整。</p>
              <button type="button" class="btn small" :aria-pressed="sorting" :disabled="saving || (!sorting && rows.length < 2)"
                @click="sorting = !sorting">
                <Sort aria-hidden="true" />{{ sorting ? '完成排序' : '排序' }}
              </button>
            </div>
          </div>
          <ul v-if="filteredRows.length" ref="rowList" class="manager-rows">
            <li v-for="(row, i) in filteredRows" :key="row.key"
              :class="{ selected: row.key === activeKey, 'dragged-row': placement?.key === row.key,
                'drop-before': placement?.before === i, 'drop-after': i === rows.length - 1 && placement?.before === rows.length }">
              <button v-if="sorting" type="button" class="icon-button row-grip" :aria-label="`调整${rowName(row)}的顺序`"
                title="拖动排序，或使用方向键" aria-keyshortcuts="ArrowUp ArrowDown Home End" :disabled="saving || rows.length < 2"
                @keydown="moveWithKey($event, i)" @pointerdown="startRowDrag($event, row.key)" @pointermove="moveRowDrag"
                @pointerup="finishRowDrag($event, true)" @pointercancel="finishRowDrag($event)" @lostpointercapture="finishRowDrag($event)">
                <Sort aria-hidden="true" />
              </button>
              <button type="button" class="portfolio-choice" :aria-current="row.key === activeKey ? 'true' : undefined"
                :disabled="saving" @click="selectRow(row.key)">
                <span>
                  <strong>{{ rowName(row) }}</strong>
                  <small>{{ leadSourceNames[row.source] }} · {{ mailModeLabel(row.source, selectedMode(row)) }}</small>
                </span>
                <ArrowRight aria-hidden="true" />
              </button>
            </li>
          </ul>
          <p v-else class="blank-row" role="status">{{ rows.length ? '没有符合筛选条件的组合。' : '尚未添加监控组合。' }}</p>
          <p class="sort-announcement" role="status">{{ sortAnnouncement }}</p>
        </section>

        <div class="manager-detail">
          <button type="button" class="text-button mobile-back" @click="returnToList">
            <ArrowLeft aria-hidden="true" />返回组合列表
          </button>
          <template v-if="activeRow">
            <div class="detail-heading">
              <h3 ref="detailHeading" tabindex="-1">{{ original ? rowName(activeRow) : '添加组合' }}</h3>
              <div v-if="originalId" class="detail-links">
                <button type="button" class="btn small" :disabled="dirty || saving"
                  :title="dirty ? '保存或撤销修改后查看仓位' : undefined" @click="emit('positions', originalId)">
                  看仓位
                </button>
                <button v-if="original?.source === 'hyperliquid'" type="button" class="btn small" :disabled="saving"
                  @click="switchView('fills')">看成交</button>
                <a v-else class="btn small" :href="monitorDetailUrl(originalId)" target="_blank" rel="noopener noreferrer">查看平台</a>
              </div>
            </div>
            <p v-if="original?.source === 'binance'" class="local-win-rate"
              title="按盈亏完整的本地已平仓位计算，含零盈亏仓位。">
              本地平仓胜率 {{ closed ? formatReturnRate(winRate) : closedStatsUnavailable ? '暂时无法读取' : '读取中…' }}
              <template v-if="closed?.withPnl"> · {{ closed.wins }}/{{ closed.withPnl }} 仓盈利</template>
              <template v-if="closed && closed.withPnl < closed.total"> · {{ closed.total - closed.withPnl }} 仓盈亏缺失</template>
            </p>
            <form :key="activeRow.key" class="detail-form" @submit.prevent="save" @input="error = ''">
              <fieldset :disabled="saving">
                <label class="field">
                  <span>监控来源</span>
                  <select v-model="activeRow.source" @change="activeRow.mailMode = undefined">
                    <option v-for="(label, source) in leadSourceNames" :key="source" :value="source">{{ label }}</option>
                  </select>
                </label>
                <label class="field">
                  <span>{{ activeRow.source === 'hyperliquid' ? '钱包地址或链接' : '组合 ID 或带单链接' }}</span>
                  <input ref="idInput" v-model="activeRow.id" :placeholder="placeholders[activeRow.source]"
                    maxlength="2048" autocomplete="off" spellcheck="false" @paste="pasteIds($event, activeRow)" />
                </label>
                <label class="field">
                  <span>备注名称</span>
                  <input v-model="activeRow.name" maxlength="80" placeholder="选填" />
                </label>
                <label class="field">
                  <span>邮件推送</span>
                  <select :value="selectedMode(activeRow)" @change="changeMode(activeRow, $event)">
                    <option v-for="(_, mode) in mailModes" :key="mode" :value="mode">{{ mailModeLabel(activeRow.source, mode) }}</option>
                  </select>
                </label>
              </fieldset>
              <button type="submit" hidden></button>
              <button type="button" class="text-button remove-portfolio" :disabled="saving" @click="removeRow(activeRow)">
                {{ original ? '移除组合' : '取消添加' }}
              </button>
            </form>
          </template>
          <p v-else class="blank-row">选择或添加组合后可编辑设置。</p>
        </div>
      </div>
      <HyperliquidDiscovery v-if="discoveryOpened" v-show="view === 'discover'" :selected="listedWallets" :saved="savedWallets"
        :disabled="saving" @add="addCandidate" />
      <div v-if="view === 'fills' && originalId && activeRow" class="manager-fills">
        <button type="button" class="text-button" @click="selectRow(activeRow.key)">
          <ArrowLeft aria-hidden="true" />返回组合设置
        </button>
        <HyperliquidFills :key="originalId" :portfolio-id="originalId" :name="rowName(original ?? activeRow)" embedded />
      </div>
    </div>

    <footer class="manager-footer">
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
      <p v-if="mailResult" class="notice" :class="{ error: mailResult.error }" role="status">{{ mailResult.message }}</p>
      <div class="manager-footer-row">
        <div class="mail-status">
          <div>
            成交邮件
            <span class="status" :class="{ active: !mailUnavailable && mail?.state === 'enabled' }">
              {{ mailUnavailable ? '状态不可用' : mail ? mailLabels[mail.state] : '检查中' }}
            </span>
            <button v-if="!mailUnavailable && mail?.state === 'enabled'" type="button" class="text-button"
              :disabled="sendingTest" @click="testMail">{{ sendingTest ? '正在发送…' : '发送测试邮件' }}</button>
          </div>
          <small v-if="!mailUnavailable && (mail?.state === 'disabled' || mail?.state === 'invalid')">在 .env.local 中配置 SMTP 后重启服务。</small>
          <small v-if="!mailUnavailable && mail?.hyperliquid">
            <template v-if="mail.hyperliquid.pending">
              Hyperliquid 待发 {{ mail.hyperliquid.pending }} 条<template v-if="mail.hyperliquid.authFailed">，SMTP 认证失败</template><template v-else-if="mail.hyperliquid.retrying">，失败批次待重试</template>
            </template>
            <template v-else-if="mail.hyperliquid.lastAcceptedAt">Hyperliquid 上次投递 {{ formatTradeTime(mail.hyperliquid.lastAcceptedAt) }}</template>
          </small>
        </div>
        <div class="save-actions">
          <span class="save-status" role="status">{{ dirty ? '有未保存的修改' : saved ? '已保存' : '' }}</span>
          <button v-if="dirty" type="button" class="btn small" :disabled="saving" @click="discard">撤销修改</button>
          <button class="btn small primary" type="button" :disabled="!canSave" @click="save">
            {{ saving ? '正在保存…' : '保存组合' }}
          </button>
        </div>
      </div>
    </footer>
  </WorkspaceDialog>
</template>

<style scoped>
.monitor-manager {
  --workspace-drawer-width: 920px;
  overflow: hidden;
}
.monitor-manager[open] { display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto; }
:global(html:has(.monitor-manager[open])) { overflow: hidden; scrollbar-gutter: stable; }
.manager-toolbar, .manager-footer-row, .manager-filter-actions, .detail-heading, .detail-links, .save-actions {
  display: flex;
  align-items: center;
  gap: 8px 12px;
}
.manager-toolbar { justify-content: space-between; padding: 0 16px; border-bottom: 1px solid var(--line); }
.manager-toolbar .ledger-tabs { gap: 16px; }
.ledger-tabs button[aria-pressed='true'] { color: var(--green); border-color: var(--green); }
.portfolio-count { color: var(--muted); font-weight: 500; font-variant-numeric: tabular-nums; }
.manager-body { overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
.manager-split { min-height: 100%; display: grid; grid-template-columns: minmax(260px, .8fr) minmax(0, 1.2fr); }
.manager-list { min-width: 0; background: #f8faf7; border-inline-end: 1px solid var(--line); }
.manager-filters { padding: 15px 16px 12px; display: grid; gap: 10px; border-bottom: 1px solid var(--line); }
.manager-filter-actions { align-items: end; }
.manager-filter-actions .field { flex: 1; }
.manager-filter-actions p { flex: 1; align-self: center; color: var(--muted); font-size: 12px; }
.manager-filter-actions .btn { min-height: 36px; }
.manager-rows { list-style: none; margin: 0; padding: 0; }
.manager-rows li { position: relative; display: flex; align-items: center; min-width: 0; border-bottom: 1px solid var(--line); }
.manager-rows .selected { background: #e9f2e9; box-shadow: inset 3px 0 var(--green); }
.portfolio-choice {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  text-align: left;
  color: inherit;
  background: transparent;
  border: 0;
}
.portfolio-choice:hover:not(:disabled) { background: #155e4810; }
.portfolio-choice:focus-visible { outline-offset: -3px; }
.portfolio-choice span { min-width: 0; }
.portfolio-choice strong, .portfolio-choice small { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.portfolio-choice small { margin-top: 3px; color: var(--muted); font-size: 12px; }
.portfolio-choice svg { flex: 0 0 14px; color: var(--muted); }
.row-grip { margin-inline-start: 9px; cursor: grab; touch-action: none; }
.dragged-row .row-grip { cursor: grabbing; }
.dragged-row { opacity: .55; }
.drop-before::before, .drop-after::after {
  position: absolute;
  inset-inline: 0;
  height: 2px;
  background: var(--green);
  content: '';
  pointer-events: none;
}
.drop-before::before { top: 0; }
.drop-after::after { bottom: 0; }
.sort-announcement { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.manager-detail { align-self: start; min-width: 0; padding: 21px 24px; background: white; }
.detail-heading { justify-content: space-between; align-items: start; flex-wrap: wrap; }
.detail-heading h3 { margin: 3px 0; font-size: 18px; overflow-wrap: anywhere; }
.detail-links { flex-wrap: wrap; gap: 6px; }
.detail-links a, .detail-links a:hover { text-decoration: none; }
.local-win-rate { color: var(--muted); font-size: 12px; margin-top: 6px; }
.detail-form { margin-top: 18px; }
.detail-form fieldset { display: grid; gap: 14px; border: 0; padding: 0; margin: 0; min-width: 0; }
.remove-portfolio { color: var(--loss, #a5352c); margin-top: 24px; }
.mobile-back { display: none; }
.manager-fills { padding: 16px; }
.manager-footer { min-width: 0; padding: 12px 16px; border-top: 1px solid var(--line); background: white; }
.manager-footer-row { justify-content: space-between; flex-wrap: wrap; }
.manager-footer .notice { margin: 0 0 8px; }
.mail-status, .save-status { color: var(--muted); font-size: 12px; }
.mail-status > div { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.mail-status small { display: block; margin-top: 3px; }
.mail-status .text-button { font-size: inherit; }
.save-actions { margin-inline-start: auto; gap: 7px 9px; flex-wrap: wrap; justify-content: flex-end; }
.save-status:empty, .mail-status small:empty { display: none; }
@media (min-width: 671px) and (min-height: 700px) {
  .manager-detail { position: sticky; top: 0; }
}
@media (max-width: 670px) {
  .manager-toolbar { gap: 6px; padding-inline: 12px; }
  .manager-toolbar .ledger-tabs { gap: 9px; }
  .manager-split { display: block; }
  .manager-list { border: 0; }
  .manager-split:not(.mobile-detail) .manager-detail, .mobile-detail .manager-list { display: none; }
  .manager-detail { padding: 14px 16px 20px; }
  .mobile-back { display: inline-flex; margin-bottom: 15px; }
  .manager-footer { padding-inline: 12px; }
  .manager-footer-row { gap: 7px; }
}
@media (max-width: 380px) {
  .manager-toolbar svg { display: none; }
}
</style>
