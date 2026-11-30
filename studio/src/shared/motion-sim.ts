/**
 * Step 39 · N05 Motion: axes and taught points for the stand-ins of the C runtime (mock runtime, browser
 * simulator). The rules, their order and their words are the C runtime's (runtime/src/feat/motion.c motion_cmd,
 * comm.c msg_decode / msg_axes / msg_points / msg_teach), so the N05 screen gets the same answers from all three:
 *
 *   jog        { tag, dir: ±1, speed, step }  step 0 = continuous, hold-to-run: the studio repeats it every 100 ms,
 *                                              the axis stops 300 ms after the last one; toward the soft limit
 *   halt       { tag }                       always (any mode): the jog button let go
 *   home       { tag }                       neg_limit → soft_min · pos_limit → soft_max · index / none → where it is
 *   power      { tag, on }                   Enable / disable
 *   axis_reset { tag }                       ErrorStop → Standstill
 *   move       { tag, target, speed }        only when homed, inside the soft limits
 *   move_point { tag: point, speed }         every axis of the point (each at the same speed, not interpolated)
 *   teach      { tag: point, user }          the axes' positions → the point: evt teach + evt audit (who, when, Δ)
 *   all but halt: only in Manual mode, never while the program runs (EXECUTE); speed 0 < v ≤ vmax of the axis
 *
 * Events: evt axes { list } on connect and when an axis changes · evt points { list } on connect ·
 * evt teach { point } after a teach · evt audit { time, user, action: 'teach', tag, kind: 'POINT', value, was }.
 */
import type { CommandResult } from './ipc'
import { stampOf } from './io-sim'

/** PLCopen axis states (MC_ReadStatus), the names spm_rt sends */
export const AX_STATES = ['Disabled', 'Standstill', 'Homing', 'DiscreteMotion', 'ContinuousMotion', 'Stopping', 'ErrorStop'] as const
export type AxState = (typeof AX_STATES)[number]
/** hold-to-run: the studio repeats a continuous jog every JOG_REPEAT_MS; the runtime stops JOG_DEADMAN_MS after the last */
export const JOG_REPEAT_MS = 100
export const JOG_DEADMAN_MS = 300
/** the jog modes of the design: Continuous (hold-to-run) or one step of a fixed distance; the pad starts at Step 0.1, 10 units/s */
export const JOG_STEPS = [0.01, 0.1, 1, 10] as const
export const JOG_DEFAULT = { step: 0.1, speed: 10 } as const
/** homing runs at 20 % of vmax */
export const HOME_SPEED = 0.2

export interface AxisView {
  tag: number
  name: string
  state: AxState
  pos: number
  vel: number
  target: number
  homed: boolean
  vmax: number
  soft_min: number
  soft_max: number
  err: string
}
export interface PointHist {
  values: Record<string, number>
  by: string
  at: string
}
export interface PointView {
  tag: number
  name: string
  values: Record<string, number>
  teach: boolean
  by: string | null
  at: string | null
  history: PointHist[]
}
/** what the book needs of a tag (tags.json) */
export interface MoTag {
  name: string
  kind: string
  vmax?: number
  soft_min?: number
  soft_max?: number
  home?: string
  axes?: string[]
  values?: number[]
  teach?: boolean
}
export interface MoEvent {
  ev: string
  ts: number
  [key: string]: unknown
}

/** printf %g: 6 significant digits, no trailing zeros (the C runtime's numbers in messages) */
export function g(v: number): string {
  if (!Number.isFinite(v)) return String(v)
  if (v === 0) return '0'
  const e = Math.floor(Math.log10(Math.abs(v)))
  if (e < -4 || e >= 6) {
    const [m, x] = v.toExponential(5).split('e')
    const mm = m!.includes('.') ? m!.replace(/0+$/, '').replace(/\.$/, '') : m!
    const xx = Number(x)
    return `${mm}e${xx < 0 ? '-' : '+'}${String(Math.abs(xx)).padStart(2, '0')}`
  }
  return String(Number(v.toPrecision(6)))
}
/** rounded to 0.001 (a step target, a taught value) — as rnd3 in motion.c */
export const rnd3 = (v: number): number => Math.trunc(v * 1000 + (v < 0 ? -0.5 : 0.5)) / 1000
const f32 = Math.fround

