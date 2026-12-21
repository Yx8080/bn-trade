<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { Wallet } from '@element-plus/icons-vue'
import {
  hyperliquidMessage, requestHyperliquid, useHyperliquidRead,
  type HyperliquidAccountChoice, type HyperliquidNetwork, type HyperliquidReferral, type HyperliquidWalletList,
} from '../hyperliquid-trading'
import WorkspaceDialog from './WorkspaceDialog.vue'

const HyperliquidDeposit = defineAsyncComponent(() => import('./HyperliquidDeposit.vue'))

const network = defineModel<HyperliquidNetwork | undefined>('network', { required: true })
const wallet = defineModel<string>('wallet', { required: true })
const account = defineModel<string>('account', { required: true })
const props = defineProps<{ revision: number }>()
const emit = defineEmits<{ changed: [] }>()
const revision = ref(0)
watch(() => props.revision, () => { revision.value++ })
const { value: list, error: listError, loading } = useHyperliquidRead<HyperliquidWalletList>(
  () => network.value ? 'wallets?network=' + network.value : 'wallets', revision,
)
const selected = computed(() => list.value?.wallets.find(item => item.address === wallet.value))
const { value: accounts, error: accountsError } = useHyperliquidRead<HyperliquidAccountChoice[]>(
  () => wallet.value && network.value ? 'wallet-accounts?' +
    new URLSearchParams({ wallet: wallet.value, network: network.value, refresh: '1' }) : null,
  revision,
)
watch(list, result => {
  if (!result) return
  network.value ??= result.defaultNetwork
  if (!result.wallets.some(row => row.address === wallet.value)) wallet.value = result.wallets[0]?.address ?? ''
})
watch([network, wallet], ([chain, owner], [previousChain, previous]) => {
  if (chain !== previousChain || owner !== previous || !account.value) account.value = owner
})
watch(accounts, result => {
  if (result && !result.some(row => row.address === account.value)) account.value = wallet.value
})

type WalletAction = 'create' | 'import' | 'authorize' | 'unlock' | 'export' | 'referral'
const labels: Record<WalletAction, string> = {
  create: '生成钱包', import: '导入钱包', authorize: '授权交易', unlock: '解锁交易', export: '导出私钥', referral: '邀请与返佣',
}
const action = ref<WalletAction>()
const depositing = ref(false)
const name = ref('')
const password = ref('')
const repeatPassword = ref('')
const privateKey = ref('')
const exportedKey = ref('')
const referralInput = ref('')
const referral = ref<HyperliquidReferral>()
const busy = ref(false)
const message = ref('')
const issue = ref('')
const setupWallet = computed(() => action.value === 'create' || action.value === 'import')
const needsPassword = computed(() => action.value === 'create'
  ? list.value?.creationProtection !== 'windows'
  : action.value === 'import' || selected.value?.requiresPassword !== false)
const appUrl = computed(() => network.value === 'testnet' ? 'https://app.hyperliquid-testnet.xyz' : 'https://app.hyperliquid.xyz')
const short = (address: string) => address.slice(0, 8) + '…' + address.slice(-6)

function closeDialog() {
  if (busy.value) return
  action.value = undefined
  name.value = password.value = repeatPassword.value = privateKey.value = exportedKey.value = referralInput.value = issue.value = ''
  referral.value = undefined
}

async function openDialog(next: WalletAction) {
  closeDialog()
  action.value = next
  if (next !== 'referral' || !network.value || !wallet.value) return
  const query = new URLSearchParams({ network: network.value, wallet: wallet.value })
  busy.value = true
  try { referral.value = await requestHyperliquid<HyperliquidReferral>('referral?' + query) }
  catch (error) { issue.value = hyperliquidMessage(error) }
  finally { busy.value = false }
}

