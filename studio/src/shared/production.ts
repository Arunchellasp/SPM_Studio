/**
 * Step 43 · N09 Data (Improved design › N09 'Production, OEE and traceability (one screen, filter once)').
 * One copy of the rules for main (DuckDB worker), the screen and the browser simulator:
 *   config    config.json "production" (spm_rt writes production.db with it; ideal cycle and shifts are read here)
 *   windows   the filter: this shift, the shift before, today, yesterday, the last 7 days — local time
 *   OEE       Availability = run time / planned time · Performance = ideal cycle × parts / run time ·
 *             Quality = good / parts · OEE = A × P × Q. Planned time = the time spm_rt was running (states not OFF):
 *             a machine that was switched off was not planned to produce.
 *   losses    every minute that was planned but not run, by its reason (the first alarm active when the machine left
 *             EXECUTE, else the state), plus the minutes lost to slow cycles and to NG parts
 *   widgets   the dashboard builder: source · function · column · group · chart, saved as JSON; widgetSql() is what the
 *             DuckDB worker runs, evalWidget() the same in plain TypeScript (the browser simulator; the tests compare them)
 */

export interface ShiftDef {
  name: string
  /** "06:00" */
  start: string
}
export interface ProdConfig {
  enabled: boolean
  /** relative to the project folder */
  db: string
  partFlow: string
  ngTag: string
  record: string[]
  /** null = not set: no Performance, no OEE */
  idealCycleMs: number | null
  shifts: ShiftDef[]
}
export const DEFAULT_SHIFTS: ShiftDef[] = [
  { name: 'A', start: '06:00' },
  { name: 'B', start: '14:00' },
  { name: 'C', start: '22:00' }
]
/** config.json → the production settings (defaults as spm_rt's) */
export function prodConfigOf(config: unknown): ProdConfig {
  const p = (config && typeof config === 'object' ? (config as Record<string, unknown>).production : undefined) as
    Record<string, unknown> | undefined
  const str = (k: string, d: string): string => (p && typeof p[k] === 'string' && p[k] ? (p[k] as string) : d)
  const shifts = Array.isArray(p?.shifts) && p!.shifts.length ? (p!.shifts as ShiftDef[]) : DEFAULT_SHIFTS
  return {
    enabled: p?.enabled !== false,
    db: str('db', 'data/production.db'),
    partFlow: str('part_flow', ''),
    ngTag: str('ng_tag', ''),
    record: Array.isArray(p?.record) ? (p!.record as string[]) : [],
    idealCycleMs: typeof p?.ideal_cycle_ms === 'number' ? (p.ideal_cycle_ms as number) : null,
    shifts
  }
}

// ------------------------------------------------------------------ rows of production.db
export type PartResult = 'OK' | 'NG'
export interface PartRow {
  id: number
  ts: number
  flow: string
  result: PartResult
  cycle_ms: number
  recipe: string
  operator: string
  /** JSON text in the file: the traceability values of config "record" */
  data: string
}
export interface StateRow {
  ts: number
  state: string
  by: string
}
export interface AlarmRow {
  ts: number
  act: string
  code: string
  text: string
  priority: number
  by: string
}
export interface ProdData {
  parts: PartRow[]
  /** sorted by ts; the last one before the window's start is included (the state at the start) */
  states: StateRow[]
  alarms: AlarmRow[]
}