const ACTION: Record<string, string> = {
  jog: 'jogging',
  home: 'homing',
  power: 'enable / disable',
  axis_reset: 'reset error',
  move: 'moving to a target',
  move_point: 'moving to a target',
  teach: 'teaching'
}
export const MOTION_OPS = ['jog', 'halt', 'home', 'power', 'axis_reset', 'move', 'move_point', 'teach'] as const
export const isMotionOp = (op: string): boolean => (MOTION_OPS as readonly string[]).includes(op)

interface Ax {
  tag: number
  name: string
  def: Required<Pick<MoTag, 'vmax' | 'soft_min' | 'soft_max'>> & { home: string }
  state: AxState
  homed: boolean
  manual: boolean
  jogUntil: number // ms of the book's clock; 0 = no jog
  err: string
  // the card's axis (SimCard: constant speed)
  pos: number
  target: number
  vel: number
  moving: boolean
}
interface Pt {
  tag: number
  name: string
  axes: number[] // tag ids
  values: number[]
  teach: boolean
  by: string | null
  at: string | null
  history: PointHist[]
}
const refuse = (err: string, msg: string): CommandResult => ({ ok: false, err, msg })
const ok: CommandResult = { ok: true }
const who = (u: unknown): string => (typeof u === 'string' && u ? u : 'unknown user')
const limits = (a: Ax): boolean => a.def.soft_min < a.def.soft_max
const outside = (a: Ax, v: number): boolean => limits(a) && (v < a.def.soft_min || v > a.def.soft_max)
const isInt32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647
const shown = (v: unknown): string => (v === undefined ? 'undefined' : typeof v === 'string' ? v : JSON.stringify(v))

/**
 * The axes and points of one simulated runtime: `tags` = the project's tags by id; `emit` gets evt axes / teach /
 * audit; `now` is the clock for who / when (tests pass a fixed one). Call tick(ms) as the cycle runs.
 */
export class MotionBook {
  private axes: Ax[] = []
  private points = new Map<number, Pt>()
  private t = 0 // the book's clock, ms
  private lastAxes = ''

  constructor(
    private readonly tags: () => readonly MoTag[],
    private readonly emit: (e: MoEvent) => void,
    private readonly now: () => Date = () => new Date()
  ) {
    this.reload()
  }

  /** the axes and points of tags.json, at standstill, enabled, not homed, at 0 */
  reload(): void {
    const ts = this.tags()
    const ids = new Map(ts.map((t, i) => [t.name, i]))
    this.axes = ts.flatMap((t, i) =>
      t.kind === 'AXIS'
        ? [
            {
              tag: i,
              name: t.name,
              def: { vmax: t.vmax ?? 0, soft_min: t.soft_min ?? 0, soft_max: t.soft_max ?? 0, home: t.home ?? 'none' },
              state: 'Standstill' as AxState,
              homed: false,
              manual: false,
              jogUntil: 0,
              err: '',
              pos: 0,
              target: 0,
              vel: 0,
              moving: false
            }
          ]
        : []
    )
    this.points = new Map(
      ts.flatMap((t, i) =>
        t.kind === 'POINT'
          ? [
              [
                i,
                {
                  tag: i,
                  name: t.name,
                  axes: (t.axes ?? []).map((n) => ids.get(n) ?? -1),
                  values: (t.values ?? []).map(f32),
                  teach: t.teach !== false,
                  by: null,
                  at: null,
                  history: []
                }
              ] as [number, Pt]
            ]
          : []
      )
    )
  }

