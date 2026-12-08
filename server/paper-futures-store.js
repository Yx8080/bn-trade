import { DatabaseSync } from 'node:sqlite'

function runRow(row) {
  if (!row) return null
  const config = JSON.parse(row.config)
  return { ...row, config: { margin: config.notional, leverage: 1, ...config }, state: JSON.parse(row.state) }
}

export function createPaperFuturesStore(filename) {
  const db = new DatabaseSync(filename)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS paper_runs (
      id INTEGER PRIMARY KEY,
      workspace TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('running', 'stopping', 'stopped')),
      config TEXT NOT NULL,
      state TEXT NOT NULL,
      startedAt INTEGER NOT NULL,
      endedAt INTEGER,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS paper_runs_by_workspace ON paper_runs(workspace, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS paper_active_workspace ON paper_runs(workspace) WHERE phase <> 'stopped';
    CREATE TABLE IF NOT EXISTS paper_candles (
      run_id INTEGER NOT NULL REFERENCES paper_runs(id),
      openTime INTEGER NOT NULL,
      closeTime INTEGER NOT NULL,
      open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL NOT NULL,
      PRIMARY KEY (run_id, openTime)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS paper_trades (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES paper_runs(id),
      trade TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS paper_trades_by_run ON paper_trades(run_id, id DESC);
  `)
  const active = db.prepare("SELECT * FROM paper_runs WHERE phase <> 'stopped' AND workspace = ?")
  const allActive = db.prepare("SELECT * FROM paper_runs WHERE phase <> 'stopped' ORDER BY id")
  const listRuns = db.prepare('SELECT * FROM paper_runs WHERE workspace = ? AND id < ? ORDER BY id DESC LIMIT ?')
  const listLocalRuns = db.prepare('SELECT * FROM paper_runs WHERE id < ? ORDER BY id DESC LIMIT ?')
  const findRun = db.prepare('SELECT * FROM paper_runs WHERE workspace = ? AND id = ?')
  const findLocalRun = db.prepare('SELECT * FROM paper_runs WHERE id = ?')
  const insertRun = db.prepare(`
    INSERT INTO paper_runs(workspace, phase, config, state, startedAt)
    VALUES (?, 'running', ?, ?, ?)
    ON CONFLICT(workspace) WHERE phase <> 'stopped' DO NOTHING
  `)
  const updateRun = db.prepare(`
    UPDATE paper_runs SET phase = ?, state = ?, endedAt = ?, revision = revision + 1 WHERE id = ? AND revision = ?
  `)
  const insertCandle = db.prepare('INSERT INTO paper_candles VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const insertTrade = db.prepare('INSERT INTO paper_trades(run_id, trade) VALUES (?, ?)')
  const recentCandles = db.prepare(`
    SELECT openTime, closeTime, open, high, low, close, volume FROM paper_candles
    WHERE run_id = ? AND openTime <= ? ORDER BY openTime DESC LIMIT ?
  `)
  const firstCandle = db.prepare('SELECT openTime FROM paper_candles WHERE run_id = ? ORDER BY openTime LIMIT 1')
  const exportPage = db.prepare(`
    SELECT openTime, closeTime, open, high, low, close, volume FROM paper_candles
    WHERE run_id = ? AND openTime > ? AND openTime <= ? ORDER BY openTime LIMIT 1000
  `)
  const trades = db.prepare('SELECT id, trade FROM paper_trades WHERE run_id = ? AND id < ? ORDER BY id DESC LIMIT ?')

  function transaction(write) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function saveCandles(runId, candles) {
    for (const candle of candles) {
      insertCandle.run(runId, candle.openTime, candle.closeTime, candle.open, candle.high, candle.low, candle.close, candle.volume)
    }
  }

  return {
    active(workspace) { return runRow(active.get(workspace)) },
    allActive() { return allActive.all().map(runRow) },
    listRuns(workspace, before, limit) {
      return (workspace === null ? listLocalRuns.all(before, limit) : listRuns.all(workspace, before, limit)).map(runRow)
    },
    findRun(workspace, runId) { return runRow(workspace === null ? findLocalRun.get(runId) : findRun.get(workspace, runId)) },
    create(workspace, config, state, startedAt, candles) {
      return transaction(() => {
        const result = insertRun.run(workspace, JSON.stringify(config), JSON.stringify(state), startedAt)
        if (!result.changes) return null
        saveCandles(result.lastInsertRowid, candles)
        return Number(result.lastInsertRowid)
      })
    },
    update(next, candles, trade) {
      return transaction(() => {
        const result = updateRun.run(next.phase, JSON.stringify(next.state), next.endedAt, next.id, next.revision)
        if (!result.changes) return false
        saveCandles(next.id, candles)
        if (trade) insertTrade.run(next.id, JSON.stringify(trade))
        return true
      })
    },
    recentCandles(runId, limit, through = Number.MAX_SAFE_INTEGER) { return recentCandles.all(runId, through, limit).reverse() },
    firstCandle(runId) { return firstCandle.get(runId)?.openTime ?? null },
    exportPage(runId, after, through) { return exportPage.all(runId, after, through) },
    trades(runId, before, limit) {
      return trades.all(runId, before, limit).map(({ id, trade }) => ({ id, ...JSON.parse(trade) }))
    },
    close() { db.close() },
  }
}
