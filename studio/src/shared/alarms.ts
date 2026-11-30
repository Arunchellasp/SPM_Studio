/**
 * Step 33 · alarms on the wire and the ONE rule that turns runtime events into the alarm list.
 * Runtime → studio:
 *   evt { ev:'alarms', list:[AlarmEntry…] }                         on connect (the whole active list)
 *   evt { ev:'alarm', act:'raise', code, text, priority, time }     a new alarm
 *   evt { ev:'alarm', act:'ack',   code, time, by }                 acknowledged (by = user name)
 *   evt { ev:'alarm', act:'clear', code, time }                     its condition has gone
 * Studio → runtime: cmd { op:'ack', code, user } — refused with err 'ALARM' and the reason.
 * An alarm leaves the list only when it is acknowledged AND cleared.
 *
 * Step 41 · N07 — the ISA-18.2 states of one alarm (alarmState):
 *   normal ──raise──► unack ──ack──► acked ──clear──► normal
 *                       └──clear──► rtn_unack ──ack──► normal          (raise again: unack, a new ack)
 *   any listed ──shelve (1 … 480 min)──► shelved ──unshelve / time up──► unack (still active) · normal (gone)
 *   evt { ev:'alarm', act:'shelve', code, time, by, minutes, until } · { act:'unshelve', code, time, by ('expired' = time up) }
 *   cmd { op:'shelve', code, minutes, user } · { op:'unshelve', code, user } · { op:'alarm_flood', count } (SimCard only)
 *   first_out: raised while no other alarm was active and unshelved — the cause of a burst.
 *   since: wall ms of the raise (the Duration column). The C runtime keeps the same rule (machine.c alarm_apply).
 */
export type Priority = 1 | 2 | 3 | 4

export interface AlarmEntry {
  code: string
  text: string
  priority: Priority
  /** hh:mm:ss, machine local time */
  time: string
  acked: boolean
  /** false = the condition has gone but nobody acknowledged it yet (missing = true) */
  active?: boolean
  /** step 41: the first alarm of a burst */
  first_out?: boolean
  /** step 41: wall ms when it was raised */
  since?: number
  /** step 41: shelved by whom, until when (wall ms) */
  shelved?: { by: string; until: number }
}
export type AlarmState = 'normal' | 'unack' | 'acked' | 'rtn_unack' | 'shelved'
/** the ISA-18.2 state of a listed alarm (not in the list = normal) */
export function alarmState(a: AlarmEntry | undefined): AlarmState {
  if (!a) return 'normal'
  if (a.shelved) return 'shelved'
  if (a.active === false) return 'rtn_unack'
  return a.acked ? 'acked' : 'unack'
}
export const STATE_TEXT: Record<AlarmState, string> = {
  normal: 'Normal',
  unack: 'Active · unacked',
  acked: 'Active · acked',
  rtn_unack: 'Gone · unacked',
  shelved: 'Shelved'
}
/** shelving is always time-limited (ISA-18.2): 1 … 480 minutes */
export const SHELVE_MAX_MIN = 480

export type AlarmEvent =
  | { ev: 'alarms'; list: AlarmEntry[] }
  | { ev: 'alarm'; act: 'raise'; code: string; text: string; priority: Priority; time: string }
  | { ev: 'alarm'; act: 'ack'; code: string; time: string; by: string }
  | { ev: 'alarm'; act: 'clear'; code: string; time: string }
  | { ev: 'alarm'; act: 'shelve'; code: string; time: string; by: string; minutes: number; until: number }
  | { ev: 'alarm'; act: 'unshelve'; code: string; time: string; by: string }

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const prio = (v: unknown): v is Priority => v === 1 || v === 2 || v === 3 || v === 4
const entry = (v: unknown): v is AlarmEntry => {
  const a = v as AlarmEntry
  return !!a && str(a.code) && typeof a.text === 'string' && prio(a.priority) && str(a.time) && typeof a.acked === 'boolean'
}