  axis(tag: number): Ax | undefined {
    return this.axes.find((a) => a.tag === tag)
  }

  axesEvt(): MoEvent {
    return { ev: 'axes', ts: Date.now(), list: this.axes.map((a) => this.view(a)) }
  }
  pointsEvt(): MoEvent {
    return { ev: 'points', ts: Date.now(), list: [...this.points.values()].map((p) => this.pview(p)) }
  }

  /** a motion command; null = not a motion op (the caller answers it) */
  command(op: string, args: Record<string, unknown>, mode: string, state: string): CommandResult | null {
    if (!isMotionOp(op)) return null
    // 1. what msg_decode checks
    if (!isInt32(args.tag)) return refuse('UNKNOWN_TAG', `no tag ${shown(args.tag)} in tags.json`)
    const tag = args.tag
    const speed = args.speed
    if ((op === 'jog' || op === 'move' || op === 'move_point') && typeof speed !== 'number')
      return refuse('VALUE', 'speed must be a number')
    if (op === 'jog') {
      if (args.dir !== 1 && args.dir !== -1) return refuse('VALUE', 'dir must be -1 or 1')
      if (args.step !== undefined && (typeof args.step !== 'number' || args.step < 0))
        return refuse('VALUE', 'step must be 0 (continuous) or a distance')
    }
    if (op === 'move' && typeof args.target !== 'number') return refuse('VALUE', 'target must be a number')
    if (op === 'power' && typeof args.on !== 'boolean') return refuse('VALUE', 'on must be true or false')
    // 2. motion_cmd
    const t = this.tags()[tag]
    if (!t || tag < 0) return refuse('UNKNOWN_TAG', `no tag ${tag} in tags.json`)
    const onPoint = op === 'move_point' || op === 'teach'
    if (onPoint && t.kind !== 'POINT') return refuse('NOT_POINT', `${t.name} is a ${t.kind} — not a point`)
    const a = onPoint ? undefined : this.axis(tag)
    if (!onPoint && !a)
      return refuse('NOT_AXIS', t.kind === 'AXIS' ? `${t.name} is not on the card` : `${t.name} is a ${t.kind} — not an axis`)
    if (op === 'halt') {
      this.halt(a!)
      return ok
    }
    if (mode !== 'Manual') return refuse('MODE', `${ACTION[op]} only in Manual mode (now ${mode})`)
    if (state === 'EXECUTE') return refuse('STATE', 'the program is running (EXECUTE) — Hold or Stop it first')
    const v = speed as number
    switch (op) {
      case 'power':
        if (args.on) {
          if (a!.state === 'ErrorStop') return refuse('ERROR', `${a!.name} is in ErrorStop (${a!.err}) — reset the error first`)
          if (a!.state === 'Disabled') a!.state = 'Standstill'
        } else {
          this.halt(a!)
          a!.state = 'Disabled'
        }
        return ok
      case 'axis_reset':
        if (a!.state !== 'ErrorStop') return refuse('NO_ERROR', `${a!.name} has no error`)
        a!.state = 'Standstill'
        a!.err = ''
        return ok
      case 'jog': {
        const no = this.mayMove(a!, false) ?? this.speedBad(a!, v)
        if (no) return no
        const step = (args.step as number | undefined) ?? 0
        const dir = args.dir as number
        if (step > 0) {
          if (a!.state !== 'Standstill') return refuse('BUSY', `${a!.name} is moving — a step starts from standstill`)
          const to = rnd3(a!.pos + dir * step)
          if (outside(a!, to))
            return refuse(
              'LIMIT',
              `a step of ${g(step)} to ${g(to)} would leave the soft limits of ${a!.name} (${g(a!.def.soft_min)} … ${g(a!.def.soft_max)})`
            )
          this.move(a!, to, v)
          a!.state = 'DiscreteMotion'
        } else {
          if (a!.state === 'DiscreteMotion' || a!.state === 'Stopping') return refuse('BUSY', `${a!.name} is moving — wait for standstill`)
          const to = limits(a!) ? (dir > 0 ? a!.def.soft_max : a!.def.soft_min) : a!.pos + dir * 1e6
          if (limits(a!) && (dir > 0 ? a!.pos >= to : a!.pos <= to))
            return refuse('LIMIT', `${a!.name} is at its soft limit ${g(to)} — jog the other way`)
          if (a!.state !== 'ContinuousMotion' || a!.target !== to || a!.vel !== v) this.move(a!, to, v)
          a!.state = 'ContinuousMotion'
          a!.jogUntil = this.t + JOG_DEADMAN_MS
        }
        a!.manual = true
        return ok
      }
      case 'home': {
        const no = this.mayMove(a!, false)
        if (no) return no
        if (a!.state !== 'Standstill') return refuse('BUSY', `${a!.name} is moving — wait for standstill`)
        const d = a!.def
        let to = a!.pos
        if (d.home === 'neg_limit') to = limits(a!) ? d.soft_min : 0
        if (d.home === 'pos_limit') to = limits(a!) ? d.soft_max : 0
        this.move(a!, to, d.vmax * HOME_SPEED)
        a!.state = 'Homing'
        a!.homed = false
        a!.manual = true
        return ok
      }
      case 'move': {
        const no = this.mayMove(a!, true) ?? this.speedBad(a!, v)
        if (no) return no
        if (a!.state !== 'Standstill') return refuse('BUSY', `${a!.name} is moving — wait for standstill`)
        const to = args.target as number
        if (outside(a!, to))
          return refuse('LIMIT', `${g(to)} is outside the soft limits of ${a!.name} (${g(a!.def.soft_min)} … ${g(a!.def.soft_max)})`)
        this.move(a!, to, v)
        a!.state = 'DiscreteMotion'
        a!.manual = true
        return ok
      }
      default: {
        // move_point · teach
        const p = this.points.get(tag)!
        if (op === 'teach' && !p.teach) return refuse('NOT_TEACHABLE', `${p.name} cannot be taught ("teach": false in tags.json)`)
        for (const id of p.axes) {
          const pa = this.axis(id)
          if (!pa) return refuse('NOT_AXIS', `${this.tags()[id]?.name ?? '?'} is not on the card`)
          const no = this.mayMove(pa, true)
          if (no) return no
          if (pa.state !== 'Standstill')
            return refuse(
              'BUSY',
              op === 'teach' ? `${pa.name} is moving — teach at standstill` : `${pa.name} is moving — wait for standstill`
            )
          if (op === 'move_point') {
            const sb = this.speedBad(pa, v)
            if (sb) return sb
          }
        }
        if (op === 'move_point') {
          p.axes.forEach((id, q) => {
            const pa = this.axis(id)!
            this.move(pa, p.values[q]!, v)
            pa.state = 'DiscreteMotion'
            pa.manual = true
          })
          return ok
        }
        const was = [...p.values]
        const now = p.axes.map((id) => f32(rnd3(this.axis(id)!.pos)))
        const d = this.now()
        const at = stampOf(d)
        p.history = [{ values: this.named(p, was), by: p.by ?? 'tags.json', at: p.at ?? '' }, ...p.history].slice(0, 8)
        p.values = now
        p.by = who(args.user)
        p.at = at
        this.emit({ ev: 'teach', ts: d.getTime(), point: this.pview(p) })
        this.emit({
          ev: 'audit',
          ts: d.getTime(),
          time: at,
          user: p.by,
          action: 'teach',
          tag: p.name,
          kind: 'POINT',
          value: this.named(p, now),
          was: this.named(p, was)
        })
        return ok
      }
    }
  }

