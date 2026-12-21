// Check the latest buy for the leading address only. The sender of a swap
// can be a relayer, and the pool's immediate recipient can be a router.
const endpoints = new Map([
  ['bsc', 'https://bsc-dataseed.bnbchain.org'],
  ['base', 'https://mainnet.base.org'],
  ['eth', 'https://ethereum-rpc.publicnode.com'],
  ['robinhood', 'https://rpc.mainnet.chain.robinhood.com'],
])
const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const word = /^0x[0-9a-f]{64}$/i

export function tokenRecipient(receipt, buyer, contract) {
  if (receipt?.status !== '0x1' || receipt.transactionHash?.toLowerCase() !== buyer.hash.toLowerCase()
    || receipt.from?.toLowerCase() !== buyer.address || !Array.isArray(receipt.logs)) return
  const changes = new Map()
  for (const log of receipt.logs) {
    if (log.address?.toLowerCase() !== contract || log.topics?.[0] !== transfer) continue
    const [, sender, receiver] = log.topics
    if (log.removed || !word.test(sender) || !word.test(receiver) || !word.test(log.data)) return
    const from = '0x' + sender.slice(-40).toLowerCase()
    const to = '0x' + receiver.slice(-40).toLowerCase()
    const amount = BigInt(log.data)
    changes.set(from, (changes.get(from) ?? 0n) - amount)
    changes.set(to, (changes.get(to) ?? 0n) + amount)
  }
  // Do not guess the beneficial owner or pick one of several recipients.
  const gains = [...changes].filter(([key, amount]) => !/^0x0+$/.test(key) && amount > 0n)
  if (gains.length === 1) return gains[0][0]
}

export async function readRecipient(fetchPublic, signal, item, buyer) {
  const endpoint = endpoints.get(item.network)
  if (!endpoint || !word.test(buyer.hash)) return
  try {
    const response = await fetchPublic(new URL(endpoint), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [buyer.hash] }),
    })
    if (!response.ok) { await response.body?.cancel(); return }
    return tokenRecipient((await response.json()).result, buyer, item.contract)
  } catch {
    // A missing receipt must never be interpreted as receipt by the sender.
  }
}
