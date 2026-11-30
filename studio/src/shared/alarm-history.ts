/**
 * Step 41 · N07 Alarms — the alarm history: every alarm event the studio receives, kept for the History and
 * Top 10 tabs. main keeps it in SQLite (main/history/alarm-history-db.ts, node:sqlite); the browser simulator
 * in memory (MemoryAlarmHistory). Both answer through the same functions below, so they show the same.
 *
 *   history row: { id, ts (wall ms), time (hh:mm:ss), act: raise | ack | clear | shelve | unshelve, code, text, priority, by, info }
 *   Top 10: per code in the period — how often raised (chattering) and how long active in all (standing)
 */
import { alarmFrom, type AlarmEvent, type Priority } from './alarms'

export type HistoryAct = 'raise' | 'ack' | 'clear' | 'shelve' | 'unshelve'
export interface HistoryRow {
  id: number
  ts: number
  time: string
  act: HistoryAct
  code: string
  text: string
  priority: Priority | 0
  by: string
  /** shelve: 'for 60 min'; unshelve: 'time up' */
  info: string
}
export type NewRow = Omit<HistoryRow, 'id'>
export interface HistoryQuery {
  code?: string
  limit?: number
}
export interface TopRow {
  code: string
  text: string
  priority: Priority | 0
  raises: number
  /** ms the alarm was active in the period, summed (raise → clear; still active → now) */
  activeMs: number
}
export interface AlarmHistoryApi {
  list(q: HistoryQuery): Promise<HistoryRow[]>
  top(days: number): Promise<TopRow[]>
}
export const HISTORY_LIMIT = 500
export const TOP_DAYS = 7
/** ISA-18.2 alarm flood: more than 10 alarms in 10 minutes for one operator */
export const FLOOD_WINDOW_MS = 10 * 60_000
export const FLOOD_COUNT = 10

/** an alarm event from the runtime → the row to keep (null: the 'alarms' list on connect is not an event) */
export function rowOf(e: AlarmEvent, ts: number, known: (code: string) => { text: string; priority: Priority } | undefined): NewRow | null {
  if (e.ev !== 'alarm') return null
  const k = e.act === 'raise' ? { text: e.text, priority: e.priority } : known(e.code)
  const base = { ts, time: e.time, act: e.act, code: e.code, text: k?.text ?? '', priority: k?.priority ?? (0 as const), by: '', info: '' }
  switch (e.act) {
    case 'ack':
      return { ...base, by: e.by }
    case 'shelve':
      return { ...base, by: e.by, info: `for ${e.minutes} min` }
    case 'unshelve':
      return e.by === 'expired' ? { ...base, info: 'time up' } : { ...base, by: e.by }
    default:
      return base
  }
}

/** what the History tab says of a row */
export function rowText(r: HistoryRow): string {
  switch (r.act) {
    case 'raise':
      return 'Raised'
    case 'ack':
      return `Acknowledged by ${r.by}`
    case 'clear':
      return 'Cleared (condition gone)'
    case 'shelve':
      return `Shelved by ${r.by} ${r.info}`
    case 'unshelve':
      return r.info === 'time up' ? 'Shelving ended (time up)' : `Unshelved by ${r.by}`
  }
}

/** newest first, filtered, at most limit */
export function query(rows: readonly HistoryRow[], q: HistoryQuery): HistoryRow[] {
  const out: HistoryRow[] = []
  for (let i = rows.length - 1; i >= 0 && out.length < (q.limit ?? HISTORY_LIMIT); i--)
    if (!q.code || rows[i]!.code === q.code) out.push(rows[i]!)
  return out
}

/** Top 10 of the period from its rows (oldest first): the most raised, then the longest active */
export function topOf(rows: readonly HistoryRow[], from: number, now: number, limit = 10): TopRow[] {
  const by = new Map<string, TopRow & { open?: number }>()
  for (const r of rows) {
    if (r.ts < from) continue
    const t = by.get(r.code) ?? { code: r.code, text: r.text, priority: r.priority, raises: 0, activeMs: 0 }
    if (r.text) t.text = r.text
    if (r.priority) t.priority = r.priority
    if (r.act === 'raise') {
      t.raises++
      if (t.open === undefined) t.open = r.ts
    }
    if (r.act === 'clear' && t.open !== undefined) {
      t.activeMs += r.ts - t.open
      t.open = undefined
    }
    by.set(r.code, t)
  }
  return [...by.values()]
    .map(({ open, ...t }) => ({ ...t, activeMs: t.activeMs + (open !== undefined ? now - open : 0) }))
    .filter((t) => t.raises > 0)
    .sort((a, b) => b.raises - a.raises || b.activeMs - a.activeMs || a.code.localeCompare(b.code))
    .slice(0, limit)
}

/** the in-memory history (browser simulator, tests) */
export class MemoryAlarmHistory implements AlarmHistoryApi {
  private rows: HistoryRow[] = []
  constructor(private readonly now: () => number = () => Date.now()) {}
  add(r: NewRow): void {
    this.rows.push({ ...r, id: this.rows.length + 1 })
  }
  async list(q: HistoryQuery): Promise<HistoryRow[]> {
    return query(this.rows, q)
  }
  async top(days: number): Promise<TopRow[]> {
    const now = this.now()
    return topOf(this.rows, now - days * 86_400_000, now)
  }
}

/**
 * every alarm event from the runtime → one history row (with the alarm's text and priority, which the runtime sends
 * only with the raise: the recorder remembers them from raises and the list on connect). main and the simulator use it.
 */
export function alarmRecorder(add: (r: NewRow) => void): (e: { ev: string; ts?: unknown; [k: string]: unknown }) => void {
  const known = new Map<string, { text: string; priority: Priority }>()
  return (e) => {
    const a = alarmFrom(e)
    if (!a) return
    if (a.ev === 'alarms') {
      for (const x of a.list) known.set(x.code, { text: x.text, priority: x.priority })
      return
    }
    if (a.act === 'raise') known.set(a.code, { text: a.text, priority: a.priority })
    const row = rowOf(a, typeof e.ts === 'number' ? e.ts : Date.now(), (c) => known.get(c))
    if (row) add(row)
  }
}
