<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import Decimal from 'decimal.js'
import { QrcodeSvg } from 'qrcode.vue'
import {
  hyperliquidAccountPath, hyperliquidMessage, HyperliquidRequestError, requestHyperliquid, useHyperliquidRead,
  type HyperliquidAccount, type HyperliquidNetwork, type HyperliquidWallet,
} from '../hyperliquid-trading'
import { formatTradeTime } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'

interface DepositState {
  address: string
  balances: { usdc: string; eth: string; fee: string } | null
  last: { hash: string; status: 'pending' | 'confirmed' | 'failed' | 'unverified'; time: number; amount: string } | null
}
interface DepositPreview {
  id: string; address: string; amount: string; received: string; fee: string; maxGas: string; expiresAt: number
}
const props = defineProps<{ network: HyperliquidNetwork; wallet?: HyperliquidWallet; account: string }>()
const emit = defineEmits<{ close: []; changed: [] }>()
const revision = ref(0)
const target = computed(() => props.network === 'mainnet' && props.wallet?.managed && props.account === props.wallet.address
  ? { network: props.network, wallet: props.wallet.address, address: props.wallet.address } : null)
const { value: state, error, loading } = useHyperliquidRead<DepositState>(
  () => hyperliquidAccountPath('deposit', target.value), revision,
)
const { value: accountState } = useHyperliquidRead<HyperliquidAccount>(
  () => hyperliquidAccountPath('account', target.value), revision,
)
const address = computed(() => state.value?.address.toLowerCase() === target.value?.address && !error.value ? state.value?.address : '')
const balances = computed(() => address.value && state.value?.balances || null)
const last = computed(() => state.value?.last)
const status = {
  pending: '等待 Arbitrum 确认，请勿重复提交', confirmed: 'Arbitrum 已确认，请核对永续账户到账情况',
  failed: 'Arbitrum 交易失败', unverified: '未能核实结果，请先查链上记录',
}
const amount = ref('')
const password = ref('')
const quote = ref<DepositPreview>()
const busy = ref(false)
const issue = ref('')
const message = ref('')
const valid = computed(() => /^(0|[1-9]\d{0,13})(\.\d{1,6})?$/.test(amount.value))
const received = computed(() => (!amount.value || valid.value) && balances.value
  ? new Decimal(amount.value || '10').sub(balances.value.fee) : null)
const problem = computed(() => {
  if (!amount.value || !balances.value) return ''
  if (!valid.value) return '请输入有效的 USDC 金额，最多 6 位小数。'
  if (received.value?.lte(0)) return '金额需要高于转发费。'
  if (new Decimal(amount.value).gt(balances.value.usdc)) return 'Arbitrum One 上原生 USDC 余额不足。'
  if (Number(balances.value.eth) === 0) return '需要 Arbitrum One 上的 ETH 支付网络费。'
  return ''
})

function refresh() {
  revision.value++
  emit('changed')
}

let poll: number | undefined
watch(last, row => {
  window.clearInterval(poll)
  if (row?.status === 'pending') {
    poll = window.setInterval(() => { if (!document.hidden && !loading.value && !busy.value) refresh() }, 12_000)
  }
})
onUnmounted(() => window.clearInterval(poll))

async function copyAddress() {
  if (!address.value) return
  try {
    await navigator.clipboard.writeText(address.value)
    message.value = '已复制主钱包地址，请在转出端核对完整地址和网络。'
  } catch { issue.value = '复制失败，请手动复制完整地址。' }
}
function back() {
  quote.value = undefined
  password.value = issue.value = message.value = ''
}
async function preview() {
  if (!target.value || !address.value || !balances.value || !valid.value || busy.value || problem.value || last.value?.status === 'pending') return
  busy.value = true
  issue.value = message.value = ''
  try {
    const result = await requestHyperliquid<DepositPreview>('deposit-preview', { data: { ...target.value, amount: amount.value } })
    if (result.address !== target.value.address) throw new Error('Wrong wallet')
    quote.value = result
  } catch (cause) { issue.value = hyperliquidMessage(cause) }
  finally { busy.value = false }
}
async function submit() {
  if (!target.value || busy.value || !quote.value || quote.value.address !== target.value.address) return
  busy.value = true
  issue.value = message.value = ''
  try {
    const receipt = await requestHyperliquid<{ accepted: boolean; hash: string }>('deposit-submit', {
      data: { ...target.value, id: quote.value.id, ...(props.wallet?.requiresPassword && { password: password.value }) },
    })
    // Keep the hash visible if the balance refresh fails after submission.
    if (state.value) {
      state.value = { ...state.value, last: { hash: receipt.hash, status: 'pending', time: Date.now(), amount: quote.value.amount } }
    }
    if (!receipt.accepted) issue.value = '广播结果待核实，请查询原交易，勿重复提交。'
    amount.value = ''
  } catch (cause) {
    issue.value = cause instanceof HyperliquidRequestError && cause.code && cause.code !== 'INTERNAL_ERROR'
      ? cause.message : '充值响应中断，请刷新并核对最近充值的交易哈希和账户余额，勿重复提交。'
  }
  finally {
    password.value = ''
    quote.value = undefined
    busy.value = false
    refresh()
  }
}
</script>