  /** dt ms of the cycle: the card moves, the jog deadman, the PLCopen state; evt axes when something changed */
  tick(dt: number): void {
    this.t += dt
    for (const a of this.axes) {
      if (a.moving) {
        const step = (a.vel * dt) / 1000
        const d = a.target - a.pos
        if (Math.abs(d) <= step) {
          a.pos = a.target
          a.moving = false
        } else a.pos += d > 0 ? step : -step
      }
      if (a.jogUntil && this.t >= a.jogUntil) this.halt(a)
      if (a.state === 'Disabled' || a.state === 'ErrorStop') continue
      if (a.moving) {
        if (a.state !== 'Homing' && a.state !== 'ContinuousMotion' && a.state !== 'Stopping') a.state = 'DiscreteMotion'
        continue
      }
      if (a.state === 'Homing') a.homed = true
      if (a.state !== 'Standstill') {
        a.state = 'Standstill'
        a.manual = false
        a.jogUntil = 0
      }
    }
    const e = this.axesEvt()
    const key = JSON.stringify(e.list)
    if (key !== this.lastAxes) {
      this.lastAxes = key
      this.emit(e)
    }
  }

  /** a mode change away from Manual, or Start: manual moves stop */
  haltManual(): void {
    for (const a of this.axes) if (a.manual) this.halt(a)
  }
  /** Abort: a moving axis → ErrorStop */
  abort(): void {
    for (const a of this.axes) {
      if (a.state === 'Disabled' || !a.moving) continue
      this.stopCard(a)
      if (a.state === 'Homing') a.homed = false
      a.state = 'ErrorStop'
      a.jogUntil = 0
      a.manual = false
      a.err = 'stopped by Abort while moving'
    }
  }
  /** the program's own moves (flow MOVE_ABS) are not simulated here — the browser and the mock run flows by time */