async function submit() {
  const current = action.value
  if (!current || busy.value) return
  if (setupWallet.value && needsPassword.value && password.value !== repeatPassword.value) {
    issue.value = '两次输入的钱包密码不一致。'
    return
  }
  busy.value = true
  issue.value = ''
  message.value = ''
  try {
    const credentials = { network: network.value, wallet: wallet.value, ...(needsPassword.value && { password: password.value }) }
    if (current === 'create' || current === 'import') {
      const result = await requestHyperliquid<HyperliquidAccountChoice>('wallet-' + current, { data: {
        ...credentials, name: name.value.trim(), ...(current === 'import' && { privateKey: privateKey.value.trim() }),
      } })
      wallet.value = account.value = result.address
      message.value = '已保存钱包 ' + result.name + '。' + (current === 'create' ? '请在入金前导出私钥并离线备份。' : '')
    } else if (current === 'export') {
      const result = await requestHyperliquid<{ privateKey: string }>('wallet-export', { data: credentials })
      exportedKey.value = result.privateKey
      password.value = ''
      return
    } else if (current === 'referral') {
      referral.value = await requestHyperliquid<HyperliquidReferral>('referral-bind', { data: {
        ...credentials, referral: referralInput.value.trim(),
      } })
      password.value = ''
      return
    } else {
      await requestHyperliquid('wallet-' + current, { data: credentials })
      message.value = current === 'authorize' ? 'API 钱包已授权并解锁。' : '交易签名已解锁。'
    }
    busy.value = false
    closeDialog()
    revision.value++
    emit('changed')
  } catch (error) {
    issue.value = hyperliquidMessage(error)
  } finally { busy.value = false }
}

async function copyPrivateKey() {
  try {
    await navigator.clipboard.writeText(exportedKey.value)
    issue.value = '已复制到本机剪贴板。'
  } catch { issue.value = '请选中私钥并保存到你的备份。' }
}
</script>