/** a runtime event → an alarm event, or null (not an alarm event, or a malformed one: ignored) */
export function alarmFrom(e: { ev: string; [k: string]: unknown }): AlarmEvent | null {
  if (e.ev === 'alarms') return Array.isArray(e.list) && e.list.every(entry) ? { ev: 'alarms', list: e.list as AlarmEntry[] } : null
  if (e.ev !== 'alarm' || !str(e.code) || !str(e.time)) return null
  if (e.act === 'raise' && typeof e.text === 'string' && prio(e.priority))
    return { ev: 'alarm', act: 'raise', code: e.code, text: e.text, priority: e.priority, time: e.time }
  if (e.act === 'ack' && str(e.by)) return { ev: 'alarm', act: 'ack', code: e.code, time: e.time, by: e.by }
  if (e.act === 'clear') return { ev: 'alarm', act: 'clear', code: e.code, time: e.time }
  if (e.act === 'shelve' && str(e.by) && typeof e.minutes === 'number' && typeof e.until === 'number')
    return { ev: 'alarm', act: 'shelve', code: e.code, time: e.time, by: e.by, minutes: e.minutes, until: e.until }
  if (e.act === 'unshelve' && str(e.by)) return { ev: 'alarm', act: 'unshelve', code: e.code, time: e.time, by: e.by }
  return null
}

/** a line for the event list (what happened, not an alarm) */
export interface EventLine {
  time: string
  text: string
}

/** apply one alarm event: the new list (unsorted) and the event line it writes, if any; ts = wall ms of the event */
export function applyAlarm(list: readonly AlarmEntry[], e: AlarmEvent, ts?: number): { alarms: AlarmEntry[]; line?: EventLine } {
  if (e.ev === 'alarms') return { alarms: [...e.list] }
  const has = list.find((a) => a.code === e.code)
  switch (e.act) {
    case 'raise': {
      // again while still in the list: it is active again, and needs a new ack; a shelved one stays shelved
      const rest = list.filter((a) => a.code !== e.code)
      const first = !rest.some((a) => a.active !== false && !a.shelved)
      const a: AlarmEntry = { code: e.code, text: e.text, priority: e.priority, time: e.time, acked: false, active: true, first_out: first }
      if (ts !== undefined) a.since = ts
      if (has?.shelved) a.shelved = has.shelved
      return { alarms: [...rest, a] }
    }
    case 'shelve':
      if (!has) return { alarms: [...list] }
      return {
        alarms: list.map((a) => (a === has ? { ...a, shelved: { by: e.by, until: e.until } } : a)),
        line: { time: e.time, text: `${e.code} shelved by ${e.by} for ${e.minutes} min` }
      }
    case 'unshelve': {
      if (!has) return { alarms: [...list] }
      const line = { time: e.time, text: e.by === 'expired' ? `${e.code} shelving ended` : `${e.code} unshelved by ${e.by}` }
      if (has.active === false) return { alarms: list.filter((a) => a !== has), line } // gone meanwhile
      const back: AlarmEntry = { ...has, acked: false } // shown again: a new ack
      delete back.shelved
      return { alarms: list.map((a) => (a === has ? back : a)), line }
    }
    case 'ack':
      if (!has) return { alarms: [...list] }
      return {
        alarms: has.active === false ? list.filter((a) => a !== has) : list.map((a) => (a === has ? { ...a, acked: true } : a)),
        line: { time: e.time, text: `${e.code} acknowledged by ${e.by}` }
      }
    case 'clear':
      if (!has) return { alarms: [...list] }
      return {
        alarms: has.acked ? list.filter((a) => a !== has) : list.map((a) => (a === has ? { ...a, active: false } : a)),
        line: { time: e.time, text: `${e.code} cleared` }
      }
  }
}

/** hh:mm:ss of a Date (machine local time) */
export function clockText(d: Date): string {
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}