// ------------------------------------------------------------------ time windows (local time)
const DAY = 86_400_000
const minOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number)
  return h! * 60 + m!
}
const midnight = (ms: number): number => {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
const at = (day0: number, min: number): number => {
  const d = new Date(day0)
  d.setHours(0, min, 0, 0)
  return d.getTime()
}
const hhmm = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export interface Window {
  key: string
  label: string
  from: number
  /** may be in the future (the current shift): everything is counted up to now */
  to: number
}
/** the shift a moment belongs to, with its start and end */
export function shiftAt(shifts: readonly ShiftDef[], ms: number): { shift: ShiftDef; from: number; to: number } {
  const sorted = [...shifts].sort((a, b) => minOf(a.start) - minOf(b.start))
  const d0 = midnight(ms)
  // the starts of yesterday, today and tomorrow, in order (via local midnights: correct across a DST change too)
  const all = [-1, 0, 1]
    .flatMap((k) => {
      const day = midnight(d0 + k * DAY + DAY / 2)
      return sorted.map((s) => ({ s, t: at(day, minOf(s.start)) }))
    })
    .sort((a, b) => a.t - b.t)
  let i = all.length - 1
  while (i > 0 && all[i]!.t > ms) i--
  return { shift: all[i]!.s, from: all[i]!.t, to: all[i + 1]!.t }
}
export function windowsOf(shifts: readonly ShiftDef[], now: number): Window[] {
  const cur = shiftAt(shifts, now)
  const prev = shiftAt(shifts, cur.from - 1)
  const today = midnight(now)
  const dayWord = (ms: number): string =>
    midnight(ms) === today ? 'today' : midnight(ms) === midnight(today - 1) ? 'yesterday' : new Date(ms).toLocaleDateString('en-GB')
  return [
    {
      key: 'shift',
      label: `Shift ${cur.shift.name} · ${dayWord(cur.from)} ${hhmm(cur.from)} – ${hhmm(cur.to)}`,
      from: cur.from,
      to: cur.to
    },
    {
      key: 'prev',
      label: `Shift ${prev.shift.name} · ${dayWord(prev.from)} ${hhmm(prev.from)} – ${hhmm(prev.to)}`,
      from: prev.from,
      to: prev.to
    },
    { key: 'today', label: 'Today', from: today, to: midnight(today + DAY + DAY / 2) },
    { key: 'yesterday', label: 'Yesterday', from: midnight(today - DAY / 2), to: today },
    { key: 'week', label: 'Last 7 days', from: midnight(today - 6 * DAY + DAY / 2), to: midnight(today + DAY + DAY / 2) }
  ]
}

// ------------------------------------------------------------------ states → spans
export interface Span {
  state: string
  from: number
  to: number
}
/** the machine's states inside [from, min(to, now)); before the first row, and when nothing is known: OFF */
export function spansOf(states: readonly StateRow[], from: number, to: number, now: number): Span[] {
  const end = Math.min(to, now)
  if (end <= from) return []
  const out: Span[] = []
  let cur = 'OFF'
  let t = from
  for (const s of states) {
    if (s.ts <= from) {
      cur = s.state
      continue
    }
    if (s.ts >= end) break
    if (s.ts > t) out.push({ state: cur, from: t, to: s.ts })
    cur = s.state
    t = s.ts
  }
  out.push({ state: cur, from: t, to: end })
  return out.filter((x) => x.to > x.from)
}

// ------------------------------------------------------------------ OEE
export interface Oee {
  plannedMs: number
  runMs: number
  total: number
  good: number
  /** 0 … 1; null = cannot be said (nothing planned / no ideal cycle / no parts) */
  availability: number | null
  performance: number | null
  quality: number | null
  oee: number | null
}
export function oeeOf(plannedMs: number, runMs: number, total: number, good: number, idealMs: number | null): Oee {
  const availability = plannedMs > 0 ? runMs / plannedMs : null
  const performance = idealMs && runMs > 0 ? (idealMs * total) / runMs : null
  const quality = total > 0 ? good / total : null
  const oee = availability !== null && performance !== null && quality !== null ? availability * performance * quality : null
  return { plannedMs, runMs, total, good, availability, performance, quality, oee }
}

const STATE_REASON: Record<string, string> = {
  STOPPED: 'Stopped',
  IDLE: 'Idle (not started)',
  HELD: 'Held',
  SUSPENDED: 'Suspended (waiting)',
  ABORTED: 'Aborted',
  COMPLETE: 'Complete'
}
export const reasonOfState = (s: string): string => STATE_REASON[s] ?? 'Starting / stopping'

/** the alarm that was the first one active at a moment (raised, not cleared yet), or null */
export function firstActive(alarms: readonly AlarmRow[], ms: number): AlarmRow | null {
  const on = new Map<string, AlarmRow>()
  for (const a of alarms) {
    if (a.ts > ms) break
    if (a.act === 'raise') on.set(a.code, a)
    else if (a.act === 'clear') on.delete(a.code)
  }
  let first: AlarmRow | null = null
  for (const a of on.values()) if (!first || a.ts < first.ts) first = a
  return first
}

export interface Loss {
  reason: string
  minutes: number
}
/** the design's 'Losses (minutes)': downtime by reason, slow cycles, NG parts — the biggest first */
export function lossesOf(spans: readonly Span[], alarms: readonly AlarmRow[], o: Oee, idealMs: number | null): Loss[] {
  const m = new Map<string, number>()
  const add = (r: string, ms: number): void => {
    if (ms > 0) m.set(r, (m.get(r) ?? 0) + ms)
  }
  for (const s of spans) {
    if (s.state === 'EXECUTE' || s.state === 'OFF') continue
    const a = firstActive(alarms, s.from)
    add(a ? `${a.code} ${a.text}` : reasonOfState(s.state), s.to - s.from)
  }
  if (idealMs) {
    add('Slow cycles', o.runMs - idealMs * o.total)
    add('NG parts', idealMs * (o.total - o.good))
  }
  return [...m.entries()]
    .map(([reason, ms]) => ({ reason, minutes: Math.round(ms / 6000) / 10 }))
    .sort((a, b) => b.minutes - a.minutes || a.reason.localeCompare(b.reason))
}

// ------------------------------------------------------------------ the report of a window
export interface HourRow {
  /** local hour start, ms */
  hour: number
  label: string
  count: number
  ng: number
  /** parts the ideal cycle makes in that hour (of the window), null without an ideal cycle */
  target: number | null
}
export interface Report {
  window: Window
  recipe: string
  now: number
  oee: Oee
  avgCycleMs: number | null
  perHour: HourRow[]
  losses: Loss[]
  /** newest first, at most PARTS_MAX */
  parts: PartRow[]
  recipes: string[]
  /** alarms raised in the window */
  alarms: AlarmRow[]
  spans: Span[]
}
export const PARTS_MAX = 500
/** the Excel report keeps every part of the window (a shift at 0.5 s is 57 600 parts; a sheet holds 1 048 576 rows) */
export const EXPORT_PARTS_MAX = 200_000

export function hourLabel(ms: number): string {
  return `${String(new Date(ms).getHours()).padStart(2, '0')}:00`
}
const hourOf = (ms: number): number => {
  const d = new Date(ms)
  d.setMinutes(0, 0, 0)
  return d.getTime()
}
/** the hours of a window up to now (local), each with its part count and target */
export function hoursOf(
  win: Window,
  now: number,
  counts: ReadonlyMap<number, { count: number; ng: number }>,
  idealMs: number | null,
  spans: readonly Span[] = []
): HourRow[] {
  const end = Math.min(win.to, now)
  const out: HourRow[] = []
  for (let h = hourOf(win.from); h < end; h = hourOf(h + 3_900_000)) {
    // the target counts only planned time (not OFF) in this hour: a machine that was switched off has no target
    const [a, b] = [Math.max(h, win.from), Math.min(h + 3_600_000, end)]
    const planned = spans.filter((x) => x.state !== 'OFF').reduce((t, x) => t + Math.max(0, Math.min(b, x.to) - Math.max(a, x.from)), 0)
    const c = counts.get(h) ?? { count: 0, ng: 0 }
    out.push({ hour: h, label: hourLabel(h), count: c.count, ng: c.ng, target: idealMs ? Math.floor(planned / idealMs) : null })
  }
  return out
}

/** the report in plain TypeScript (the reference; main computes the part sums with DuckDB and must say the same) */
export function buildReport(d: ProdData, win: Window, now: number, idealMs: number | null, recipe = ''): Report {
  const end = Math.min(win.to, now)
  const all = d.parts.filter((p) => p.ts >= win.from && p.ts < end)
  const parts = recipe ? all.filter((p) => p.recipe === recipe) : all
  const spans = spansOf(d.states, win.from, win.to, now)
  const planned = spans.filter((s) => s.state !== 'OFF').reduce((a, s) => a + s.to - s.from, 0)
  const run = spans.filter((s) => s.state === 'EXECUTE').reduce((a, s) => a + s.to - s.from, 0)
  const good = parts.filter((p) => p.result === 'OK').length
  const oee = oeeOf(planned, run, parts.length, good, idealMs)
  const counts = new Map<number, { count: number; ng: number }>()
  for (const p of parts) {
    const h = hourOf(p.ts)
    const c = counts.get(h) ?? { count: 0, ng: 0 }
    c.count++
    if (p.result === 'NG') c.ng++
    counts.set(h, c)
  }
  return {
    window: win,
    recipe,
    now,
    oee,
    avgCycleMs: parts.length ? parts.reduce((a, p) => a + p.cycle_ms, 0) / parts.length : null,
    perHour: hoursOf(win, now, counts, idealMs, spans),
    losses: lossesOf(spans, d.alarms, oee, idealMs),
    parts: [...parts].sort((a, b) => b.ts - a.ts || b.id - a.id).slice(0, PARTS_MAX),
    recipes: [...new Set(all.map((p) => p.recipe).filter(Boolean))].sort(),
    alarms: d.alarms.filter((a) => a.act === 'raise' && a.ts >= win.from && a.ts < end),
    spans
  }
}

// ------------------------------------------------------------------ texts
export const pct = (x: number | null): string => (x === null ? '—' : `${(x * 100).toFixed(1)} %`)
export const pcs = (n: number): string => `${n.toLocaleString('en-US').replace(/,/g, ' ')} pcs`
export const secs = (ms: number | null): string => (ms === null ? '—' : `${(ms / 1000).toFixed(2)} s`)

// ------------------------------------------------------------------ the dashboard builder
export type WidgetSource = 'parts' | 'states' | 'alarms'
export type WidgetFn = 'count' | 'sum' | 'avg' | 'min' | 'max'
export type WidgetGroup = 'hour' | 'day' | 'shift' | 'recipe' | 'result' | 'operator' | 'flow' | 'state' | 'code' | 'priority'
export type WidgetChart = 'bar' | 'line' | 'pie' | 'table'
export interface WidgetSpec {
  id: string
  title: string
  source: WidgetSource
  fn: WidgetFn
  /** the column fn works on; none for count */
  column?: string
  group: WidgetGroup
  chart: WidgetChart
}
export interface Dashboard {
  schema: 'spm.dashboards/1'
  widgets: WidgetSpec[]
}
/** what each source offers (the builder's lists; widgetSql refuses anything else) */
export const SOURCES: Record<WidgetSource, { label: string; columns: Record<string, string>; groups: WidgetGroup[] }> = {
  parts: {
    label: 'Parts',
    columns: { cycle_ms: 'Cycle time (ms)' },
    groups: ['hour', 'day', 'shift', 'recipe', 'result', 'operator', 'flow']
  },
  states: { label: 'Machine states', columns: { minutes: 'Time (min)' }, groups: ['state', 'hour', 'day', 'shift'] },
  alarms: { label: 'Alarms raised', columns: { priority: 'Priority' }, groups: ['code', 'priority', 'hour', 'day', 'shift'] }
}
export const GROUP_LABEL: Record<WidgetGroup, string> = {
  hour: 'Hour',
  day: 'Day',
  shift: 'Shift',
  recipe: 'Recipe',
  result: 'Result',
  operator: 'Operator',
  flow: 'Flow',
  state: 'State',
  code: 'Alarm',
  priority: 'Priority'
}
export const FN_LABEL: Record<WidgetFn, string> = { count: 'Count', sum: 'Sum', avg: 'Average', min: 'Minimum', max: 'Maximum' }

/** why a widget cannot be built, or '' */
export function widgetProblem(w: WidgetSpec): string {
  const s = SOURCES[w.source]
  if (!s) return 'Pick a source'
  if (!w.title.trim()) return 'Give the widget a title'
  if (w.fn !== 'count' && (!w.column || !(w.column in s.columns))) return `${FN_LABEL[w.fn] ?? w.fn} of which column?`
  if (!s.groups.includes(w.group)) return `${s.label} cannot be grouped by ${GROUP_LABEL[w.group] ?? w.group}`
  if (!['bar', 'line', 'pie', 'table'].includes(w.chart)) return 'Pick a chart'
  return ''
}

export interface WidgetRow {
  /** the group's key: a time (ms) for hour / day, else a text */
  key: string | number
  label: string
  value: number
}

/** local minute of the day → the shift's name */
export function shiftName(shifts: readonly ShiftDef[], ms: number): string {
  return shiftAt(shifts, ms).shift.name
}

/**
 * The SQL DuckDB runs for a widget, over the tables the worker loads (parts, states with spans, alarms). Only names from
 * SOURCES go into the text; the window and the local-time offset are parameters.
 */
export function widgetSql(w: WidgetSpec, shifts: readonly ShiftDef[]): string {
  const p = widgetProblem(w)
  if (p) throw new Error(p)
  const local = '(ts + $off)'
  const shiftCase = (() => {
    const sorted = [...shifts].sort((a, b) => minOf(a.start) - minOf(b.start))
    const m = `((${local} % 86400000) / 60000)`
    // before the first start of the day: the last shift (it began the day before)
    const parts = sorted.map(
      (s, i) =>
        `WHEN ${m} >= ${minOf(s.start)}${sorted[i + 1] ? ` AND ${m} < ${minOf(sorted[i + 1]!.start)}` : ''} THEN '${s.name.replace(/'/g, "''")}'`
    )
    return `CASE ${parts.join(' ')} ELSE '${sorted[sorted.length - 1]!.name.replace(/'/g, "''")}' END`
  })()
  const groupExpr: Record<WidgetGroup, string> = {
    hour: `(${local} // 3600000) * 3600000 - $off`,
    day: `(${local} // 86400000) * 86400000 - $off`,
    shift: shiftCase,
    recipe: `recipe`,
    result: `result`,
    operator: `operator`,
    flow: `flow`,
    state: `state`,
    code: `code`,
    priority: `CAST(priority AS VARCHAR)`
  }
  const table = w.source === 'parts' ? 'parts' : w.source === 'states' ? 'spans' : 'alarms'
  const value = w.fn === 'count' ? 'count(*)' : `${w.fn}(${w.column})`
  const where = w.source === 'alarms' ? `act = 'raise' AND ts >= $from AND ts < $to` : `ts >= $from AND ts < $to`
  return `SELECT ${groupExpr[w.group]} AS k, CAST(${value} AS DOUBLE) AS v FROM ${table} WHERE ${where} GROUP BY k ORDER BY k`
}

/** the same in TypeScript: rows of the window, grouped and folded (browser simulator; the tests hold DuckDB to it) */
export function evalWidget(w: WidgetSpec, d: ProdData, win: Window, now: number, shifts: readonly ShiftDef[]): WidgetRow[] {
  const p = widgetProblem(w)
  if (p) throw new Error(p)
  const end = Math.min(win.to, now)
  type R = { ts: number; [k: string]: unknown }
  let rows: R[]
  if (w.source === 'parts') rows = d.parts.filter((x) => x.ts >= win.from && x.ts < end) as unknown as R[]
  else if (w.source === 'alarms') rows = d.alarms.filter((x) => x.act === 'raise' && x.ts >= win.from && x.ts < end) as unknown as R[]
  else rows = spansOf(d.states, win.from, win.to, now).map((s) => ({ ts: s.from, state: s.state, minutes: (s.to - s.from) / 60000 }))
  const keyOf = (r: R): string | number => {
    if (w.group === 'hour') return hourOf(r.ts)
    if (w.group === 'day') return midnight(r.ts)
    if (w.group === 'shift') return shiftName(shifts, r.ts)
    return String(r[w.group])
  }
  const groups = new Map<string | number, number[]>()
  for (const r of rows) {
    const k = keyOf(r)
    const g = groups.get(k)
    const x = w.fn === 'count' ? 1 : Number(r[w.column!])
    if (g) g.push(x)
    else groups.set(k, [x])
  }
  const fold = (xs: number[]): number =>
    w.fn === 'count' || w.fn === 'sum'
      ? xs.reduce((a, b) => a + b, 0)
      : w.fn === 'avg'
        ? xs.reduce((a, b) => a + b, 0) / xs.length
        : w.fn === 'min'
          ? xs.reduce((a, b) => Math.min(a, b), Infinity)
          : xs.reduce((a, b) => Math.max(a, b), -Infinity)
  return [...groups.entries()]
    .sort(([a], [b]) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))))
    .map(([key, xs]) => ({ key, label: rowLabel(w.group, key), value: fold(xs) }))
}
export function rowLabel(g: WidgetGroup, key: string | number): string {
  if (g === 'hour' && typeof key === 'number') return hourLabel(key)
  if (g === 'day' && typeof key === 'number') return new Date(key).toLocaleDateString('en-GB')
  if (g === 'shift') return `Shift ${key}`
  if (g === 'priority') return `P${key}`
  return String(key) || '—'
}

