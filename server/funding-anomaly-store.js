export function createFundingAnomalyStore(database) {
  const read = database.prepare('SELECT payload FROM funding_anomaly_rules WHERE id = 1')
  const save = database.prepare(`INSERT INTO funding_anomaly_rules (id, payload) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET payload = excluded.payload`)
  const insert = database.prepare(`INSERT INTO funding_anomaly_events (symbol, next_funding_time, kind, payload)
    VALUES (?, ?, ?, ?) ON CONFLICT (symbol, next_funding_time, kind) DO NOTHING`)
  const recent = database.prepare('SELECT id, payload FROM funding_anomaly_events ORDER BY id DESC LIMIT 50')
  return {
    rules() {
      const row = read.get()
      return row ? JSON.parse(row.payload) : null
    },
    saveRules(rules) { save.run(JSON.stringify(rules)) },
    record(event) {
      return insert.run(event.symbol, event.nextFundingTime, event.kind, JSON.stringify(event)).changes === 1
    },
    recent() {
      return recent.all().map(row => ({ ...JSON.parse(row.payload), id: row.id }))
    },
  }
}
