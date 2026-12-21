<script setup lang="ts">
import { computed, onUnmounted, ref, useId, watch } from 'vue'
import { closePosition, createClientOrderId, FuturesError, getClosePositionRules,
  type ClosePositionRules, type FuturesSession, type Position } from '../futures'
import { closePercentQuantity, closeQuantityIssue, closeQuantityPercent } from '../position-close'
import { useFuturesOrders } from '../useOpeningOrders'
import { pendingOrderKey } from './pendingOrder'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ position: Position | null; session: FuturesSession; token: string }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const whole = ref(true)
const postOnly = ref(false)
const amount = ref('')
const percentId = useId()
const chosenPercent = ref<string | null>(null)
const retry = ref(0)
const rules = ref<ClosePositionRules>()
const quoteTime = ref(0)
const rulesError = ref('')
const failure = ref('')
const cancelError = ref('')
const changed = ref(false)
const { pending, working, receipts, submitting, canceling, verificationDelayed, submit: submitClose,
  cancel: cancelClose, clearReceipts } = useFuturesOrders(pendingOrderKey(props.session.id, props.session.environment, 'futures-close'),
  () => props.token, () => emit('refresh'))
const verificationStatus = computed(() => {
  if (!props.token) return '本地币安账户就绪后将自动继续核实。'
  return verificationDelayed.value ? '暂未核实平仓结果，系统会自动重试。' : '正在向币安核实平仓结果…'
})
let active = true
onUnmounted(() => { active = false })

const available = computed(() => props.position?.quantity.replace(/^-/, '') ?? '')
const direction = computed(() => props.position?.quantity.startsWith('-') ? 'SHORT' : 'LONG')
const sideLabel = computed(() => direction.value === 'LONG' ? '平多' : '平空')
const side = computed(() => direction.value === 'LONG' ? 'SELL' : 'BUY')
const workingClose = computed(() => working.value.find(order => order.symbol === props.position?.symbol && order.side === side.value))
const quantity = computed(() => whole.value ? available.value : amount.value)
const percentInput = computed(() => chosenPercent.value ?? closeQuantityPercent(amount.value, available.value))
const percentIssue = computed(() => !whole.value && !!chosenPercent.value && !/^(?:[1-9]\d?|100)$/.test(chosenPercent.value))
const sizeIssue = computed(() => rules.value ? closeQuantityIssue(quantity.value, available.value, rules.value) : '')
const valid = computed(() => props.position && rules.value && !sizeIssue.value && !changed.value &&
  !submitting.value && !pending.value && !workingClose.value && !!props.token &&
  (!postOnly.value || rules.value.price) &&
  (props.position.positionSide === 'BOTH' || props.position.positionSide === direction.value))

watch(() => props.position, () => {
  whole.value = true
  postOnly.value = false
  amount.value = ''
  chosenPercent.value = null
  changed.value = false
  if (!pending.value) failure.value = ''
}, { flush: 'sync' })

watch([() => props.position, () => props.token, postOnly, retry, () => !!pending.value], async ([position, token, maker], _, cleanup) => {
  rules.value = undefined
  quoteTime.value = 0
  rulesError.value = ''
  if (!position || !token || pending.value) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const data = await getClosePositionRules(token, position.symbol, props.session.environment, controller.signal,
      maker ? side.value : undefined)
    if (controller.signal.aborted) return
    rules.value = data
    quoteTime.value = Date.now()
    if (chosenPercent.value !== null) setPercent(chosenPercent.value)
  } catch (e) {
    if (!controller.signal.aborted) rulesError.value = e instanceof Error ? e.message : '暂时无法读取数量规则。'
  }
}, { immediate: true })

function setPercent(text: string) {
  chosenPercent.value = text.trim()
  amount.value = rules.value && !percentIssue.value
    ? closePercentQuantity(available.value, Number(chosenPercent.value), rules.value.stepSize) : ''
}
function editQuantity(event: Event) {
  chosenPercent.value = null
  amount.value = (event.target as HTMLInputElement).value.trim()
}
function close() {
  if (!submitting.value) emit('close')
}
async function cancelWorkingClose(clientOrderId: string) {
  cancelError.value = ''
  try {
    await cancelClose(clientOrderId, props.session.environment)
  } catch (error) {
    if (active) cancelError.value = error instanceof Error ? error.message : '撤单状态待核实。'
  }
}