// ------------------------------------------------------------------ the browser simulator's history
/**
 * A day of a SimCard machine for the browser simulator (and the tests): the states with two stops (an alarm and a tray
 * change), a part every ~1.95 s while in EXECUTE, about 1 % NG, a recipe change at noon. Deterministic: the same `now`
 * gives the same rows. spm_rt writes the real thing (production.db).
 */
export function simProduction(now: number, hours = 26): ProdData {
  let seed = 4242
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  const start = now - hours * 3_600_000
  const parts: PartRow[] = []
  const states: StateRow[] = [{ ts: start, state: 'STOPPED', by: '' }]
  const alarms: AlarmRow[] = []
  let t = start + 5 * 60_000
  let id = 1
  while (t < now) {
    states.push({ ts: t, state: 'IDLE', by: '' }, { ts: t + 2000, state: 'EXECUTE', by: '' })
    t += 2000
    const runFor = (30 + rnd() * 90) * 60_000
    const stopAt = Math.min(t + runFor, now)
    while (t < stopAt) {
      const cyc = 1900 + rnd() * 120 + (rnd() < 0.03 ? 800 : 0)
      t += cyc
      if (t >= stopAt) break
      const d = new Date(t)
      parts.push({
        id: id++,
        ts: Math.round(t),
        flow: 'S1_Main',
        result: rnd() < 0.012 ? 'NG' : 'OK',
        cycle_ms: Math.round(cyc * 10) / 10,
        recipe: d.getHours() < 12 ? 'A-12 v2' : 'B-04 v1',
        operator: d.getHours() >= 6 && d.getHours() < 14 ? 'A. Engineer' : 'B. Operator',
        data: JSON.stringify({ AI_Sealer_Temp: Math.round((180 + rnd() * 4) * 10) / 10, AO_Dispense_Pressure: 2.5, RP_SealTime: 1200 })
      })
    }
    if (t >= now) break
    if (rnd() < 0.5) {
      alarms.push({
        ts: Math.round(t),
        act: 'raise',
        code: 'E1202',
        text: 'Plasma ready signal lost during cleaning (station 2)',
        priority: 1,
        by: ''
      })
      states.push({ ts: Math.round(t) + 5, state: 'ABORTED', by: '' })
      const down = (4 + rnd() * 10) * 60_000
      alarms.push({ ts: Math.round(t + down - 30_000), act: 'clear', code: 'E1202', text: '', priority: 1, by: '' })
      states.push({ ts: Math.round(t + down), state: 'STOPPED', by: '' })
      t += down
    } else {
      states.push({ ts: Math.round(t), state: 'HELD', by: 'B. Operator' })
      t += (2 + rnd() * 6) * 60_000 // tray change
      states.push({ ts: Math.round(t), state: 'STOPPED', by: '' })
    }
    t += 60_000
  }
  return { parts, states: states.map((s) => ({ ...s, ts: Math.round(s.ts) })).filter((s) => s.ts <= now), alarms }
}