  private halt(a: Ax): void {
    if (a.moving) this.stopCard(a)
    a.jogUntil = 0
    a.manual = false
    if (a.state === 'Homing' || a.state === 'DiscreteMotion' || a.state === 'ContinuousMotion') a.state = 'Stopping'
  }
  private stopCard(a: Ax): void {
    a.target = a.pos
    a.moving = false
  }
  private move(a: Ax, to: number, v: number): void {
    a.target = to
    a.vel = v
    a.moving = true
  }
  private mayMove(a: Ax, needHomed: boolean): CommandResult | null {
    if (a.state === 'Disabled') return refuse('DISABLED', `${a.name} is disabled — enable it first`)
    if (a.state === 'ErrorStop') return refuse('ERROR', `${a.name} is in ErrorStop (${a.err}) — reset the error first`)
    if (a.state === 'Homing') return refuse('BUSY', `${a.name} is homing`)
    if (needHomed && !a.homed) return refuse('NOT_HOMED', `${a.name} is not homed — home it first`)
    return null
  }
  private speedBad(a: Ax, v: number): CommandResult | null {
    return v > 0 && v <= a.def.vmax ? null : refuse('SPEED', `speed ${g(v)} is outside 0 … ${g(a.def.vmax)} (vmax of ${a.name})`)
  }
  private view(a: Ax): AxisView {
    const r = (v: number): number => Math.round(f32(v) * 1000) / 1000
    return {
      tag: a.tag,
      name: a.name,
      state: a.state,
      pos: r(a.pos),
      vel: a.moving ? r(a.target >= a.pos ? a.vel : -a.vel) : 0,
      target: r(a.target),
      homed: a.homed,
      vmax: a.def.vmax,
      soft_min: a.def.soft_min,
      soft_max: a.def.soft_max,
      err: a.err
    }
  }
  private named(p: Pt, v: number[]): Record<string, number> {
    return Object.fromEntries(p.axes.map((id, q) => [this.tags()[id]?.name ?? '?', rnd3(v[q]!)]))
  }
  private pview(p: Pt): PointView {
    return { tag: p.tag, name: p.name, values: this.named(p, p.values), teach: p.teach, by: p.by, at: p.at, history: p.history }
  }
}
