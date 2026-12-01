/**
 * N08 Trace (Improved design › N08 'Trace › Scope: record signals and step changes with a trigger (find the bottleneck)').
 * Step 42: the logic of the screen, without React — testable on its own:
 *   catalog   what can be traced in the open project (flows' steps, tags with one value, axis positions, the cycle time)
 *   labels    a step number → 's2 closed (Wait input)' from the compiled step table
 *   views     may Record be pressed now, and if not, why (link · role · signals · spec)
 *   texts     the status line and the numbers under the scope
 */
import type { LinkState, ProgramFile, TagFile } from '@shared/ipc'
import { compile } from '@shared/compile'
import { may, type Role } from '@shared/roles'
import { TRACE_MAX, specProblem, traceCatalog, type RecordSpec, type RecState, type TraceSignal, type TraceStats } from '@shared/trace'

/** one colour per lane, in the design's order (Step blue, ClampOut grey, Plasma.Ready red, Robot.Busy orange, Axis green) */
export const LANE_COLORS = ['#2563A6', '#6B7785', '#D3312B', '#F28C28', '#2E8B3E', '#7B4FB3', '#0E9AA7', '#B5651D'] as const
export const laneColor = (i: number): string => LANE_COLORS[i % LANE_COLORS.length]!

export const DEFAULT_SPEC = { preS: 2, lengthS: 20 } as const

const OP_TITLE: Record<string, string> = {
  START: 'Start',
  END: 'End',
  SET_DO: 'Set output',
  WAIT_DI: 'Wait input',
  MOVE_ABS: 'Move',
  DELAY: 'Delay',
  IF: 'Decision'
}

export interface TraceProject {
  signals: TraceSignal[]
  /** flow number → step number → label */
  stepLabel: (flow: number, pc: number) => string
}

/** the catalog and the step labels of a project (the program compiled as the runtime runs it) */
export function traceProject(
  tags: TagFile | undefined,
  program: ProgramFile | null | undefined,
  functions: import('@shared/functions').FunctionDef[] = [] // step 45: Calls compile with the project's functions
): TraceProject {
  const flows = program?.flows ?? []
  const signals = traceCatalog(tags?.tags ?? [], flows)
  // the step tables as the runtime runs them; a flow still being drawn must not take the labels of the others away
  // (found on the PC: an unfinished S2 left S1's steps as 'step 6'), so a program that does not compile is read flow by flow
  const steps: ({ src: string; op: string }[] | undefined)[] = []
  if (tags && program) {
    const r = compile(program, tags, functions)
    if (r.ok) r.rt.flows.forEach((f, i) => (steps[i] = f.steps))
    else
      program.flows.forEach((f, i) => {
        const one = compile({ ...program, flows: [f] }, tags, functions)
        if (one.ok) steps[i] = one.rt.flows[0]?.steps
      })
  }
  return {
    signals,
    stepLabel: (flow, pc) => {
      const s = steps[flow]?.[pc]
      return s ? `s${pc} ${s.src} (${OP_TITLE[s.op] ?? s.op})` : `step ${pc}`
    }
  }
}

/** a first choice that shows something at once: the flows' steps, the first outputs and inputs, an axis */
export function defaultPick(signals: readonly TraceSignal[]): string[] {
  const steps = signals.filter((s) => s.kind === 'step').slice(0, 1)
  const dos = signals.filter((s) => s.kind === 'tag' && s.bool && /^DO_/.test(s.name)).slice(0, 1)
  const dis = signals.filter((s) => s.kind === 'tag' && s.bool && /^DI_/.test(s.name)).slice(0, 2)
  const ax = signals.filter((s) => s.kind === 'tag' && s.axis).slice(0, 1)
  return [...steps, ...dos, ...dis, ...ax].map(keyOf)
}
export const keyOf = (s: TraceSignal): string => (s.kind === 'tag' ? `t${s.tag}` : s.kind === 'step' ? `s${s.flow}` : 'cycle')

export interface UiSpec {
  /** key of the trigger signal; '' = record at once */
  trigger: string
  edge: 'rising' | 'falling'
  level: string
  preS: string
  lengthS: string
}

/** the screen's fields → the recorder's spec (or why not) */
export function recordSpec(ui: UiSpec, picked: readonly TraceSignal[]): { spec: RecordSpec } | { why: string } {
  const pre = Number(ui.preS)
  const len = Number(ui.lengthS)
  const ti = ui.trigger ? picked.findIndex((s) => keyOf(s) === ui.trigger) : -1
  if (ui.trigger && ti < 0) return { why: 'The trigger signal is not one of the traced signals' }
  const bool = ti >= 0 && picked[ti]!.kind === 'tag' && (picked[ti] as { bool: boolean }).bool
  const level = bool ? 1 / 2 : Number(ui.level) // a BOOL crosses at the middle
  const spec: RecordSpec = {
    trigger: ti >= 0 ? { signal: ti, edge: ui.edge, level } : null,
    preMs: ti >= 0 ? Math.round(pre * 1000) : 0,
    lengthMs: Math.round(len * 1000)
  }
  if (ui.preS.trim() === '' || !Number.isFinite(pre)) return { why: 'Pre-trigger must be a number of seconds' }
  if (ui.lengthS.trim() === '' || !Number.isFinite(len)) return { why: 'Record length must be a number of seconds' }
  if (ti >= 0 && !bool && ui.level.trim() === '') return { why: 'The trigger level must be a number' }
  const p = specProblem(spec, picked.length)
  return p ? { why: p } : { spec }
}

export function recordView(
  link: LinkState,
  role: Role,
  nPicked: number,
  spec: { why: string } | { spec: RecordSpec }
): { enabled: boolean; why?: string } {
  if (link !== 'online') return { enabled: false, why: 'Runtime OFFLINE' }
  if (!may(role, 'trace')) return { enabled: false, why: `Your role (${role}) may not record a trace` }
  if (nPicked < 1) return { enabled: false, why: 'Pick at least one signal' }
  if (nPicked > TRACE_MAX) return { enabled: false, why: `At most ${TRACE_MAX} signals` }
  if ('why' in spec) return { enabled: false, why: spec.why }
  return { enabled: true }
}

const s1 = (ms: number): string => `${(ms / 1000).toFixed(1)} s`
/** the line over the scope: what the recorder is doing */
export function statusText(
  state: RecState | 'idle' | 'starting',
  spec: RecordSpec | null,
  trigName: string,
  lastMs: number,
  trigMs: number | null
): string {
  if (state === 'idle') return 'Pick signals and a trigger, then Record'
  if (state === 'starting') return 'Starting the trace in the runtime…'
  if (state === 'armed')
    return spec?.trigger ? `Armed — waiting for ${trigName} ${spec.trigger.edge === 'rising' ? '↑ rising' : '↓ falling'}` : 'Recording…'
  if (state === 'recording' && spec) {
    const start = (trigMs ?? 0) - spec.preMs
    return `Recording ${s1(Math.max(0, lastMs - start))} / ${s1(spec.lengthMs)}`
  }
  return 'Done'
}

/** the numbers under the scope: is every cycle there? */
export function rateText(st: TraceStats): string {
  return `${st.samples.toLocaleString('en-US')} samples · ${st.rate} / s · ${st.missing ? `${st.missing.toLocaleString('en-US')} missing` : 'no gaps'}`
}

/** 12:37:51.204 */
export function clockMs(ms: number): string {
  const d = new Date(ms)
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

export const msText = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`)
export const shareText = (x: number): string => `${Math.round(x * 100)} %`
