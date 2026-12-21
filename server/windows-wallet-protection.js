import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { ApiError } from '../worker/trading.js'

export const windowsWalletsAvailable = process.platform === 'win32'
const prefix = 'dpapi:v1:'
export const isWindowsSecret = secret => secret.startsWith(prefix)

// Only static scripts and a public identity go to the process. Transfer key bytes
// over private pipes, keeping them out of command lines, environment and files.
const crypt = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$stream = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($stream)
$data = $stream.ToArray()
$entropy = [Text.Encoding]::UTF8.GetBytes($env:BN_WALLET_ID)
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if ($env:BN_WALLET_MODE -eq 'protect') {
  $result = [Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope)
} else {
  $result = [Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope)
}
[Console]::OpenStandardOutput().Write($result, 0, $result.Length)
`

// A loopback request alone must never be enough to export a passwordless key.
const confirmDialog = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$answer = [Windows.Forms.MessageBox]::Show($env:BN_WALLET_ID, 'Hyperliquid', 'YesNo', 'Warning', 'Button2', 'DefaultDesktopOnly')
if ($answer -eq 'Yes') { [Console]::Write('yes') }
`

function run(mode, identity, bytes) {
  return new Promise((resolve, reject) => {
    if (!windowsWalletsAvailable) return reject(new Error('Windows required'))
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const script = mode === 'confirm' ? confirmDialog : crypt
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { SystemRoot: process.env.SystemRoot, BN_WALLET_ID: identity, BN_WALLET_MODE: mode },
      timeout: mode === 'confirm' ? 60_000 : 10_000, maxBuffer: 16_384, windowsHide: true, encoding: 'buffer',
    }, (error, result) => error ? reject(error) : resolve(result))
    child.stdin.on('error', reject)
    child.stdin.end(bytes)
  })
}

export async function protectWindowsKey(key, identity) {
  const bytes = Buffer.from(key.slice(2), 'hex')
  try {
    const encrypted = await run('protect', identity, bytes)
    if (encrypted.length <= bytes.length) throw new Error('Invalid ciphertext')
    return prefix + encrypted.toString('base64')
  } catch {
    throw new ApiError(503, 'HL_WINDOWS_PROTECTION_FAILED', 'Windows 用户加密不可用，未保存新的私钥。')
  } finally { bytes.fill(0) }
}

export async function unprotectWindowsKey(secret, identity) {
  let bytes
  try {
    bytes = await run('unprotect', identity, Buffer.from(secret.slice(prefix.length), 'base64'))
    if (bytes.length !== 32) throw new Error('Invalid key')
    return '0x' + bytes.toString('hex')
  } catch {
    throw new ApiError(403, 'HL_WINDOWS_KEY_LOCKED', '无法读取私钥，请用生成钱包时的 Windows 用户在原电脑上打开工作台。')
  } finally { bytes?.fill(0) }
}

export async function confirmWindowsWalletExport(address) {
  const result = await run('confirm', '允许工作台在浏览器中显示此钱包的私钥吗？\n' + address +
    '\n仅在你刚刚点击导出私钥时选择“是”。').catch(() => null)
  return result?.toString() === 'yes'
}

export async function confirmWindowsDeposit(address, { amount, fee, maxGas }) {
  const result = await run('confirm', [
    '确认从 Arbitrum One 向同地址的 Hyperliquid 主网永续账户充值？', address,
    '充值 ' + amount + ' USDC，内含 Circle 转发费 ' + fee + ' USDC。',
    '另付网络费，最多 ' + maxGas + ' ETH。', '确认后将签名并广播真实交易，无法撤销。',
  ].join('\n')).catch(() => null)
  return result?.toString() === 'yes'
}
