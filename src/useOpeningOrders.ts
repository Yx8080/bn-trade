import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { isAppLeverage } from '../shared/leverage.js'
import { cancelLimitOrder, FuturesError, lookupOrder, submitOrder, type Environment, type OrderInput, type OrderResult } from './futures'
import { readPendingOpenings, writePendingOpenings, type PendingOpeningOrder } from './components/pendingOrder'

const terminalStatuses = new Set(['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED', 'EXPIRED_IN_MATCH'])
type OrderReceipt = OrderResult & { openingMargin?: number; postOnly?: boolean; price?: string }

function matchesReceipt(order: PendingOpeningOrder, data: OrderResult) {
  const qty = Number(data?.executedQty)
  return data?.symbol === order.symbol && data.clientOrderId === order.clientOrderId
    && typeof data.orderId === 'string' && /^\d+$/.test(data.orderId)
    && typeof data.status === 'string' && !!data.status
    && (data.side === 'BUY' || data.side === 'SELL') && (!order.side || data.side === order.side)
    && (data.type === 'MARKET' || data.type === 'LIMIT') && (!order.type || data.type === order.type)
    && typeof data.executedQty === 'string' && /^\d+(?:\.\d+)?$/.test(data.executedQty) && Number.isFinite(qty)
    && (data.status !== 'FILLED' || qty > 0)
    && (!order.receipt || (order.receipt.orderId === data.orderId && qty >= Number(order.receipt.executedQty)))
}

function trackedReceipt(order: PendingOpeningOrder, data: OrderResult): OrderReceipt {
  const receipt = order.postOnly ? { ...data, postOnly: true, price: order.price } : data
  const quantity = Number(data.executedQty)
  const price = Number(data.avgPrice)
  if (!isAppLeverage(order.leverage) || !(quantity > 0) || !(price > 0)) return receipt
  const opened = Math.max(0, quantity - (order.oppositeQuantity ?? 0))
  const openingMargin = opened * price / order.leverage
  return Number.isFinite(openingMargin) ? { ...receipt, openingMargin } : receipt
}

