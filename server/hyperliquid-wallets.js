import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { ApiError } from '../worker/trading.js'
import { defaultHyperliquidAgent, unknownHyperliquidAction, validHyperliquidAddress, validHyperliquidNetwork } from './hyperliquid-exchange.js'
import { invalidTradeData } from './hyperliquid-trade-data.js'
import {
  confirmWindowsDeposit, confirmWindowsWalletExport, isWindowsSecret, protectWindowsKey, unprotectWindowsKey, windowsWalletsAvailable,
} from './windows-wallet-protection.js'

const derive = promisify(scrypt)
const scryptOptions = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const privateKeyPattern = /^(?:0x)?[0-9a-f]{64}$/i
const referralCode = /^[a-z0-9_-]{1,20}$/i
const readOnly = message => new ApiError(403, 'HL_READ_ONLY', message ?? '请先授权或解锁这个钱包在所选网络的交易签名。')
const unknownWallet = () => new ApiError(404, 'HL_WALLET_NOT_FOUND', '请选择一个已添加的 Hyperliquid 主钱包。')
const agentScope = (network, owner) => network + ':' + owner
const normalizeAddress = value => validHyperliquidAddress(value) ? value.toLowerCase() : null

function password(value) {
  if (typeof value !== 'string' || value.length < 12 || Buffer.byteLength(value) > 256) {
    throw new ApiError(400, 'HL_WALLET_PASSWORD', '钱包密码至少 12 个字符，且不超过 256 字节。')
  }
  return value
}

async function seal(key, passphrase, identity) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const derived = await derive(password(passphrase), salt, 32, scryptOptions)
  try {
    const cipher = createCipheriv('aes-256-gcm', derived, iv)
    cipher.setAAD(Buffer.from(identity))
    const bytes = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()])
    return JSON.stringify([salt, iv, cipher.getAuthTag(), bytes].map(value => value.toString('base64')))
  } finally { derived.fill(0) }
}

async function unseal(secret, passphrase, identity) {
  if (isWindowsSecret(secret)) return unprotectWindowsKey(secret, identity)
  password(passphrase)
  try {
    const [salt, iv, tag, data] = JSON.parse(secret).map(value => Buffer.from(value, 'base64'))
    const derived = await derive(passphrase, salt, 32, scryptOptions)
    try {
      const cipher = createDecipheriv('aes-256-gcm', derived, iv)
      cipher.setAAD(Buffer.from(identity))
      cipher.setAuthTag(tag)
      const bytes = Buffer.concat([cipher.update(data), cipher.final()])
      try { return bytes.toString('utf8') } finally { bytes.fill(0) }
    } finally { derived.fill(0) }
  } catch {
    throw new ApiError(403, 'HL_WALLET_LOCKED', '钱包密码不正确，或加密记录无法读取。')
  }
}

function accountFromKey(value) {
  if (typeof value === 'string' && privateKeyPattern.test(value)) {
    try { return privateKeyToAccount('0x' + value.replace(/^0x/i, '')) } catch { /* invalid curve scalar */ }
  }
  throw new ApiError(400, 'HL_INVALID_PRIVATE_KEY', '钱包私钥格式无效。')
}

function configuredWallet(env) {
  const network = env.HYPERLIQUID_NETWORK?.trim().toLowerCase()
  const address = normalizeAddress(env.HYPERLIQUID_ACCOUNT_ADDRESS?.trim())
  const raw = env.HYPERLIQUID_API_WALLET_PRIVATE_KEY?.trim()
  let wallet
  let message = null
  if (network && !validHyperliquidNetwork(network)) message = 'HYPERLIQUID_NETWORK 须为 mainnet 或 testnet。'
  else if (env.HYPERLIQUID_ACCOUNT_ADDRESS?.trim() && !address) message = 'HYPERLIQUID_ACCOUNT_ADDRESS 须为主钱包地址。'
  else if (raw) {
    if (!network || !address) message = '启用环境变量钱包须同时选择网络并填写主钱包地址。'
    else {
      try {
        wallet = accountFromKey(raw)
        if (wallet.address.toLowerCase() === address) {
          wallet = undefined
          message = '环境变量交易签名须使用 Hyperliquid API 钱包。'
        }
      } catch { message = '环境变量中的 Hyperliquid API 钱包私钥无效。' }
    }
  }
  return { network: validHyperliquidNetwork(network) ? network : 'mainnet', address, wallet, message }
}

