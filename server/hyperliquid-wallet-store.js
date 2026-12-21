export function createHyperliquidWalletStore(db) {
  const wallet = db.prepare('SELECT * FROM hyperliquid_wallets WHERE address = ?')
  const list = db.prepare('SELECT address, name FROM hyperliquid_wallets ORDER BY created_at, address')
  const add = db.prepare(`INSERT INTO hyperliquid_wallets (address, name, secret, created_at)
    VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`)
  const agent = db.prepare('SELECT address, secret FROM hyperliquid_wallet_agents WHERE network = ? AND owner = ?')
  const saveAgent = db.prepare(`INSERT INTO hyperliquid_wallet_agents (network, owner, address, secret)
    VALUES (?, ?, ?, ?) ON CONFLICT (network, owner) DO UPDATE SET address = excluded.address, secret = excluded.secret`)
  const deposit = db.prepare(`SELECT tx_hash AS hash, amount, fee, created_at AS time, expires_at AS expiresAt, status
    FROM hyperliquid_deposits WHERE owner = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
  const reserve = db.prepare(`INSERT INTO hyperliquid_deposits (tx_hash, owner, amount, fee, created_at, expires_at, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT DO NOTHING`)
  const update = db.prepare("UPDATE hyperliquid_deposits SET status = ? WHERE tx_hash = ? AND status IN ('pending', 'unverified')")
  return {
    wallet: address => wallet.get(address),
    list: () => list.all(),
    add: (address, name, secret, at) => add.run(address, name, secret, at).changes === 1,
    agent: (network, owner) => agent.get(network, owner),
    saveAgent: (network, owner, address, secret) => saveAgent.run(network, owner, address, secret),
    lastDeposit: address => deposit.get(address) ?? null,
    addDeposit: (hash, address, amount, fee, time, expiresAt) => reserve.run(hash, address, amount, fee, time, expiresAt).changes === 1,
    settleDeposit: (hash, status) => update.run(status, hash),
  }
}
