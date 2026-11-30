/**
 * N05 Motion (Improved design › N05 'Axes, jog and point teaching in one place').
 * Step 39: the logic of the screen, without React — testable on its own.
 *   axes     one row per axis: PLCopen state, position, velocity, homed, limits, error (evt axes)
 *   views    may this button be pressed now, and if not, why (the tooltip) — link · role · mode · program · axis
 *   inputs   speed (limited by the axis spec) and target (inside the soft limits), checked before they are sent
 *   points   the taught positions with who / when, Δ to where the axes are now, the preview before a teach
 *   jog      hold-to-run: a JogHold sends jog every 100 ms while held, halt when let go (the runtime stops by
 *            itself 300 ms after the last jog — a lost window or link cannot leave an axis running)
 * The runtime decides (spm_rt motion.c, shared/motion-sim.ts); the screen only explains why a button is off.
 */
import type { LinkState, Tag } from '@shared/ipc'
import { JOG_DEFAULT, JOG_REPEAT_MS, JOG_STEPS, g, type AxisView, type PointView } from '@shared/motion-sim'
import type { MachineStatus } from '@shared/packml'
import { may, type Role } from '@shared/roles'

/** the jog modes of the design: Continuous (hold-to-run) or one step of a fixed distance (shared JOG_STEPS) */
export const JOG_MODES: readonly { id: string; label: string; step: number }[] = [
  { id: 'cont', label: 'Continuous', step: 0 },
  ...JOG_STEPS.map((s) => ({ id: String(s), label: `Step ${s}`, step: s }))
]
export type JogMode = string
export const stepOf = (m: JogMode): number => JOG_MODES.find((j) => j.id === m)?.step ?? 0
export const JOG_MODE_DEFAULT: JogMode = String(JOG_DEFAULT.step)
export const SPEED_DEFAULT_TEXT = JOG_DEFAULT.speed.toFixed(1)
/** a point counts as reached when every axis is within half a thousandth */
export const reached = (d: number | undefined): boolean => d !== undefined && Math.round(d * 1000) === 0

export interface MotionContext {
  link: LinkState
  role: Role
  machine: MachineStatus | null
}
export interface View {
  enabled: boolean
  why?: string
}
const on: View = { enabled: true }
const off = (why: string): View => ({ enabled: false, why })

/** "AX_S1_X" → "X" (the jog buttons: ◀ X − / X + ▶) */
export const shortName = (name: string): string => name.split('_').pop() || name
/** the engineering unit of an axis (tags.json "unit"), mm by default */
export const unitOf = (t: Tag | undefined): string => (t?.unit as string | undefined) ?? 'mm'
export const fmt = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(3))
export const limitsText = (a: AxisView): string => (a.soft_min < a.soft_max ? `${g(a.soft_min)} … ${g(a.soft_max)}` : 'none')

/** what every motion button needs first: the link, the role, Manual mode, the program not running */
function common(x: MotionContext, action: 'jog' | 'teach', what: string): View | null {
  if (x.link !== 'online') return off('Runtime OFFLINE')
  if (!may(x.role, action)) return off(`Your role (${x.role}) may not ${action === 'jog' ? 'move axes' : 'teach points'}`)
  const mode = x.machine?.mode ?? 'Auto'
  if (mode !== 'Manual') return off(`${what} only in Manual mode (now ${mode})`)
  if (x.machine?.state === 'EXECUTE') return off('The program is running (EXECUTE) — Hold or Stop it first')
  return null
}
const axisBusy = (a: AxisView, needHomed: boolean): View | null => {
  if (a.state === 'Disabled') return off(`${a.name} is disabled — enable it first`)
  if (a.state === 'ErrorStop') return off(`${a.name} is in ErrorStop (${a.err}) — reset the error first`)
  if (a.state === 'Homing') return off(`${a.name} is homing`)
  if (needHomed && !a.homed) return off(`${a.name} is not homed — home it first`)
  return null
}