<template>
  <section class="panel hy-wallets" aria-labelledby="hy-wallets-heading">
    <div class="hy-wallet-bar">
      <div class="section-title">
        <Wallet aria-hidden="true" /><h2 id="hy-wallets-heading">钱包与账户</h2>
        <slot name="status" />
      </div>
      <div class="hy-wallet-buttons">
        <slot name="actions" />
        <button type="button" class="btn small primary" :disabled="!network" @click="depositing = true">充值</button>
        <button type="button" class="btn small" :disabled="!list" @click="openDialog('create')">生成钱包</button>
        <button type="button" class="btn small" @click="openDialog('import')">导入钱包</button>
      </div>
    </div>
    <div class="hy-wallet-grid">
      <label class="field">网络
        <select v-model="network" @change="message = ''">
          <option value="mainnet">主网</option>
          <option value="testnet">测试网</option>
        </select>
      </label>
      <label class="field">主钱包
        <select v-model="wallet" :disabled="!list?.wallets.length" @change="message = ''">
          <option v-if="!list?.wallets.length" value="">{{ loading ? '正在读取…' : '暂无钱包' }}</option>
          <option v-for="item in list?.wallets" :key="item.address" :value="item.address">
            {{ item.name }} · {{ short(item.address) }}
          </option>
        </select>
      </label>
      <label class="field">交易账户
        <select v-model="account" :disabled="!wallet">
          <option v-if="!accounts?.length && account && account !== wallet" :value="account">子账户 · {{ short(account) }}</option>
          <option v-else-if="!accounts?.length" :value="wallet">{{ wallet ? '主账户 · ' + short(wallet) : '请选择主钱包' }}</option>
          <option v-for="item in accounts" :key="item.address" :value="item.address">{{ item.name }} · {{ short(item.address) }}</option>
        </select>
      </label>
    </div>
    <div v-if="selected" class="hy-wallet-buttons">
      <button v-if="selected.managed" type="button" class="text-button" @click="openDialog('authorize')">授权交易</button>
      <button v-if="selected.managed && selected.hasAgent && !selected.unlocked" type="button" class="text-button"
        @click="openDialog('unlock')">解锁交易</button>
      <button type="button" class="text-button" @click="openDialog('referral')">邀请与返佣</button>
      <button v-if="selected.managed" type="button" class="text-button" @click="openDialog('export')">导出私钥</button>
    </div>
    <p v-if="listError || accountsError" class="notice warning" role="status">{{ listError || accountsError }}</p>
    <p v-if="message" class="ticket-hint" role="status">{{ message }}</p>
  </section>

  <HyperliquidDeposit v-if="depositing && network" :key="network + ':' + wallet + ':' + account"
    :network="network" :wallet="selected" :account="account" @close="depositing = false" @changed="emit('changed')" />

  <WorkspaceDialog v-if="action" :title="labels[action]" @close="closeDialog">
    <p v-if="setupWallet && !needsPassword" class="dialog-description">私钥由当前 Windows 用户加密保存在本机。请在入金前导出私钥并离线备份，换电脑或重装系统后可用备份恢复。</p>
    <p v-else-if="setupWallet" class="dialog-description">主钱包私钥会加密保存在本地 SQLite。请保管钱包密码和私钥备份。</p>
    <p v-else class="dialog-description hy-wallet-address">{{ network === 'testnet' ? '测试网' : '主网' }} · 主钱包 {{ wallet }}</p>
    <p v-if="action === 'authorize'" class="dialog-description">用主钱包签名，在所选网络授权专用 API 钱包。交易由 API 钱包签名。</p>
    <p v-if="action === 'export' && !needsPassword && !exportedKey" class="dialog-description">点击导出后，请在 Windows 桌面确认。任何拿到私钥的人都能控制钱包，请勿向他人展示。</p>
    <div v-if="action === 'referral'" class="hy-wallet-form">
      <template v-if="referral">
        <p v-if="referral.referredBy">已绑定邀请码 <strong>{{ referral.referredBy.code }}</strong></p>
        <p v-else>该主账户暂无邀请绑定。</p>
        <p v-if="referral.ownCode" class="hy-wallet-address">我的邀请链接
          <a :href="appUrl + '/join/' + encodeURIComponent(referral.ownCode)" target="_blank" rel="noopener noreferrer">
            {{ appUrl }}/join/{{ referral.ownCode }}
          </a>
        </p>
      </template>
      <a v-if="!selected?.managed" :href="appUrl + '/referrals'" target="_blank" rel="noopener noreferrer">打开 Hyperliquid 官方邀请页面</a>
    </div>
    <div v-if="exportedKey" class="hy-wallet-form">
      <label class="field">主钱包私钥<input :value="exportedKey" readonly autocomplete="off" spellcheck="false" /></label>
      <button type="button" class="btn" @click="copyPrivateKey">复制私钥</button>
    </div>
    <form v-else-if="action !== 'referral' || (selected?.managed && referral && !referral.referredBy)" class="hy-wallet-form"
      @submit.prevent="submit">
      <label v-if="setupWallet" class="field">钱包名称
        <input v-model.trim="name" maxlength="40" placeholder="例如交易账户 A" required />
      </label>
      <label v-if="action === 'import'" class="field">主钱包私钥
        <input v-model.trim="privateKey" type="password" autocomplete="off" spellcheck="false" maxlength="66" required />
      </label>
      <label v-if="action === 'referral'" class="field">邀请码或 Hyperliquid 邀请链接
        <input v-model.trim="referralInput" maxlength="250" placeholder="https://app.hyperliquid.xyz/join/邀请码" required />
      </label>
      <label v-if="needsPassword" class="field">钱包密码
        <input v-model="password" type="password" :autocomplete="setupWallet ? 'new-password' : 'current-password'"
          minlength="12" maxlength="256" required />
      </label>
      <label v-if="setupWallet && needsPassword" class="field">确认钱包密码
        <input v-model="repeatPassword" type="password" autocomplete="new-password" minlength="12" maxlength="256" required />
      </label>
      <div class="dialog-actions">
        <button type="button" class="btn" :disabled="busy" @click="closeDialog">返回</button>
        <button type="submit" class="btn primary" :disabled="busy">{{ busy ? '处理中…' : action === 'referral' ? '确认绑定' : labels[action] }}</button>
      </div>
    </form>
    <p v-if="issue" class="notice warning" role="status">{{ issue }}</p>
  </WorkspaceDialog>
</template>

<style scoped>
.hy-wallets { display: grid; gap: 12px; margin-bottom: 16px; padding: 14px 20px; }
.hy-wallet-bar, .hy-wallet-buttons { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
.hy-wallet-bar { justify-content: space-between; }
.hy-wallet-grid { display: grid; grid-template-columns: minmax(94px, .45fr) repeat(2, minmax(0, 1fr)); gap: 10px; }
.hy-wallet-form { display: grid; gap: 10px; }
.hy-wallet-address { overflow-wrap: anywhere; }
@media (max-width: 580px) {
  .hy-wallets { padding-inline: 14px; }
  .hy-wallet-bar .hy-wallet-buttons { width: 100%; gap: 6px; }
  .hy-wallet-bar :deep(.btn) { flex: 1; padding-inline: 6px; }
  .hy-wallet-grid { grid-template-columns: 1fr; }
}
</style>
