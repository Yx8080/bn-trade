import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createCopyStore } from '../server/copy-store.js'
import { createPlatformStore, matchesUnconfirmedOrder } from '../server/platform-store.js'
import { createBoundAccounts } from '../server/bound-accounts.js'
import { createObservedTrades } from '../server/observed-trades.js'
import { createObservedPositions } from '../server/observed-positions.js'
import { createMonitorSamplerStore, createMonitorWatchlists } from '../server/monitor-watchlists.js'
import { createCopySignals } from '../server/copy-signals.js'
import { createCloseMailStore } from '../server/close-mail-store.js'
import { createFundingAnomalyStore } from '../server/funding-anomaly-store.js'
import { createMarketWatchlist } from '../server/market-watchlist.js'
import { createOkxLeadStore } from '../server/okx-lead-store.js'

export function createLocalOrderDb(filename) {
  const database = new DatabaseSync(filename)
  database.exec('PRAGMA busy_timeout = 3000')
  database.exec('PRAGMA secure_delete = ON')
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
  let removedVault = false
  database.exec('BEGIN IMMEDIATE')
  try {
    database.exec(schema)
    if (!database.prepare("SELECT 1 FROM pragma_table_info('observed_trades') WHERE name='observed_at'").get()) {
      database.exec('ALTER TABLE observed_trades ADD COLUMN observed_at INTEGER')
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('copy_signals') WHERE name='published_at'").get()) {
      database.exec('ALTER TABLE copy_signals ADD COLUMN published_at INTEGER')
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('copy_signals') WHERE name='lead_price'").get()) {
      database.exec('ALTER TABLE copy_signals ADD COLUMN lead_price TEXT')
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('copy_strategies') WHERE name='signal_wake_queued'").get()) {
      database.exec('ALTER TABLE copy_strategies ADD COLUMN signal_wake_queued INTEGER NOT NULL DEFAULT 0')
    }
    database.exec(`CREATE INDEX IF NOT EXISTS copy_signals_by_publication ON copy_signals(portfolio_id, published_at)
      WHERE kind='open' AND published_at IS NOT NULL`)
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='smart_money_bridge_pairings'").get()) {
      database.exec(`UPDATE monitor_watchlists AS w
        SET portfolio_ids = (
          SELECT json_group_array(value ORDER BY CAST(key AS INTEGER))
          FROM json_each(w.portfolio_ids) WHERE value NOT GLOB 'smart:*'
        )
        WHERE EXISTS (SELECT 1 FROM json_each(w.portfolio_ids) WHERE value GLOB 'smart:*');
        DROP TABLE smart_money_bridge_pairings;`)
    }
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bound_accounts'").get()) {
      database.exec(`INSERT INTO legacy_account_owners(environment,key_hash,user_id,scopes)
        SELECT environment,key_hash,user_id,scopes FROM bound_accounts;
        DROP TABLE IF EXISTS bound_sessions;
        DROP TABLE bound_accounts;`)
      removedVault = true
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    database.close()
    throw error
  }
  // A restored installation may have enabled WAL. Copy the scrubbed pages
  // back and truncate old frames when there are no remaining reader locks.
  if (removedVault) database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const insert = database.prepare(
    'INSERT INTO order_requests (environment, market, user_id, client_order_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
  )
  const requestScope = `FROM order_requests r
    LEFT JOIN platform_orders p ON p.environment=r.environment AND p.market=r.market AND p.user_id=r.user_id AND p.client_id=r.client_order_id
    LEFT JOIN copy_executions c ON r.market='futures' AND c.environment=r.environment AND c.user_id=r.user_id AND c.client_id=r.client_order_id
    WHERE r.environment=? AND r.market=? AND r.user_id=?
    AND (p.client_id IS NULL OR (p.key_identity=? AND p.symbol=?))
    AND (c.client_id IS NULL OR (c.key_identity=? AND c.symbol=?))`
  const unlinked = database.prepare('SELECT 1 ' + requestScope +
    " AND c.order_id IS NULL AND p.order_id IS NULL AND coalesce(p.status, 'UNCONFIRMED')='UNCONFIRMED' LIMIT 1")
  const knownClients = database.prepare(`SELECT r.client_order_id AS id,coalesce(c.order_id,p.order_id) AS orderId,
    c.portfolio_id AS portfolioId,c.kind AS copyKind,c.direction AS copyDirection,
    p.time,p.status,p.side,p.type,p.position_side AS positionSide ` + requestScope +
    ' AND r.client_order_id IN (SELECT value FROM json_each(?))')
  const claimSymbol = database.prepare(`INSERT INTO futures_symbol_leases (environment, user_id, symbol, owner, expires_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(environment, user_id, symbol) DO UPDATE SET
    owner = excluded.owner, expires_at = excluded.expires_at WHERE expires_at <= ?`)
  const releaseSymbol = database.prepare('DELETE FROM futures_symbol_leases WHERE environment = ? AND user_id = ? AND symbol = ? AND owner = ?')
  const platform = createPlatformStore(database)
  const accounts = createBoundAccounts(database)
  return {
    accounts,
    copy: createCopyStore(database),
    closeMail: createCloseMailStore(database),
    fundingAnomalies: createFundingAnomalyStore(database),
    copySignals: createCopySignals(database),
    monitorSampler: createMonitorSamplerStore(database),
    monitorWatchlists: createMonitorWatchlists(database),
    okxLeads: createOkxLeadStore(database),
    marketWatchlist: createMarketWatchlist(database),
    observedTrades: createObservedTrades(database),
    observedPositions: createObservedPositions(database),
    platform,
    reserve(environment, market, userId, clientOrderId, intent) {
      if (!intent) return insert.run(environment, market, userId, clientOrderId).changes === 1
      database.exec('BEGIN IMMEDIATE')
      try {
        const reserved = insert.run(environment, market, userId, clientOrderId).changes === 1
        if (reserved) platform.record(environment, userId, market, clientOrderId, intent)
        database.exec('COMMIT')
        return reserved
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
    hasUnlinkedRequests(environment, market, userId, key, symbol) {
      return Boolean(unlinked.get(environment, market, userId, key, symbol, key, symbol))
    },
    reservedOrderSources(environment, market, userId, key, symbol, orders) {
      const ids = JSON.stringify(orders.map(o => o.clientOrderId))
      const requests = new Map(knownClients.all(environment, market, userId, key, symbol, key, symbol, ids).map(r => [r.id, r]))
      const matches = new Map()
      for (const order of orders) {
        const request = requests.get(order.clientOrderId)
        if (!request) continue
        if (request.orderId && request.orderId !== order.orderId) continue
        if (request.portfolioId && request.time == null) {
          matches.set(order.orderId, { source: 'copy', portfolioId: request.portfolioId,
            copyKind: request.copyKind, copyDirection: request.copyDirection })
        } else if (request.time == null || request.portfolioId) {
          // An old client-ID-only reservation cannot distinguish manual from copy.
          matches.set(order.orderId, { source: 'unverified', portfolioId: null })
        } else if (request.orderId || (request.status === 'UNCONFIRMED' && matchesUnconfirmedOrder(request, market,
          order.time, order.side, order.type, order.positionSide))) {
          matches.set(order.orderId, { source: 'manual', portfolioId: null })
        } else if (request.status === 'UNCONFIRMED' && (!Number.isSafeInteger(order.time) || !order.side || !order.type
          || (market === 'futures' && !order.positionSide))) {
          matches.set(order.orderId, { source: 'unverified', portfolioId: null })
        }
      }
      return matches
    },
    claimFuturesSymbol(environment, userId, symbol, owner, expiresAt, now) {
      return claimSymbol.run(environment, userId, symbol, owner, expiresAt, now).changes === 1
    },
    releaseFuturesSymbol(environment, userId, symbol, owner) {
      releaseSymbol.run(environment, userId, symbol, owner)
    },
    close() { accounts.clear(); database.close() },
  }
}