/** the jog buttons (− and +): at a soft limit only the way back */
export function jogView(a: AxisView | undefined, dir: 1 | -1, x: MotionContext): View {
  if (!a) return off('No axis selected')
  const c = common(x, 'jog', 'Jog') ?? axisBusy(a, false)
  if (c) return c
  if (a.state === 'DiscreteMotion' || a.state === 'Stopping') return off(`${a.name} is moving — wait for standstill`)
  if (a.soft_min < a.soft_max && (dir > 0 ? a.pos >= a.soft_max : a.pos <= a.soft_min))
    return off(`${a.name} is at its soft limit ${g(dir > 0 ? a.soft_max : a.soft_min)} — jog the other way`)
  return on
}
export function homeView(a: AxisView | undefined, x: MotionContext): View {
  if (!a) return off('No axis selected')
  const c = common(x, 'jog', 'Homing') ?? axisBusy(a, false)
  if (c) return c
  return a.state === 'Standstill' ? on : off(`${a.name} is moving — wait for standstill`)
}
export function moveView(a: AxisView | undefined, x: MotionContext): View {
  if (!a) return off('No axis selected')
  const c = common(x, 'jog', 'Moving') ?? axisBusy(a, true)
  if (c) return c
  return a.state === 'Standstill' ? on : off(`${a.name} is moving — wait for standstill`)
}
export function resetView(a: AxisView | undefined, x: MotionContext): View {
  if (!a) return off('No axis selected')
  const c = common(x, 'jog', 'Reset error')
  if (c) return c
  return a.state === 'ErrorStop' ? on : off(`${a.name} has no error`)
}
export function powerView(a: AxisView | undefined, x: MotionContext): View {
  if (!a) return off('No axis selected')
  const c = common(x, 'jog', 'Enable / disable')
  if (c) return c
  return a.state === 'ErrorStop' ? off(`${a.name} is in ErrorStop (${a.err}) — reset the error first`) : on
}
/** Teach / Move of a point: every axis of the point homed and at standstill */
export function pointView(p: PointView, axes: readonly AxisView[], x: MotionContext, what: 'teach' | 'move'): View {
  const c = common(x, what === 'teach' ? 'teach' : 'jog', what === 'teach' ? 'Teaching' : 'Moving')
  if (c) return c
  if (what === 'teach' && !p.teach) return off(`${p.name} cannot be taught ("teach": false in tags.json)`)
  for (const name of Object.keys(p.values)) {
    const a = axes.find((v) => v.name === name)
    if (!a) return off(`${name} is not on the card`)
    const b = axisBusy(a, true)
    if (b) return b
    if (a.state !== 'Standstill')
      return off(what === 'teach' ? `${a.name} is moving — teach at standstill` : `${a.name} is moving — wait for standstill`)
  }
  return on
}

/** Speed: a number, more than 0, at most vmax (the axis spec) */
export function parseSpeed(text: string, a: AxisView | undefined): { ok: true; value: number } | { ok: false; why: string } {
  const v = Number(text.trim().replace(',', '.'))
  if (!text.trim() || !Number.isFinite(v)) return { ok: false, why: 'Enter a number' }
  if (a && (v <= 0 || v > a.vmax)) return { ok: false, why: `More than 0 and at most ${g(a.vmax)} (vmax of ${a.name})` }
  return { ok: true, value: v }
}
/** Target: a number inside the soft limits */
export function parseTarget(text: string, a: AxisView | undefined): { ok: true; value: number } | { ok: false; why: string } {
  const v = Number(text.trim().replace(',', '.'))
  if (!text.trim() || !Number.isFinite(v)) return { ok: false, why: 'Enter a number' }
  if (a && a.soft_min < a.soft_max && (v < a.soft_min || v > a.soft_max))
    return { ok: false, why: `Inside the soft limits ${limitsText(a)}` }
  return { ok: true, value: v }
}

