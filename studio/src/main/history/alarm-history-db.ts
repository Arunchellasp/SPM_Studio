/**
 * Step 41 · the alarm history in SQLite (node:sqlite — built into Node 24 / Electron 45, no native module to build).
 * One table, one row per alarm event the studio receives (bridge → recordAlarm); the History and Top 10 tabs
 * read it through the shared rules (shared/alarm-history.ts query / topOf), as the browser simulator's memory store.
 * File: <userData>/history/alarms.sqlite — the machine's history, whichever project is open.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  HISTORY_LIMIT,
  topOf,
  type AlarmHistoryApi,
  type HistoryQuery,
  type HistoryRow,
  type NewRow,
  type TopRow
} from '@shared/alarm-history'

export class SqliteAlarmHistory implements AlarmHistoryApi {
  private readonly db: DatabaseSync

  constructor(
    file: string,
    private readonly now: () => number = () => Date.now()
  ) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS alarm_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL, time TEXT NOT NULL, act TEXT NOT NULL, code TEXT NOT NULL,
        text TEXT NOT NULL, priority INTEGER NOT NULL, by TEXT NOT NULL, info TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS alarm_events_ts ON alarm_events (ts);
      CREATE INDEX IF NOT EXISTS alarm_events_code ON alarm_events (code, ts);`)
  }

  add(r: NewRow): void {
    this.db
      .prepare('INSERT INTO alarm_events (ts, time, act, code, text, priority, by, info) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.ts, r.time, r.act, r.code, r.text, r.priority, r.by, r.info)
  }

  async list(q: HistoryQuery): Promise<HistoryRow[]> {
    const limit = Math.max(1, Math.min(q.limit ?? HISTORY_LIMIT, 5000))
    const rows = q.code
      ? this.db.prepare('SELECT * FROM alarm_events WHERE code = ? ORDER BY id DESC LIMIT ?').all(q.code, limit)
      : this.db.prepare('SELECT * FROM alarm_events ORDER BY id DESC LIMIT ?').all(limit)
    return rows as unknown as HistoryRow[]
  }

  async top(days: number): Promise<TopRow[]> {
    const now = this.now()
    const from = now - days * 86_400_000
    const rows = this.db.prepare('SELECT * FROM alarm_events WHERE ts >= ? ORDER BY id').all(from) as unknown as HistoryRow[]
    return topOf(rows, from, now)
  }

  close(): void {
    this.db.close()
  }
}