<template>
  <WorkspaceDialog :title="quote ? '确认主网充值' : network === 'testnet' ? '领取测试币' : '充值 USDC'"
    @close="!busy && emit('close')">
    <div class="hy-deposit">
      <template v-if="network === 'testnet'">
        <p class="notice warning">当前为测试网，请勿转入真实资金。</p>
        <p>用同一地址在主网入金后，可前往官方测试水龙头查询领取资格。</p>
        <a class="btn primary" href="https://app.hyperliquid-testnet.xyz/drip" target="_blank" rel="noopener noreferrer">打开官方测试水龙头 ↗</a>
      </template>
      <template v-else-if="quote">
        <p>Arbitrum One → Hyperliquid 主网 · 永续账户</p>
        <strong>{{ wallet?.name }}</strong>
        <code>{{ address }}</code>
        <dl>
          <dt>主钱包支出</dt><dd>{{ quote.amount }} USDC</dd>
          <dt>其中 Circle 转发费</dt><dd>{{ quote.fee }} USDC</dd>
          <dt>预计到账</dt><dd>{{ quote.received }} USDC</dd>
          <dt>另付网络费上限</dt><dd>{{ quote.maxGas }} ETH</dd>
        </dl>
        <p class="notice warning">确认后将用主钱包签名，通过 Circle CCTP 充值到同一地址。交易不可撤销。预览有效至 {{ formatTradeTime(quote.expiresAt) }}。</p>
        <form @submit.prevent="submit">
          <label v-if="wallet?.requiresPassword" class="field">钱包密码
            <input v-model="password" type="password" required autocomplete="current-password" minlength="12" />
          </label>
          <p v-else>点击确认后，还需在 Windows 桌面核对地址和金额。</p>
          <div class="dialog-actions">
            <button type="button" class="btn" :disabled="busy" @click="back">返回修改</button>
            <button type="submit" class="btn primary" :disabled="busy">{{ busy ? '处理中…' : '确认充值 ' + quote.amount + ' USDC' }}</button>
          </div>
        </form>
      </template>
      <template v-else>
        <p class="hy-route">Arbitrum One → Hyperliquid 永续账户</p>
        <p v-if="!wallet" class="notice warning">请先生成或导入主钱包。选择主账户后即可查看收款码、余额和充值费用，无需授权交易。</p>
        <p v-else-if="account !== wallet.address" class="notice warning">当前选择了子账户。请切换到主账户充值，到账后可在官网划转至子账户。</p>
        <p v-else-if="!wallet.managed" class="notice warning">当前为环境变量钱包。请用主钱包连接官网并点击 Deposit，切勿向 API 钱包转账。</p>
        <h3>1　转入主钱包</h3>
        <p>在交易所提币或从其他钱包转入时，选择 <strong>Arbitrum One</strong> 网络，转入原生 <strong>USDC</strong> 和少量 <strong>ETH</strong> 作为网络费。请先备份私钥。</p>
        <div v-if="address" class="hy-receive">
          <QrcodeSvg :value="address" :size="116" :margin="4" level="M" role="img" aria-label="Arbitrum One 主钱包收款码" />
          <div>
            <strong>{{ wallet?.name }} · 主钱包</strong>
            <code>{{ address }}</code>
            <button type="button" class="text-button" @click="copyAddress">复制主钱包地址</button>
          </div>
        </div>
        <p v-else-if="loading" role="status">正在核对主钱包地址和余额…</p>
        <p v-if="target && (error || (!loading && !balances))" class="notice warning">{{ error || '链上余额或 Circle 报价暂不可用，请刷新。' }}</p>
        <p class="ticket-hint">这一步只到链上钱包。请勿转入 USDT、USDC.e 或转到 API 钱包。</p>
        <h3>2　充值到同地址的永续账户</h3>
        <p v-if="!target">主钱包收到资金后，输入 USDC 金额，预览费用和预计到账金额，再确认充值。</p>
        <template v-else>
          <dl>
            <dt>Arbitrum 主钱包</dt><dd>{{ balances?.usdc ?? '—' }} USDC</dd>
            <dt>网络费余额</dt><dd>{{ balances?.eth ?? '—' }} ETH</dd>
            <dt>{{ accountState?.usdcBalance != null ? 'Hyperliquid 统一账户余额' : 'Hyperliquid 永续账户权益' }}</dt>
            <dd>{{ accountState?.usdcBalance ?? accountState?.equity ?? '—' }} USDC</dd>
          </dl>
          <div v-if="last" class="hy-last">
            <strong>最近充值 {{ last.amount }} USDC</strong> · {{ formatTradeTime(last.time) }}
            <p>{{ status[last.status] }}。<a :href="'https://arbiscan.io/tx/' + last.hash" target="_blank" rel="noopener noreferrer">查看链上交易 ↗</a></p>
            <code>{{ last.hash }}</code>
          </div>
          <form @submit.prevent="preview">
            <label class="field">充值金额（USDC）
              <input v-model.trim="amount" inputmode="decimal" maxlength="21" placeholder="输入金额预估到账" autocomplete="off"
                required :disabled="busy || last?.status === 'pending'" @input="issue = message = ''" />
            </label>
            <p class="ticket-hint">
              <template v-if="!amount && received?.gt(0)">以充值 10 USDC 为例，</template>
              Circle 转发费 {{ balances?.fee ?? '—' }} USDC · 预计到账 {{ received?.gt(0) ? received.toFixed() : '—' }} USDC，另付 ETH 网络费。
            </p>
            <p v-if="problem" class="hy-problem" role="status">{{ problem }}</p>
            <div class="dialog-actions">
              <button type="button" class="btn" :disabled="busy || loading" @click="refresh">{{ loading ? '读取中…' : '刷新余额' }}</button>
              <button type="submit" class="btn primary" :disabled="!balances || !valid || !!problem || busy || loading || last?.status === 'pending'">
                {{ busy ? '正在核对…' : '预览充值' }}
              </button>
            </div>
          </form>
        </template>
        <p class="ticket-hint">新账户首次转出时可能收取 1 USDC 激活费。
          <a href="https://app.hyperliquid.xyz/trade" target="_blank" rel="noopener noreferrer">打开 Hyperliquid 官网 ↗</a>
        </p>
      </template>
      <p v-if="message" class="ticket-hint" role="status">{{ message }}</p>
      <p v-if="issue" class="notice warning" role="status">{{ issue }}</p>
    </div>
  </WorkspaceDialog>
</template>

<style scoped>
.hy-deposit, .hy-deposit form { display: grid; gap: 10px; min-width: 0; font-size: 13px; line-height: 1.55; }
.hy-deposit :is(p, h3, dl, dd, .dialog-actions) { margin: 0; }
.hy-deposit h3 { font-size: 14px; }
.hy-deposit code { display: block; overflow-wrap: anywhere; user-select: all; margin-block: 4px; }
.hy-route, .hy-deposit a:not(.btn) { color: var(--green); font-weight: 600; }
.hy-receive, .hy-deposit dl, .hy-last { background: #f5f8f5; border: 1px solid var(--line); padding: 11px; border-radius: 8px; }
.hy-receive { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 12px; }
.hy-deposit dl { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; }
.hy-deposit dt { color: var(--muted); }
.hy-deposit dd { text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; overflow-wrap: anywhere; }
.hy-problem { color: #9a4a19; }
@media (max-width: 430px) { .hy-receive { grid-template-columns: 1fr; justify-items: center; } }
</style>