/** the points of the project (POINT tags), with what the runtime says (taught values, who / when, history) */
export function pointRows(tags: readonly Tag[], live: Record<number, PointView>): PointView[] {
  return tags.flatMap((t, i) => {
    if (t.kind !== 'POINT') return []
    const l = live[i]
    if (l && l.name === t.name) return [l]
    const axes = (t.axes as string[] | undefined) ?? []
    const vals = (t.values as number[] | undefined) ?? []
    return [
      {
        tag: i,
        name: t.name,
        values: Object.fromEntries(axes.map((a, q) => [a, vals[q] ?? 0])),
        teach: t.teach !== false,
        by: null,
        at: null,
        history: []
      }
    ]
  })
}
/** the axis columns of the points table: every axis any point uses, in first-seen order */
export const pointAxes = (rows: readonly PointView[]): string[] => [...new Set(rows.flatMap((p) => Object.keys(p.values)))]

/** Δ to actual: how far the axes are from the point now (straight line over the point's axes); undefined = unknown */
export function deltaOf(p: PointView, axes: readonly AxisView[]): number | undefined {
  let sum = 0
  for (const [name, v] of Object.entries(p.values)) {
    const a = axes.find((x) => x.name === name)
    if (!a) return undefined
    sum += (a.pos - v) ** 2
  }
  return Math.sqrt(sum)
}
export interface TeachLine {
  axis: string
  stored: number
  now: number | undefined
  delta: number | undefined
}
/** before a teach: per axis what is stored, where the axis is now, and the difference (design: shown before saving) */
export function teachPreview(p: PointView, axes: readonly AxisView[]): TeachLine[] {
  return Object.entries(p.values).map(([axis, stored]) => {
    const a = axes.find((x) => x.name === axis)
    const now = a ? Math.round(a.pos * 1000) / 1000 : undefined
    return { axis, stored, now, delta: now === undefined ? undefined : Math.round((now - stored) * 1000) / 1000 }
  })
}
export const taughtText = (p: PointView): string => (p.by ? `${p.by} · ${p.at?.slice(0, 16) ?? ''}` : 'tags.json')

/**
 * Hold-to-run (design: "Jog only in Manual mode; hold-to-run"): press → jog at once and every 100 ms,
 * release → halt. A refused jog (a limit reached, the mode changed) ends the hold; its reason goes to onRefused.
 * Timers are injected so the unit test runs without waiting.
 */
export type Send = (op: string, args: Record<string, unknown>) => Promise<{ ok: boolean; msg?: string; err?: string }>
export class JogHold {
  private timer: ReturnType<typeof setInterval> | null = null
  private tag = -1
  constructor(
    private readonly send: Send,
    private readonly onRefused: (why: string) => void = () => {},
    private readonly every: (fn: () => void, ms: number) => ReturnType<typeof setInterval> = (fn, ms) => setInterval(fn, ms), // not bare: window's timers need their `this`
    private readonly cancel: (t: ReturnType<typeof setInterval>) => void = (t) => clearInterval(t)
  ) {}
  get held(): boolean {
    return this.timer !== null
  }
  press(tag: number, dir: 1 | -1, speed: number, user: string): void {
    this.release()
    this.tag = tag
    const jog = (): void =>
      void this.send('jog', { tag, dir, speed, step: 0, user }).then((r) => {
        if (!r.ok && this.timer !== null && this.tag === tag) {
          this.stop()
          this.onRefused(r.msg ?? r.err ?? 'refused')
        }
      })
    this.timer = this.every(jog, JOG_REPEAT_MS)
    jog()
  }
  /** the button let go (pointer up / leave / cancel, key up, window blur) */
  release(): void {
    if (this.timer === null) return
    const tag = this.tag
    this.stop()
    void this.send('halt', { tag })
  }
  private stop(): void {
    if (this.timer !== null) this.cancel(this.timer)
    this.timer = null
  }
}