async function submit() {
  const row = props.position
  if (!valid.value || !row) return
  if (postOnly.value && Date.now() - quoteTime.value > 60_000) {
    failure.value = '挂单价格已过期，请核对更新后的价格。'
    retry.value++
    return
  }
  const clientOrderId = createClientOrderId()
  const input = { symbol: row.symbol, environment: props.session.environment, clientOrderId,
    positionSide: row.positionSide, direction: direction.value, quantity: quantity.value,
    expectedQuantity: available.value, expectedUpdateTime: row.updateTime,
    ...(postOnly.value && { postOnly: true as const, price: rules.value?.price }) } as const
  failure.value = ''
  cancelError.value = ''
  clearReceipts()
  try {
    await submitClose({ symbol: row.symbol, clientOrderId, side: side.value, type: input.postOnly ? 'LIMIT' : 'MARKET',
      postOnly: input.postOnly, price: input.price }, auth => closePosition(auth, input))
    if (active) emit('close')
  } catch (error) {
    if (!active) return
    failure.value = error instanceof Error ? error.message : '平仓订单提交失败。'
    if (error instanceof FuturesError && error.code === 'POSITION_CHANGED') {
      changed.value = true
      emit('refresh')
    }
    if (error instanceof FuturesError && error.code === '-5022') retry.value++
  }
}
</script>