export function extractHyperliquidReferral(value, network) {
  let code = typeof value === 'string' ? value.trim() : ''
  if (referralCode.test(code)) return code
  const host = network === 'testnet' ? 'app.hyperliquid-testnet.xyz' : 'app.hyperliquid.xyz'
  try {
    const url = new URL(code.includes('://') ? code : 'https://' + code)
    const path = /^\/join\/([a-z0-9_-]{1,20})\/?$/i.exec(url.pathname)
    if (path && url.origin === 'https://' + host && !url.username && !url.password) return path[1]
  } catch { /* invalid link */ }
  throw new ApiError(400, 'HL_INVALID_REFERRAL', '请输入邀请码或所选网络的 Hyperliquid /join/ 邀请链接。')
}

export function createHyperliquidWallets({ env, getStore, connect, now = Date.now, confirmExport = confirmWindowsWalletExport }) {
  const configured = configuredWallet(env)
  const unlocked = new Map()
  const verified = new Map()
  const accountCache = new Map()
  const store = () => getStore().hyperliquidWallets
  let exportPending = false

  async function withWalletChange(network, address, action, run) {
    const db = getStore()
    const namespace = 'hyperliquid-wallet:' + network
    const holder = randomUUID()
    const at = now()
    if (!db.claimFuturesSymbol(namespace, address, action, holder, at + 40_000, at)) {
      throw new ApiError(409, 'HL_WALLET_BUSY', '正在处理这个钱包的操作。')
    }
    try { return await run() } finally { db.releaseFuturesSymbol(namespace, address, action, holder) }
  }

  function existingWallet(network, owner) {
    connect(network)
    const local = store().wallet(owner)
    const legacy = network === configured.network && owner === configured.address
    if (!local && !legacy) throw unknownWallet()
    const saved = local ? store().agent(network, owner) : null
    const active = unlocked.get(agentScope(network, owner))
    const signer = active?.wallet.address.toLowerCase() === saved?.address ? active : undefined
    return { local, legacy, saved, signer: signer ?? (legacy && !saved && configured.wallet
      ? { wallet: configured.wallet, since: 0 } : undefined) }
  }

  async function listAccounts(network, value, fresh = false) {
    const owner = normalizeAddress(value)
    existingWallet(network, owner)
    const cacheKey = agentScope(network, owner)
    if (!fresh && accountCache.get(cacheKey)?.expiresAt > now()) return accountCache.get(cacheKey).accounts
    const raw = await connect(network).accountInfo(owner, 'subAccounts')
    if (raw !== null && !Array.isArray(raw)) throw invalidTradeData()
    const accounts = [{ address: owner, name: '主账户' }]
    for (const row of raw ?? []) {
      const address = normalizeAddress(row?.subAccountUser)
      if (normalizeAddress(row?.master) !== owner || !address || address === owner || typeof row.name !== 'string') throw invalidTradeData()
      accounts.push({ address, name: row.name })
    }
    accountCache.set(cacheKey, { accounts, expiresAt: now() + 60_000 })
    return accounts
  }

  async function resolve(input) {
    const { network } = input
    connect(network)
    const address = normalizeAddress(input.address)
    const owner = normalizeAddress(input.wallet ?? input.address)
    if (!address || !owner) throw new ApiError(409, 'HL_TARGET_CHANGED', '请选择需要操作的交易账户。')
    let record
    try { record = existingWallet(network, owner) } catch (error) {
      if (error.code !== 'HL_WALLET_NOT_FOUND') throw error
      throw new ApiError(409, 'HL_TARGET_CHANGED', '交易网络或主钱包已变化，请重新选择账户。')
    }
    const { signer, local, legacy } = record
    if (address !== owner && !(await listAccounts(network, owner)).some(account => account.address === address)) {
      throw new ApiError(403, 'HL_ACCOUNT_OWNER', '该子账户不属于所选主钱包。')
    }
    return { network, address, owner, local: Boolean(local), vaultAddress: address === owner ? undefined : address,
      wallet: signer?.wallet, unlockedAt: signer?.since, message: legacy ? configured.message : null }
  }

  async function verifyAgent(target, fresh = false) {
    const { network, wallet, owner, message } = target
    if (!wallet) throw readOnly(message)
    const signer = wallet.address.toLowerCase()
    const key = agentScope(network, owner) + ':' + signer
    const prior = verified.get(key)
    if (!fresh && prior?.expiresAt > now()) return
    if (prior?.request) return prior.request
    const request = (async () => {
      const role = await connect(network).accountInfo(signer, 'userRole')
      if (role?.role !== 'agent' || normalizeAddress(role.data?.user) !== owner) {
        throw new ApiError(403, 'HL_WALLET_UNVERIFIED', 'API 钱包尚未在当前网络为该主钱包授权，或授权已失效。')
      }
      verified.set(key, { expiresAt: now() + 30_000 })
    })()
    verified.set(key, { request })
    try { await request } finally {
      if (verified.get(key)?.request === request) verified.delete(key)
    }
  }

  function localRecord(owner) {
    const row = store().wallet(normalizeAddress(owner))
    if (!row) throw unknownWallet()
    return row
  }

  async function mainWallet(row, passphrase) {
    const key = await unseal(row.secret, passphrase, 'main:' + row.address)
    const wallet = accountFromKey(key)
    if (wallet.address.toLowerCase() !== row.address) throw invalidTradeData()
    return { wallet, key }
  }

  async function addWallet(input, importing) {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 40) throw new ApiError(400, 'HL_WALLET_NAME', '请输入 1–40 个字符的钱包名称。')
    const raw = importing && typeof input.privateKey === 'string' ? input.privateKey.trim()
      : importing ? undefined : generatePrivateKey()
    const address = accountFromKey(raw).address.toLowerCase()
    const useWindows = windowsWalletsAvailable && !importing && (input.password === undefined || input.password === '')
    const secret = useWindows ? await protectWindowsKey(raw, 'main:' + address)
      : await seal('0x' + raw.replace(/^0x/i, ''), input.password, 'main:' + address)
    if (!store().add(address, name, secret, now())) throw new ApiError(409, 'HL_WALLET_EXISTS', '这个钱包已保存。')
    return { address, name }
  }

  async function authorize(input, approve) {
    const { network } = input
    const exchange = connect(network)
    const row = localRecord(input.wallet)
    const scope = agentScope(network, row.address)
    return withWalletChange(network, row.address, 'agent', async () => {
      const saved = store().agent(network, row.address)
      if (saved) {
        if (isWindowsSecret(row.secret) !== isWindowsSecret(saved.secret)) throw invalidTradeData()
        const wallet = accountFromKey(await unseal(saved.secret, input.password, scope + ':' + saved.address))
        if (wallet.address.toLowerCase() !== saved.address) throw invalidTradeData()
        try {
          await verifyAgent({ network, wallet, owner: row.address }, true)
          unlocked.set(scope, { wallet, since: unlocked.get(scope)?.since ?? now() })
          return { address: saved.address, unlocked: true }
        } catch (error) {
          if (error.code !== 'HL_WALLET_UNVERIFIED' || !approve) throw error
        }
      }
      if (!approve) throw readOnly('这个钱包还没有可解锁的 API 钱包。')
      const { wallet: main } = await mainWallet(row, input.password)
      const raw = generatePrivateKey()
      const agent = accountFromKey(raw)
      const address = agent.address.toLowerCase()
      const secret = isWindowsSecret(row.secret) ? await protectWindowsKey(raw, scope + ':' + address)
        : await seal(raw, input.password, scope + ':' + address)
      // Keep the new private key before requesting authorization so a missing receipt is recoverable.
      store().saveAgent(network, row.address, address, secret)
      unlocked.delete(scope)
      await exchange.approveAgent(main, address, defaultHyperliquidAgent(row.address))
      await verifyAgent({ network, wallet: agent, owner: row.address }, true)
      unlocked.set(scope, { wallet: agent, since: now() })
      return { address, unlocked: true }
    })
  }

  async function referral(network, value) {
    const owner = normalizeAddress(value)
    existingWallet(network, owner)
    const data = await connect(network).accountInfo(owner, 'referral')
    if (!data || !Object.hasOwn(data, 'referredBy') ||
      (data.referredBy !== null && (typeof data.referredBy?.code !== 'string' || !referralCode.test(data.referredBy.code) ||
        !normalizeAddress(data.referredBy.referrer)))) {
      throw invalidTradeData()
    }
    return { referredBy: data.referredBy, ownCode: data.referrerState?.stage === 'ready' ? data.referrerState.data?.code ?? null : null }
  }

  async function bindReferral(input) {
    const { network } = input
    const exchange = connect(network)
    const row = localRecord(input.wallet)
    const code = extractHyperliquidReferral(input.referral, network)
    return withWalletChange(network, row.address, 'referral', async () => {
      const current = await referral(network, row.address)
      if (current.referredBy?.code.toLowerCase() === code.toLowerCase()) return current
      if (current.referredBy) throw new ApiError(409, 'HL_REFERRAL_BOUND', '该主账户已绑定邀请码。')
      const { wallet } = await mainWallet(row, input.password)
      if ((await exchange.act({ wallet }, { type: 'setReferrer', code }))?.type !== 'default') throw unknownHyperliquidAction()
      const result = await referral(network, row.address)
      if (result.referredBy?.code.toLowerCase() !== code.toLowerCase()) throw unknownHyperliquidAction()
      return result
    })
  }

  return { configured, resolve, verifyAgent, listAccounts, addWallet, authorize, referral, bindReferral,
    creationProtection: windowsWalletsAvailable ? 'windows' : 'password',
    async depositSigner(address, passphrase, quote) {
      const row = localRecord(address)
      if (isWindowsSecret(row.secret) && !await confirmWindowsDeposit(row.address, quote)) {
        throw new ApiError(403, 'HL_DEPOSIT_CANCELED', '未收到 Windows 桌面确认，已取消充值。')
      }
      return (await mainWallet(row, passphrase)).wallet
    },
    async exportKey(input) {
      const row = localRecord(input.wallet)
      if (isWindowsSecret(row.secret)) {
        if (exportPending) throw new ApiError(409, 'HL_WALLET_BUSY', '请先处理已有的私钥导出请求。')
        exportPending = true
        try {
          if (await confirmExport(row.address) !== true) {
            throw new ApiError(403, 'HL_EXPORT_CANCELED', '未收到 Windows 桌面确认，已取消导出。')
          }
        } finally { exportPending = false }
      }
      return { privateKey: (await mainWallet(row, input.password)).key }
    },
    list(network) {
      connect(network)
      const rows = store().list().map(row => {
        const { local, saved, signer } = existingWallet(network, row.address)
        return { ...row, managed: true, requiresPassword: !isWindowsSecret(local.secret),
          hasAgent: Boolean(saved || signer), unlocked: Boolean(signer) }
      })
      if (network === configured.network && configured.address && !rows.some(row => row.address === configured.address)) {
        rows.unshift({ address: configured.address, name: '环境变量钱包', managed: false, requiresPassword: false,
          hasAgent: Boolean(configured.wallet), unlocked: Boolean(configured.wallet) })
      }
      return rows
    },
  }
}
