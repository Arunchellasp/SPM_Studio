/**
 * Step 33 · the alarm list of the stand-ins for the C runtime (mock runtime, browser simulator):
 * raise / ack / clear, each sent as evt 'alarm'; snapshot() is what a new connection gets.
 * Step 41 · shelve / unshelve (time-limited, tick() ends a shelf), first out, since, the SimCard flood test —
 * the checks and words of spm_rt (machine.c OP_SHELVE / OP_UNSHELVE / OP_ALARM_FLOOD, OP_ACK).
 */
import { applyAlarm, clockText, SHELVE_MAX_MIN, type AlarmEntry, type AlarmEvent, type Priority } from './alarms'

/** the alarms the demo machine knows (texts as in the Improved design, N01) */
export const DEMO_ALARMS: Record<string, { text: string; priority: Priority }> = {
  E1202: { text: 'Plasma ready signal lost during cleaning (station 2)', priority: 1 },
  W0310: { text: 'Glue level below 20 % (station 3)', priority: 3 }
}
/** step 41: the flood test alarms F0001 … F0060 (as spm_rt's flood_def) */
export const FLOOD_MAX = 60
export const floodCode = (i: number): string => `F${String(i + 1).padStart(4, '0')}`
const floodDef = (code: string): { text: string; priority: Priority } | undefined => {
  const m = /^F(\d{4})$/.exec(code)
  const n = m ? Number(m[1]) : 0
  if (n < 1 || n > FLOOD_MAX) return undefined
  return { text: `Flood test alarm ${n} of the SimCard (station ${((n - 1) % 4) + 1})`, priority: (((n - 1) % 4) + 1) as Priority }
}
/** the flood's conditions go after 60 s; the acks stay to be done */
export const FLOOD_CLEAR_MS = 60_000

export type AckReply = { ok: true } | { ok: false; err: string; msg: string }

export class AlarmBook {
  list: AlarmEntry[]
  private floodUntil = 0
  private floodN = 0

  constructor(
    private readonly emit: (e: AlarmEvent) => void,
    start: AlarmEntry[] = [],
    private readonly now: () => Date = () => new Date()
  ) {
    this.list = start
  }

  snapshot(): AlarmEvent {
    return { ev: 'alarms', list: this.list }
  }

  has(code: string): boolean {
    return this.list.some((a) => a.code === code && a.active !== false)
  }

  raise(code: string): void {
    const d = DEMO_ALARMS[code] ?? floodDef(code)
    if (!d) throw new Error(`no alarm ${code}`)
    this.apply({ ev: 'alarm', act: 'raise', code, text: d.text, priority: d.priority, time: clockText(this.now()) })
  }

  clear(code: string): void {
    if (this.list.some((a) => a.code === code)) this.apply({ ev: 'alarm', act: 'clear', code, time: clockText(this.now()) })
  }

  ack(code: unknown, user: unknown): AckReply {
    const a = this.list.find((x) => x.code === code)
    if (!a) return { ok: false, err: 'ALARM', msg: `no alarm ${String(code)} in the list` }
    if (a.shelved) return { ok: false, err: 'ALARM', msg: `${a.code} is shelved — unshelve it first` }
    if (a.acked) return { ok: false, err: 'ALARM', msg: `${a.code} is already acknowledged` }
    this.apply({ ev: 'alarm', act: 'ack', code: a.code, time: clockText(this.now()), by: who(user) })
    return { ok: true }
  }

  /** step 41: shelve for 1 … 480 whole minutes */
  shelve(code: unknown, minutes: unknown, user: unknown): AckReply {
    if (typeof minutes !== 'number') return { ok: false, err: 'VALUE', msg: 'minutes must be a number' }
    const a = this.list.find((x) => x.code === code)
    if (!a) return { ok: false, err: 'ALARM', msg: `no alarm ${String(code)} in the list` }
    if (a.shelved) return { ok: false, err: 'ALARM', msg: `${a.code} is shelved already (by ${a.shelved.by})` }
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > SHELVE_MAX_MIN)
      return { ok: false, err: 'VALUE', msg: `shelve for 1 … ${SHELVE_MAX_MIN} whole minutes (${SHELVE_MAX_MIN / 60} h at most)` }
    const d = this.now()
    this.apply({
      ev: 'alarm',
      act: 'shelve',
      code: a.code,
      time: clockText(d),
      by: who(user),
      minutes,
      until: d.getTime() + minutes * 60_000
    })
    return { ok: true }
  }

  unshelve(code: unknown, user: unknown): AckReply {
    const a = this.list.find((x) => x.code === code)
    if (!a) return { ok: false, err: 'ALARM', msg: `no alarm ${String(code)} in the list` }
    if (!a.shelved) return { ok: false, err: 'ALARM', msg: `${a.code} is not shelved` }
    this.apply({ ev: 'alarm', act: 'unshelve', code: a.code, time: clockText(this.now()), by: who(user) })
    return { ok: true }
  }

  /** step 41: the SimCard flood test — count alarms at once, their conditions go after 60 s */
  flood(count: unknown, sim: boolean): AckReply {
    if (typeof count !== 'number') return { ok: false, err: 'VALUE', msg: 'count must be a number' }
    if (!sim) return { ok: false, err: 'SIM_ONLY', msg: 'the alarm flood test runs on the SimCard only' }
    if (!Number.isInteger(count) || count < 1 || count > FLOOD_MAX)
      return { ok: false, err: 'VALUE', msg: `a flood of 1 … ${FLOOD_MAX} alarms` }
    for (let i = 0; i < count; i++) this.raise(floodCode(i))
    this.floodN = Math.max(this.floodN, count)
    this.floodUntil = this.now().getTime() + FLOOD_CLEAR_MS
    return { ok: true }
  }

  /** as the RT cycle: a shelf whose time is up ends; the flood's conditions go */
  tick(): void {
    const t = this.now().getTime()
    const up = this.list.find((a) => a.shelved && t >= a.shelved.until)
    if (up) this.apply({ ev: 'alarm', act: 'unshelve', code: up.code, time: clockText(this.now()), by: 'expired' })
    if (this.floodUntil && t >= this.floodUntil) {
      for (let i = 0; i < this.floodN; i++) this.clear(floodCode(i))
      this.floodUntil = 0
      this.floodN = 0
    }
  }

  private apply(e: AlarmEvent): void {
    this.list = applyAlarm(this.list, e, this.now().getTime()).alarms // the runtime keeps its list by the same rule as the screens
    this.emit(e)
  }
}
const who = (u: unknown): string => (typeof u === 'string' && u ? u : 'unknown user')