<template>
  <div v-if="pending && !submitting" class="receipt warning close-receipt" role="status">
    <strong>{{ pending.symbol }} · 平仓订单待核实</strong>
    <div>客户订单号 {{ pending.clientOrderId }}</div>
    <div>{{ verificationStatus }}</div>
  </div>
  <div v-for="receipt in receipts" :key="receipt.clientOrderId" class="receipt close-receipt" role="status">
    <strong>{{ receipt.symbol }} · {{ receipt.postOnly ? 'Maker 平仓' : '平仓回执' }}</strong>
    <div>
      {{ receipt.status === 'NEW' && receipt.postOnly ? '已挂出，等待成交' : receipt.status }}
      · 已成交 {{ receipt.executedQty }} · 订单号 {{ receipt.orderId }}
    </div>
    <div v-if="receipt.price">挂单价 {{ receipt.price }}</div>
    <button v-if="working.some(order => order.clientOrderId === receipt.clientOrderId)" type="button" class="text-button"
      :disabled="!!canceling || submitting" @click="cancelWorkingClose(receipt.clientOrderId)">
      {{ canceling === receipt.clientOrderId ? '正在撤单…' : '撤单' }}
    </button>
    <button v-else type="button" class="text-button" @click="receipts = receipts.filter(row => row !== receipt)">收起</button>
  </div>
  <p v-if="cancelError && !position" class="notice error close-receipt" role="alert">{{ cancelError }}</p>
  <WorkspaceDialog v-if="position && pending && !submitting" title="上一笔平仓订单待核实" @close="close">
    <p class="dialog-description">{{ pending.symbol }} · 客户订单号 {{ pending.clientOrderId }}。</p>
    <p class="ticket-hint" role="status">{{ verificationStatus }}</p>
    <div class="dialog-actions">
      <button type="button" class="btn" @click="close">返回</button>
    </div>
  </WorkspaceDialog>
  <WorkspaceDialog v-if="position && (!pending || submitting)" title="平仓" @close="close">
    <div class="close-summary">
      <strong>{{ position.symbol }} · {{ sideLabel }}</strong>
      <span>{{ session.name }} · 实盘</span>
    </div>
    <div class="available-row"><span>可平仓位</span><strong>{{ available }} {{ rules?.baseAsset }}</strong></div>
    <div class="close-options" role="group" aria-label="平仓订单类型">
      <button type="button" :aria-pressed="!postOnly" :disabled="submitting" @click="postOnly = false">市价平仓</button>
      <button type="button" :aria-pressed="postOnly" :disabled="submitting" @click="postOnly = true">低手续费挂单</button>
    </div>
    <div v-if="postOnly && rules?.price" class="available-row">
      <span>Maker 挂单价</span><strong>{{ rules.price }}</strong>
      <button type="button" class="text-button" :disabled="submitting" @click="retry++">刷新价格</button>
    </div>
    <div class="close-options" role="group" aria-label="平仓数量方式">
      <button type="button" :aria-pressed="whole" :disabled="submitting" @click="whole = true">全部平仓</button>
      <button type="button" :aria-pressed="!whole" :disabled="submitting" @click="whole = false">部分平仓</button>
    </div>
    <div v-if="!whole" class="partial-quantity">
      <label class="field"><span>平仓数量</span>
        <span class="input-unit"><input :value="amount" :disabled="submitting" inputmode="decimal" placeholder="输入数量" @input="editQuantity" /><b>{{ rules?.baseAsset }}</b></span>
      </label>
      <div class="field percent-field">
        <label :for="percentId">{{ chosenPercent === null && percentInput ? '仓位比例（约）' : '仓位比例' }}</label>
        <div class="close-presets">
          <span class="input-unit">
            <input :id="percentId" aria-label="仓位比例" :value="percentInput" :disabled="!rules || submitting" inputmode="numeric"
              placeholder="1–100" @input="setPercent(($event.target as HTMLInputElement).value)" /><b>%</b>
          </span>
          <button v-for="percent in [25, 50, 75]" :key="percent" type="button" class="btn"
            :aria-pressed="chosenPercent === String(percent)" :disabled="!rules || submitting" @click="setPercent(String(percent))">{{ percent }}%</button>
        </div>
      </div>
    </div>
    <p v-if="rulesError" class="notice warning" role="alert">{{ rulesError }}
      <button type="button" class="text-button" @click="retry++">重试</button>
    </p>
    <p v-else-if="!rules" class="ticket-hint" role="status">正在读取平仓数量规则…</p>
    <p v-else-if="percentIssue" class="notice warning" role="alert">请输入 1 至 100 的整数比例。</p>
    <p v-else-if="sizeIssue && quantity" class="notice warning" role="alert">{{ sizeIssue }}</p>
    <div v-else-if="whole" class="available-row"><span>本次平仓数量</span><strong>{{ quantity }} {{ rules.baseAsset }}</strong></div>
    <p v-if="postOnly" class="ticket-hint">只做 Maker，挂单需等待成交。</p>
    <p v-if="workingClose" class="notice warning" role="status">
      当前仓位有未完成的平仓挂单。
      <button type="button" class="text-button" :disabled="!!canceling"
        @click="cancelWorkingClose(workingClose.clientOrderId)">撤单</button>
    </p>
    <p v-if="cancelError" class="notice error" role="alert">{{ cancelError }}</p>
    <p v-if="failure" class="notice error" role="alert">{{ failure }}</p>
    <div class="dialog-actions">
      <button type="button" class="btn" :disabled="submitting" @click="close">{{ changed ? '返回持仓' : '取消' }}</button>
      <button type="button" class="btn primary" :disabled="!valid" @click="submit">
        {{ submitting ? '正在提交…' : postOnly ? '确认挂单平仓' : '确认市价平仓' }}
      </button>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.close-summary, .available-row { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 6px 12px; }
.close-summary span, .available-row span { color: var(--muted); font-size: 13px; }
.available-row { margin: 14px 0; font-size: 14px; font-variant-numeric: tabular-nums; }
.close-options, .close-presets { display: grid; gap: 6px; }
.close-options { grid-template-columns: repeat(2, 1fr); background: #f1f4ef; border-radius: 7px; padding: 3px; }
.close-options + .close-options { margin-top: 10px; }
.close-options button { min-height: 34px; color: var(--muted); border: 0; background: transparent; border-radius: 5px; font: inherit; font-size: 13px; }
.close-options button[aria-pressed="true"] { background: white; color: var(--green); font-weight: 650; box-shadow: 0 1px 4px #172e2e16; }
.partial-quantity { margin-top: 14px; }
.percent-field { margin-top: 10px; }
.close-presets { grid-template-columns: minmax(75px, 1.3fr) repeat(3, minmax(0, 1fr)); }
.close-presets input { width: 100%; padding-right: 24px; }
.close-presets .btn { min-width: 0; padding-inline: 4px; height: auto; }
.close-presets .btn[aria-pressed="true"] { color: var(--green); border-color: var(--green); }
.close-receipt { margin: 12px 21px; }
</style>
