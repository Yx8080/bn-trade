CREATE TABLE IF NOT EXISTS order_requests (
  environment TEXT NOT NULL,
  market TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_order_id TEXT NOT NULL,
  PRIMARY KEY (environment, market, user_id, client_order_id)
);

CREATE TABLE IF NOT EXISTS hyperliquid_trade_nonces (
  network TEXT NOT NULL,
  signer TEXT NOT NULL,
  nonce INTEGER NOT NULL,
  PRIMARY KEY (network, signer)
);

CREATE TABLE IF NOT EXISTS hyperliquid_wallets (
  address TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hyperliquid_wallet_agents (
  network TEXT NOT NULL,
  owner TEXT NOT NULL,
  address TEXT NOT NULL,
  secret TEXT NOT NULL,
  PRIMARY KEY (network, owner)
);

CREATE TABLE IF NOT EXISTS hyperliquid_deposits (
  tx_hash TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  amount TEXT NOT NULL,
  fee TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS hyperliquid_deposit_in_flight
  ON hyperliquid_deposits(owner) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS hyperliquid_deposit_by_wallet ON hyperliquid_deposits(owner, created_at DESC);

CREATE TABLE IF NOT EXISTS futures_symbol_leases (
  environment TEXT NOT NULL, user_id TEXT NOT NULL, symbol TEXT NOT NULL,
  owner TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY (environment, user_id, symbol)
);

CREATE TABLE IF NOT EXISTS copy_strategies (
  environment TEXT NOT NULL,
  user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  runnable INTEGER NOT NULL,
  next_check INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  signal_wake_queued INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (environment, user_id)
);

CREATE TABLE IF NOT EXISTS copy_executions (
  environment TEXT NOT NULL, user_id TEXT NOT NULL, client_id TEXT NOT NULL, order_id TEXT NOT NULL,
  portfolio_id TEXT NOT NULL, key_identity TEXT NOT NULL, symbol TEXT NOT NULL, direction TEXT NOT NULL,
  kind TEXT NOT NULL, time INTEGER NOT NULL, quantity REAL NOT NULL, price REAL NOT NULL,
  amounts TEXT, next_check INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (environment, user_id, client_id)
);
CREATE INDEX IF NOT EXISTS copy_executions_history ON copy_executions(environment, user_id, time DESC);
CREATE INDEX IF NOT EXISTS copy_executions_order_ids ON copy_executions(environment, user_id, key_identity, symbol, order_id);
CREATE INDEX IF NOT EXISTS copy_executions_unsettled ON copy_executions(environment, next_check) WHERE amounts IS NULL;

CREATE TABLE IF NOT EXISTS platform_orders (
  environment TEXT NOT NULL, user_id TEXT NOT NULL, market TEXT NOT NULL, client_id TEXT NOT NULL,
  key_identity TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, type TEXT NOT NULL, position_side TEXT,
  order_id TEXT, status TEXT NOT NULL DEFAULT 'UNCONFIRMED', executed_qty TEXT NOT NULL DEFAULT '0',
  time INTEGER NOT NULL, next_check INTEGER, failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (environment, user_id, market, client_id),
  UNIQUE (environment, user_id, market, key_identity, symbol, order_id)
);
CREATE INDEX IF NOT EXISTS platform_orders_due ON platform_orders(environment, next_check) WHERE next_check IS NOT NULL;
CREATE TABLE IF NOT EXISTS platform_fills (
  environment TEXT NOT NULL, user_id TEXT NOT NULL, market TEXT NOT NULL, client_id TEXT NOT NULL,
  trade_id TEXT NOT NULL, time INTEGER NOT NULL, quantity TEXT NOT NULL, quote REAL NOT NULL, price REAL NOT NULL,
  realized REAL NOT NULL, realized_asset TEXT NOT NULL, fee REAL NOT NULL, fee_asset TEXT NOT NULL,
  PRIMARY KEY (environment, user_id, market, client_id, trade_id)
);
CREATE TABLE IF NOT EXISTS platform_fill_scans (
  environment TEXT NOT NULL, user_id TEXT NOT NULL, market TEXT NOT NULL, client_id TEXT NOT NULL,
  from_id TEXT NOT NULL, PRIMARY KEY (environment, user_id, market, client_id)
);

CREATE TABLE IF NOT EXISTS uid_accounts (
  environment TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY(environment, user_id)
);

-- Only pre-UID workspaces populate this table. An original, verified key
-- can still identify its old journal without retaining its encrypted secret.
CREATE TABLE IF NOT EXISTS legacy_account_owners (
  environment TEXT NOT NULL, key_hash TEXT NOT NULL, user_id TEXT NOT NULL, scopes INTEGER NOT NULL,
  PRIMARY KEY(environment, key_hash)
);

CREATE TABLE IF NOT EXISTS monitor_watchlists (
  owner_id TEXT PRIMARY KEY, portfolio_ids TEXT NOT NULL,
  portfolio_names TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS paper_copy_portfolios (
  owner_id TEXT NOT NULL,
  portfolio_id TEXT NOT NULL,
  name TEXT NOT NULL,
  active INTEGER NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (owner_id, portfolio_id)
);
CREATE INDEX IF NOT EXISTS paper_copy_source ON paper_copy_portfolios (portfolio_id, active);

CREATE TABLE IF NOT EXISTS paper_copy_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  portfolio_id TEXT NOT NULL,
  signal_id TEXT NOT NULL,
  position_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL,
  action TEXT NOT NULL,
  time INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  previous_quantity REAL,
  source_quantity REAL NOT NULL,
  source_price REAL,
  settled_at INTEGER,
  executed_at INTEGER,
  price REAL,
  quantity REAL,
  net REAL,
  reason TEXT,
  UNIQUE (owner_id, portfolio_id, signal_id)
);
CREATE INDEX IF NOT EXISTS paper_copy_pending ON paper_copy_events (id) WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS paper_copy_event_history ON paper_copy_events (owner_id, id DESC);
CREATE INDEX IF NOT EXISTS paper_copy_event_window ON paper_copy_events (owner_id, time);
CREATE INDEX IF NOT EXISTS paper_copy_fills ON paper_copy_events (owner_id, portfolio_id, position_key, id)
  WHERE executed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS paper_copy_opens ON paper_copy_events (owner_id, portfolio_id, position_key, id)
  WHERE executed_at IS NOT NULL AND action='open';

CREATE TABLE IF NOT EXISTS paper_copy_source_coverage (
  portfolio_id TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  continuous_since INTEGER,
  last_gap_at INTEGER,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_copy_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  portfolio_id TEXT NOT NULL,
  position_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  last_signal_time INTEGER NOT NULL,
  source_quantity REAL NOT NULL,
  quantity REAL NOT NULL,
  entry_price REAL NOT NULL,
  net REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS paper_copy_active_position ON paper_copy_positions (owner_id, portfolio_id, position_key)
  WHERE state = 'open';
CREATE INDEX IF NOT EXISTS paper_copy_position_history ON paper_copy_positions (owner_id, portfolio_id, state);

CREATE TABLE IF NOT EXISTS monitor_portfolio_mail_modes (
  portfolio_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('open-close', 'all')),
  changed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS copy_signal_samples (
  portfolio_id TEXT PRIMARY KEY,
  start_time INTEGER,
  end_time INTEGER,
  recovered_at INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS copy_signals (
  portfolio_id TEXT NOT NULL,
  id TEXT NOT NULL,
  time INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  published_at INTEGER,
  lead_price TEXT,
  PRIMARY KEY (portfolio_id, id)
);
CREATE INDEX IF NOT EXISTS copy_signals_by_portfolio_time ON copy_signals (portfolio_id, time);
CREATE INDEX IF NOT EXISTS copy_signals_by_time ON copy_signals (time);

CREATE TABLE IF NOT EXISTS portfolio_monitor_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS portfolio_monitor_status (
  portfolio_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS okx_lead_monitor_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS okx_lead_monitor_status (
  portfolio_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS okx_lead_positions (
  portfolio_id TEXT NOT NULL, kind TEXT NOT NULL, position_id TEXT NOT NULL,
  event_at INTEGER, observed_at INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (portfolio_id, kind, position_id)
);
CREATE INDEX IF NOT EXISTS okx_lead_positions_by_time
  ON okx_lead_positions (portfolio_id, kind, coalesce(event_at, observed_at) DESC, position_id DESC);

CREATE TABLE IF NOT EXISTS okx_lead_mail_events (
  portfolio_id TEXT NOT NULL, event_id TEXT NOT NULL, event_at INTEGER NOT NULL,
  action TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (portfolio_id, event_id)
);
CREATE INDEX IF NOT EXISTS okx_lead_mail_events_by_time ON okx_lead_mail_events (event_at, portfolio_id);

CREATE TABLE IF NOT EXISTS observed_trades (
  revision INTEGER PRIMARY KEY, portfolio_id TEXT NOT NULL, trade_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL, payload TEXT NOT NULL, superseded_at_revision INTEGER, observed_at INTEGER
);
CREATE INDEX IF NOT EXISTS observed_trades_current ON observed_trades(portfolio_id, trade_key)
  WHERE superseded_at_revision IS NULL;
CREATE INDEX IF NOT EXISTS observed_trades_page ON observed_trades(portfolio_id, updated_at DESC, revision DESC);

CREATE TABLE IF NOT EXISTS observed_position_trades (
  portfolio_id TEXT NOT NULL, trade_key TEXT NOT NULL, position_id TEXT NOT NULL,
  PRIMARY KEY (portfolio_id, trade_key)
);
CREATE INDEX IF NOT EXISTS observed_position_trades_by_position ON observed_position_trades(portfolio_id, position_id);

CREATE TABLE IF NOT EXISTS observed_position_snapshots (
  portfolio_id TEXT PRIMARY KEY, closed_rows TEXT NOT NULL, pnl_by_asset TEXT NOT NULL,
  wins INTEGER NOT NULL, with_pnl INTEGER NOT NULL, closed_count INTEGER NOT NULL, excluded_closes INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS monitor_mail_sources (
  mailbox TEXT NOT NULL,
  portfolio_id TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (mailbox, portfolio_id)
);
CREATE TABLE IF NOT EXISTS monitor_mail_openings (
  mailbox TEXT PRIMARY KEY,
  since INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS monitor_mail_deliveries (
  mailbox TEXT NOT NULL,
  portfolio_id TEXT NOT NULL,
  trade_key TEXT NOT NULL,
  next_attempt INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (mailbox, portfolio_id, trade_key)
);

CREATE TABLE IF NOT EXISTS funding_anomaly_rules (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload TEXT NOT NULL
);

-- The observation window is independent of the live order and risk ledgers.
CREATE TABLE IF NOT EXISTS funding_measurement_window (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at INTEGER NOT NULL CHECK (started_at > 0)
);

-- Public observations are keyed only by contract and scheduled funding time.
CREATE TABLE IF NOT EXISTS funding_market_settlements (
  scheduled_at INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  next_at INTEGER,
  previous_event_at INTEGER,
  event_at INTEGER,
  received_at INTEGER,
  offset_ms INTEGER,
  rtt_ms INTEGER,
  funding_at INTEGER,
  funding_rate TEXT,
  funding_mark_price TEXT,
  -- The earlier event/receipt fields describe WS messages only. These
  -- times are calibrated to the exchange clock at the time of the REST poll.
  poll_sent_at INTEGER,
  poll_received_at INTEGER,
  previous_miss_at INTEGER,
  PRIMARY KEY (scheduled_at, symbol)
);
CREATE INDEX IF NOT EXISTS funding_market_by_symbol ON funding_market_settlements (symbol, scheduled_at);

-- Paper observations only. They never enter the order, copy or position ledgers.
CREATE TABLE IF NOT EXISTS funding_simulations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting','open','closed','skipped','incomplete','cancelled')),
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS funding_simulations_active ON funding_simulations (state, id)
  WHERE state IN ('waiting','open');
CREATE UNIQUE INDEX IF NOT EXISTS funding_simulations_once ON funding_simulations (scheduled_at)
  WHERE json_extract(payload,'$.automatic')=1;
CREATE TABLE IF NOT EXISTS funding_auto_simulation (
  id INTEGER PRIMARY KEY CHECK(id=1),
  payload TEXT NOT NULL
);

-- Confirmed live schedules are scoped to the verified Binance futures owner.
CREATE TABLE IF NOT EXISTS funding_live_plans (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS funding_live_history ON funding_live_plans (owner, scheduled_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS funding_live_window ON funding_live_plans (owner, scheduled_at)
  WHERE state NOT IN ('cancelled','skipped');
CREATE INDEX IF NOT EXISTS funding_live_series ON funding_live_plans
  (owner, json_extract(payload,'$.seriesId'), scheduled_at) WHERE state IN ('closed','resolved');
CREATE INDEX IF NOT EXISTS funding_live_active ON funding_live_plans (state)
  WHERE state NOT IN ('skipped','failed','closed','cancelled','review','resolved');
CREATE TABLE IF NOT EXISTS funding_live_income (
  plan_id TEXT PRIMARY KEY REFERENCES funding_live_plans(id),
  checked_at INTEGER NOT NULL,
  entries TEXT NOT NULL
);

-- A verified flat position can be the result of a separate exchange order.
-- This evidence has no effect on the execution journal.
CREATE TABLE IF NOT EXISTS funding_matched_exits (
  plan_id TEXT PRIMARY KEY REFERENCES funding_live_plans(id),
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS funding_pnl_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  plan TEXT NOT NULL, sample TEXT NOT NULL, time INTEGER NOT NULL,
  event TEXT NOT NULL, price TEXT, quantity TEXT, remaining TEXT NOT NULL,
  realized REAL, floating REAL,
  UNIQUE (plan, sample)
);
CREATE INDEX IF NOT EXISTS funding_pnl_history ON funding_pnl_events(plan, seq);
CREATE INDEX IF NOT EXISTS funding_pnl_extremes ON funding_pnl_events(plan, floating);
CREATE INDEX IF NOT EXISTS funding_pnl_orders ON funding_pnl_events(plan, event, seq)
  WHERE event IN ('entry','exit');
CREATE INDEX IF NOT EXISTS funding_pnl_exits ON funding_pnl_events(plan, seq) WHERE event='exit';

CREATE TABLE IF NOT EXISTS funding_latency (
  user_id TEXT NOT NULL,
  period INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  scheduled_at INTEGER,
  transaction_at INTEGER NOT NULL,
  income_at INTEGER,
  event_at INTEGER,
  received_at INTEGER,
  offset_ms INTEGER,
  rtt_ms INTEGER,
  PRIMARY KEY (user_id, period, symbol)
);

CREATE TABLE IF NOT EXISTS funding_anomaly_events (
  id INTEGER PRIMARY KEY,
  symbol TEXT NOT NULL,
  next_funding_time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (symbol, next_funding_time, kind)
);

CREATE TABLE IF NOT EXISTS alpha_signal_state (
  symbol TEXT PRIMARY KEY,
  snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alpha_signal_events (
  id INTEGER PRIMARY KEY,
  symbol TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_reason TEXT,
  next_at INTEGER,
  delayed INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  outcomes TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS alpha_signal_due ON alpha_signal_events (next_at) WHERE next_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS alpha_signal_active ON alpha_signal_events (symbol) WHERE ended_at IS NULL;

-- The first event owns the entry and outcomes. Retain all pre-upgrade events
-- and read the final status from the last member of the same round.
CREATE TABLE IF NOT EXISTS alpha_signal_rounds (
  id INTEGER PRIMARY KEY REFERENCES alpha_signal_events(id),
  last_id INTEGER NOT NULL REFERENCES alpha_signal_events(id),
  round_key TEXT NOT NULL UNIQUE,
  members INTEGER NOT NULL DEFAULT 1,
  high REAL NOT NULL,
  low REAL NOT NULL,
  high_at INTEGER NOT NULL,
  low_at INTEGER NOT NULL,
  covered_to INTEGER NOT NULL,
  sync_at INTEGER,
  partial INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS alpha_round_sync ON alpha_signal_rounds(sync_at) WHERE sync_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS alpha_round_recent ON alpha_signal_events(started_at);

CREATE TABLE IF NOT EXISTS market_watchlist (
  id INTEGER PRIMARY KEY,
  symbol TEXT NOT NULL UNIQUE,
  category TEXT CHECK (category IN ('crypto', 'stock', 'other')),
  followed INTEGER NOT NULL CHECK (followed IN (0, 1))
);

CREATE TABLE IF NOT EXISTS hyperliquid_monitor_status (
  address TEXT PRIMARY KEY,
  next_sample_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hyperliquid_fills (
  address TEXT NOT NULL,
  fill_id TEXT NOT NULL,
  time INTEGER NOT NULL,
  notional REAL NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (address, fill_id)
);
CREATE INDEX IF NOT EXISTS hyperliquid_fills_by_wallet ON hyperliquid_fills (address, time DESC, fill_id DESC);
CREATE INDEX IF NOT EXISTS hyperliquid_fills_by_time ON hyperliquid_fills (time DESC);

CREATE TABLE IF NOT EXISTS hyperliquid_mail_sources (
  mailbox TEXT NOT NULL, address TEXT NOT NULL, since INTEGER NOT NULL, short_since INTEGER NOT NULL DEFAULT 0,
  reduction_since INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mailbox, address)
);
CREATE INDEX IF NOT EXISTS hyperliquid_mail_sources_by_wallet ON hyperliquid_mail_sources (address);

CREATE TABLE IF NOT EXISTS hyperliquid_mail_events (
  mailbox TEXT NOT NULL, address TEXT NOT NULL, fill_id TEXT NOT NULL,
  time INTEGER NOT NULL, queued_at INTEGER NOT NULL, payload TEXT,
  batch_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER, suppressed_at INTEGER, last_error TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (mailbox, address, fill_id)
);
CREATE INDEX IF NOT EXISTS hyperliquid_mail_pending
  ON hyperliquid_mail_events (mailbox, batch_id, queued_at) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS hyperliquid_mail_accepted
  ON hyperliquid_mail_events (mailbox, sent_at) WHERE sent_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS hyperliquid_mail_short_fills (
  mailbox TEXT NOT NULL, address TEXT NOT NULL, order_key TEXT NOT NULL, fill_id TEXT NOT NULL,
  symbol TEXT NOT NULL, time INTEGER NOT NULL, notional REAL NOT NULL, notional_usdc REAL, payload TEXT NOT NULL,
  PRIMARY KEY (mailbox, address, fill_id)
);
CREATE INDEX IF NOT EXISTS hyperliquid_mail_short_order
  ON hyperliquid_mail_short_fills (mailbox, address, order_key, time, fill_id);
CREATE INDEX IF NOT EXISTS hyperliquid_mail_short_unvalued
  ON hyperliquid_mail_short_fills (symbol) WHERE notional_usdc IS NULL;

CREATE TABLE IF NOT EXISTS hyperliquid_monitor_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL DEFAULT 0
);
