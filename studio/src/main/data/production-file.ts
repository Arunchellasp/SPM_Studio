/**
 * Step 43 · N09: reading production.db — the file spm_rt's production logger writes (runtime/src/feat/plog.c).
 * Read-only and while spm_rt writes (WAL): the rows a window needs, nothing more.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { AlarmRow, PartRow, ProdData, StateRow } from '../../shared/production'

export const PROD_SCHEMA = 'spm.production/1'
/** alarms raised this long before a window still count as "active" at its start (the first-out of a stop) */
const ALARM_LOOKBACK_MS = 7 * 86_400_000

export type ReadResult = { ok: true; data: ProdData } | { ok: false; why: string }

export function readProduction(file: string, from: number, to: number): ReadResult {
  if (!existsSync(file)) return { ok: false, why: `no production log yet (${file}) — spm_rt writes it once it runs this project` }
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const schema = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined
    if (schema?.value !== PROD_SCHEMA)
      return { ok: false, why: `${file} is ${schema?.value ?? 'not a production log'} (this studio reads ${PROD_SCHEMA})` }
    const parts = db
      .prepare('SELECT id, ts, flow, result, cycle_ms, recipe, operator, data FROM parts WHERE ts >= ? AND ts < ? ORDER BY ts, id')
      .all(from, to) as unknown as PartRow[]
    const states = db
      .prepare(
        'SELECT ts, state, by FROM states WHERE ts >= coalesce((SELECT max(ts) FROM states WHERE ts <= ?), 0) AND ts < ? ORDER BY ts, id'
      )
      .all(from, to) as unknown as StateRow[]
    const alarms = db
      .prepare('SELECT ts, act, code, text, priority, by FROM alarms WHERE ts >= ? AND ts < ? ORDER BY ts, id')
      .all(from - ALARM_LOOKBACK_MS, to) as unknown as AlarmRow[]
    return {
      ok: true,
      data: { parts: parts.map((p) => ({ ...p })), states: states.map((s) => ({ ...s })), alarms: alarms.map((a) => ({ ...a })) }
    }
  } catch (err) {
    return { ok: false, why: `cannot read ${file}: ${(err as Error).message}` }
  } finally {
    db?.close()
  }
}
