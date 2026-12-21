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
import { createFundingLatencyStore } from '../server/funding-latency-store.js'
import { createFundingSimulationStore } from '../server/funding-simulation-store.js'
import { createFundingLiveStore } from '../server/funding-live-store.js'
import { createFundingPnlStore } from '../server/funding-pnl-store.js'
import { createMarketWatchlist } from '../server/market-watchlist.js'
import { createAlphaSignalStore } from '../server/alpha-signal-store.js'
import { createOkxLeadStore } from '../server/okx-lead-store.js'
import { createHyperliquidMailStore, migrateHyperliquidReductionMail } from '../server/hyperliquid-mail-store.js'
import { createHyperliquidStore } from '../server/hyperliquid-store.js'
import { createHyperliquidWalletStore } from '../server/hyperliquid-wallet-store.js'
import { createPaperCopyStore } from '../server/paper-copy-store.js'

export function createLocalOrderDb(filename) {
  const database = new DatabaseSync(filename)
  database.exec('PRAGMA busy_timeout = 3000')
  database.exec('PRAGMA secure_delete = ON')
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
  let removedVault = false
  let observedPositions
  database.exec('BEGIN IMMEDIATE')
  try {
    database.exec(schema)
    if (!database.prepare("SELECT 1 FROM pragma_table_info('funding_market_settlements') WHERE name='funding_mark_price'").get()) {
      database.exec('ALTER TABLE funding_market_settlements ADD COLUMN funding_mark_price TEXT')
    }
    for (const column of ['poll_sent_at', 'poll_received_at', 'previous_miss_at']) {
      if (!database.prepare("SELECT 1 FROM pragma_table_info('funding_market_settlements') WHERE name=?").get(column)) {
        database.exec(`ALTER TABLE funding_market_settlements ADD COLUMN ${column} INTEGER`)
      }
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('funding_latency') WHERE name='income_at'").get()) {
      database.exec('ALTER TABLE funding_latency ADD COLUMN income_at INTEGER')
      database.exec('UPDATE funding_latency SET income_at=transaction_at WHERE received_at IS NULL')
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('monitor_watchlists') WHERE name='portfolio_names'").get()) {
      database.exec("ALTER TABLE monitor_watchlists ADD COLUMN portfolio_names TEXT NOT NULL DEFAULT '{}'")
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('hyperliquid_monitor_status') WHERE name='revision'").get()) {
      database.exec('ALTER TABLE hyperliquid_monitor_status ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('hyperliquid_mail_events') WHERE name='suppressed_at'").get()) {
      database.exec('ALTER TABLE hyperliquid_mail_events ADD COLUMN suppressed_at INTEGER')
    }
    if (!database.prepare("SELECT 1 FROM pragma_table_info('hyperliquid_mail_sources') WHERE name='short_since'").get()) {
      database.exec('ALTER TABLE hyperliquid_mail_sources ADD COLUMN short_since INTEGER NOT NULL DEFAULT 0')
      database.prepare('UPDATE hyperliquid_mail_sources SET short_since=?').run(Date.now())
    }
    migrateHyperliquidReductionMail(database, Date.now())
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
    observedPositions = createObservedPositions(database)
    observedPositions.backfillSnapshots()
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
  const hasOrder = database.prepare('SELECT 1 FROM order_requests WHERE environment = ? AND market = ? AND user_id = ? AND client_order_id = ?')
  const hyperliquidNonce = database.prepare(`INSERT INTO hyperliquid_trade_nonces (network, signer, nonce) VALUES (?, ?, ?)
    ON CONFLICT (network, signer) DO UPDATE SET nonce = max(excluded.nonce, hyperliquid_trade_nonces.nonce + 1)
    RETURNING nonce`)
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
  const fundingPnl = createFundingPnlStore(database)
  const accounts = createBoundAccounts(database)
  const hyperliquidMail = createHyperliquidMailStore(database)
  hyperliquidMail.applyModes(Date.now())
  const paperCopy = createPaperCopyStore(database)
  const copySignals = createCopySignals(database)
  const copy = createCopyStore(database)
  const hyperliquidCopyLeaders = () => ['hyperliquid:mainnet', 'hyperliquid:testnet']
    .flatMap(network => copy.monitoredPortfolios(network).map(row => row.id))
  return {
    accounts,
    copy,
    closeMail: createCloseMailStore(database, observedPositions),
    fundingAnomalies: createFundingAnomalyStore(database),
    alphaSignals: createAlphaSignalStore(database),
    fundingLatency: createFundingLatencyStore(database),
    fundingSimulations: createFundingSimulationStore(database, fundingPnl),
    fundingLive: createFundingLiveStore(database, fundingPnl),
    copySignals,
    monitorSampler: createMonitorSamplerStore(database),
    monitorWatchlists: createMonitorWatchlists(database, hyperliquidMail.applyModes, paperCopy.updateWatchlist, hyperliquidCopyLeaders),
    okxLeads: createOkxLeadStore(database, paperCopy.record),
    hyperliquidMail,
    hyperliquid: createHyperliquidStore(database, hyperliquidMail.enqueue, paperCopy.record, copySignals.recordHyperliquid),
    hyperliquidWallets: createHyperliquidWalletStore(database),
    hyperliquidCopyLeaders,
    marketWatchlist: createMarketWatchlist(database),
    observedTrades: createObservedTrades(database, observedPositions.refreshSnapshot, paperCopy.record, observedPositions.paperCopyEvents),
    observedPositions,
    paperCopy,
    platform,
    nextHyperliquidNonce(network, signer, timestamp) {
      return hyperliquidNonce.get(network, signer, timestamp).nonce
    },
    hasOrderReservation(environment, market, userId, clientOrderId) {
      return Boolean(hasOrder.get(environment, market, userId, clientOrderId))
    },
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
    close() { fundingPnl.flush(); accounts.clear(); database.close() },
  }
}