export function useFuturesOrders(key: string, token: () => string, refreshAccount: () => void) {
  const orders = shallowRef(readPendingOpenings(key))
  const receipts = shallowRef(orders.value.flatMap(order => order.receipt ? [trackedReceipt(order, order.receipt)] : []))
  const submitting = ref(false)
  const canceling = ref<string>()
  const verificationDelayed = ref(false)
  const pending = computed(() => orders.value.find(order => order.receipt?.type !== 'LIMIT'))
  const working = computed(() => orders.value.filter(order => order.receipt?.type === 'LIMIT'))
  let mounted = true
  let rateLimitedUntil = 0
  onScopeDispose(() => { mounted = false })

  function save(next: PendingOpeningOrder[]) {
    writePendingOpenings(key, next)
    orders.value = next
  }

  function remove(order: PendingOpeningOrder) {
    save(orders.value.filter(row => row !== order))
  }

  function forgetPending() {
    if (pending.value) remove(pending.value)
    verificationDelayed.value = false
  }

  function clearReceipts() {
    receipts.value = receipts.value.filter(row => orders.value.some(order => order.clientOrderId === row.clientOrderId))
  }

  function record(clientOrderId: string, data: OrderResult) {
    const order = orders.value.find(row => row.clientOrderId === clientOrderId)
    if (!order) return
    if (!matchesReceipt(order, data)) throw Error('回执与待核实的订单不一致。')
    if (pending.value === order) verificationDelayed.value = false
    if (order.receipt?.status === data.status && Number(order.receipt.executedQty) === Number(data.executedQty)
      && Number(order.receipt.avgPrice) === Number(data.avgPrice)) return
    if (terminalStatuses.has(data.status)) remove(order)
    else save(orders.value.map(row => row === order ? { ...row, receipt: data } : row))
    receipts.value = [trackedReceipt(order, data), ...receipts.value.filter(row => row.clientOrderId !== data.clientOrderId)]
    refreshAccount()
  }

  watch([() => orders.value.length > 0, token, submitting], ([tracking, auth, sending], _, cleanup) => {
    if (!tracking || !auth || sending) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let delay = 1_000
    cleanup(() => {
      controller.abort()
      clearTimeout(timer)
    })

    async function verify() {
      let lookupFailed = false
      for (const order of orders.value) {
        try {
          const data = await lookupOrder(auth, order.symbol, order.clientOrderId, signal)
          if (signal.aborted) return
          record(order.clientOrderId, data)
        } catch (cause) {
          if (signal.aborted) return
          lookupFailed = true
          if (pending.value === order) verificationDelayed.value = true
          if (cause instanceof FuturesError && (cause.status === 418 || cause.status === 429)) {
            rateLimitedUntil = Date.now() + 60_000
            break
          }
        }
      }
      if (!orders.value.length) return
      const allLimits = orders.value.every(order => order.receipt?.type === 'LIMIT')
      const maximum = !lookupFailed && allLimits ? 15_000 : 60_000
      timer = setTimeout(verify, Math.max(Math.min(delay, maximum), rateLimitedUntil - Date.now()))
      delay = Math.min(delay * 2, maximum)
    }

    const wait = rateLimitedUntil - Date.now()
    if (wait > 0) timer = setTimeout(verify, wait)
    else void verify()
  }, { immediate: true })

  async function submit(order: PendingOpeningOrder, place: (auth: string) => Promise<OrderResult>) {
    const auth = token()
    if (!auth || submitting.value || pending.value) return
    submitting.value = true
    verificationDelayed.value = false
    save([order, ...orders.value])
    try {
      const data = await place(auth)
      if (mounted) record(order.clientOrderId, data)
    } catch (cause) {
      if (mounted && cause instanceof FuturesError && cause.code !== 'ORDER_UNKNOWN') {
        remove(order)
        throw cause
      }
      // An uncertain submission retains its original ID for the lookup watcher.
    } finally {
      submitting.value = false
    }
  }

  async function cancel(clientOrderId: string, environment: Environment) {
    const auth = token()
    const order = working.value.find(row => row.clientOrderId === clientOrderId)
    if (!auth || !order || canceling.value || submitting.value) return
    canceling.value = clientOrderId
    try {
      const data = await cancelLimitOrder(auth, { symbol: order.symbol, clientOrderId, environment })
      if (mounted) record(clientOrderId, data)
    } catch (cause) {
      if (mounted && cause instanceof FuturesError && ['ORDER_UNKNOWN', '-2011'].includes(cause.code)
        && working.value.some(row => row.clientOrderId === clientOrderId)) {
        try {
          const data = await lookupOrder(auth, order.symbol, clientOrderId)
          if (mounted) record(clientOrderId, data)
        } catch { /* The active order continues to be checked by the watcher. */ }
      }
      if (mounted && working.value.some(row => row.clientOrderId === clientOrderId)) throw cause
    } finally {
      canceling.value = undefined
    }
  }

  return { pending, working, receipts, submitting, canceling, verificationDelayed, submit, cancel, forgetPending, clearReceipts }
}

export function useOpeningOrders(key: string, token: () => string, refreshAccount: () => void) {
  const tracking = useFuturesOrders(key, token, refreshAccount)
  function submit(input: OrderInput, sizing: { accountLeverage?: number; oppositeQuantity?: number } = {}) {
    const { symbol, clientOrderId, side, type, postOnly, price } = input
    return tracking.submit({ symbol, clientOrderId, side, type, postOnly, price,
      leverage: input.leverage ?? sizing.accountLeverage, oppositeQuantity: sizing.oppositeQuantity },
    auth => submitOrder(auth, input))
  }
  return { ...tracking, submit }
}
