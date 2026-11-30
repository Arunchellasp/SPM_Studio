/**
 * Step 38 · N04 I/O: forces and simulated inputs for the stand-ins of the C runtime (mock runtime, browser
 * simulator). The rules and the words are the C runtime's (runtime/src/feat/machine.c OP_FORCE / OP_UNFORCE,
 * comm.c msg_force / audit_line), so a screen sees the same answers from all three:
 *
 *   force   { tag, value, user }  only DI / DO / AI / AO tags, only in Maintenance mode, BOOL ↔ true / false
 *   unforce { tag, user }         · unforce_all { user }
 *   write   { tag, value, user }  on an input = simulate the sensor (simulated card only) — audited too
 *   leaving Maintenance and an Abort end every force (one 'unforce' each, with why)
 *
 * Events: evt 'forces' { list } on connect · evt 'force' { tag, name, value | null, by, time } on every change ·
 * evt 'audit' { time, user, action, tag, kind, value, was, why? } = the line spm_rt writes to logs/audit.log.
 */
import type { CommandResult } from './ipc'

export type IoValue = number | boolean

export interface IoTag {
  name: string
  kind: string
  dtype?: string
}
export interface ForceEntry {
  tag: number
  name: string
  value: IoValue
  by: string
  time: string
}
export type AuditAction = 'force' | 'unforce' | 'simulate' | 'teach' | 'recipe_load'
export interface AuditEntry {
  time: string // "2026-11-30 08:41:07.123"
  user: string
  action: AuditAction
  tag: string
  kind: string
  value: IoValue | Record<string, number | boolean> // step 39: teach → the point's values by axis · step 40: a recipe's values
  was: IoValue | Record<string, number | boolean>
  why?: string
}
export interface IoEvent {
  ev: string
  ts: number
  [key: string]: unknown
}

export const IO_KINDS = ['DI', 'DO', 'AI', 'AO'] as const
export const isIoKind = (k: string): boolean => (IO_KINDS as readonly string[]).includes(k)
export const isBoolKind = (k: string): boolean => k === 'DI' || k === 'DO'
export const isInputKind = (k: string): boolean => k === 'DI' || k === 'AI'

const two = (n: number): string => String(n).padStart(2, '0')
export const clockOf = (d: Date): string => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
export const stampOf = (d: Date): string =>
  `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${clockOf(d)}.${String(d.getMilliseconds()).padStart(3, '0')}`

/** why a force is refused (null = allowed) — word for word the C runtime's answers */
export function forceRefusal(id: number, t: IoTag | undefined, value: unknown, mode: string): CommandResult | null {
  if (!t) return { ok: false, err: 'UNKNOWN_TAG', msg: `no tag ${id} in tags.json` }
  if (!isIoKind(t.kind)) return { ok: false, err: 'NOT_IO', msg: `${t.name} is a ${t.kind} — only DI, DO, AI and AO tags can be forced` }
  if (mode !== 'Maintenance') return { ok: false, err: 'MODE', msg: `forcing only in Maintenance mode (now ${mode})` }
  const wantBool = isBoolKind(t.kind)
  if (wantBool !== (typeof value === 'boolean'))
    return {
      ok: false,
      err: 'VALUE',
      msg: wantBool ? `${t.name} is BOOL: force it to true or false` : `${t.name} is a number: force it to a number`
    }
  if (!wantBool && (typeof value !== 'number' || !Number.isFinite(value))) return { ok: false, err: 'VALUE', msg: `${t.name} is a number: force it to a number` }
  return null
}

/**
 * The forces of one simulated runtime. `tags` = the project's tags by id (index in tags.json);
 * `emit` gets evt 'force' and evt 'audit'; `now` is the clock (tests pass a fixed one).
 */
export class IoBook {
  readonly forces = new Map<number, ForceEntry>()
  /** the audit trail of this run, newest last (the mock prints it; spm_rt appends logs/audit.log) */
  readonly audit: AuditEntry[] = []

  constructor(
    private readonly tags: () => readonly IoTag[],
    private readonly emit: (e: IoEvent) => void,
    private readonly now: () => Date = () => new Date()
  ) {}

  snapshot(): IoEvent {
    return { ev: 'forces', ts: Date.now(), list: [...this.forces.values()] }
  }

  force(tag: unknown, value: unknown, user: unknown, mode: string, current: IoValue | undefined): CommandResult {
    const id = Number.isInteger(tag) ? (tag as number) : -1
    const t = this.tags()[id]
    const no = forceRefusal(id, t, value, mode)
    if (no) return no
    const v = value as IoValue
    const was = this.forces.get(id)?.value ?? current ?? (isBoolKind(t!.kind) ? false : 0)
    const d = this.now()
    const e: ForceEntry = { tag: id, name: t!.name, value: v, by: who(user), time: clockOf(d) }
    this.forces.set(id, e)
    this.emit({ ev: 'force', ts: d.getTime(), ...e })
    this.log(d, { user: who(user), action: 'force', tag: t!.name, kind: t!.kind, value: v, was })
    return { ok: true }
  }

  unforce(tag: unknown, user: unknown, current: IoValue | undefined, why?: string): CommandResult {
    const id = Number.isInteger(tag) ? (tag as number) : -1
    const t = this.tags()[id]
    if (!t) return { ok: false, err: 'UNKNOWN_TAG', msg: `no tag ${String(tag)} in tags.json` }
    const f = this.forces.get(id)
    if (!f) return { ok: false, err: 'NOT_FORCED', msg: `${t.name} is not forced` }
    this.forces.delete(id)
    const d = this.now()
    this.emit({ ev: 'force', ts: d.getTime(), tag: id, name: t.name, value: null, by: who(user), time: clockOf(d) })
    this.log(d, {
      user: who(user),
      action: 'unforce',
      tag: t.name,
      kind: t.kind,
      value: current ?? (isBoolKind(t.kind) ? false : 0),
      was: f.value,
      ...(why ? { why } : {})
    })
    return { ok: true }
  }

  /** every force ends (unforce_all, leaving Maintenance, Abort) */
  unforceAll(user: unknown, current: (id: number) => IoValue | undefined, why?: string): CommandResult {
    for (const id of [...this.forces.keys()]) this.unforce(id, user, current(id), why)
    return { ok: true }
  }

  /** a simulated sensor value (cmd write on an input): not a force, but audited */
  simulated(tag: number, value: IoValue, was: IoValue, user: unknown): void {
    const t = this.tags()[tag]
    if (t) this.log(this.now(), { user: who(user), action: 'simulate', tag: t.name, kind: t.kind, value, was })
  }

  /** the values a screen sees: forced ones replace the rest (what the card outputs / the program reads) */
  apply(values: Record<string, IoValue | string>): Record<string, IoValue | string> {
    if (!this.forces.size) return values
    const out = { ...values }
    for (const [id, f] of this.forces) out[String(id)] = f.value
    return out
  }

  private log(d: Date, a: Omit<AuditEntry, 'time'>): void {
    const line: AuditEntry = { time: stampOf(d), ...a }
    this.audit.push(line)
    this.emit({ ev: 'audit', ts: d.getTime(), ...line })
  }
}

const who = (u: unknown): string => (typeof u === 'string' && u ? u : 'unknown user')
