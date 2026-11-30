/**
 * Live store: the single copy of runtime status, state and recent events in the renderer.
 * Components select only the slice they show, so only they re-render.
 * Step 31: connected at start-up (main.tsx); the header's runtime link reads status.
 */
import { create } from 'zustand'
import type { RuntimeEvent, RuntimeState, RuntimeStatus } from '@shared/ipc'
import { MODES, type MachineStatus, type PackMode, type PackState, ACTING, WAIT_STATES } from '@shared/packml'
import type { AuditEntry, ForceEntry } from '@shared/io-sim'
import type { AxisView, PointView } from '@shared/motion-sim'
import type { ActiveRecipe } from '@shared/recipe-sim'

const MAX_EVENTS = 200
const MAX_AUDIT = 200

/** step 38: the card the runtime drives (evt hw) — N04's tree root; sim = inputs can be simulated */
export interface HwInfo {
  card: string
  sim: boolean
}

interface LiveStore {
  status: RuntimeStatus
  state: RuntimeState
  events: RuntimeEvent[]
  /** step 32: PackML state + mode, from evt 'machine'; null until the runtime has sent one (kept when it goes offline) */
  machine: MachineStatus | null
  /** step 38 · N04: the card (evt hw), the forced I/O by tag id (evt forces / force), the audit lines seen this session */
  hw: HwInfo | null
  forces: Record<number, ForceEntry>
  audit: AuditEntry[]
  /** step 38: when each value last changed (studio clock, ms), by tag id — N04's 'Last change' */
  changed: Record<string, number>
  /** step 39 · N05: the axes (evt axes) and the taught points by tag id (evt points / teach) */
  axes: AxisView[]
  points: Record<number, PointView>
  /** step 40 · N06: the recipe the runtime runs with (evt recipe); null = the tags.json defaults */
  recipe: ActiveRecipe | null
}

export const useLive = create<LiveStore>(() => ({
  status: { link: 'connecting', url: '' },
  state: { seq: 0, values: {}, pc: {} },
  events: [],
  machine: null,
  hw: null,
  forces: {},
  audit: [],
  changed: {},
  axes: [],
  points: {},
  recipe: null
}))

let connected = false

/** Subscribe once to the preload API. Safe to call more than once. */
export function connectLiveStore(): void {
  if (connected || !window.spm) return
  connected = true
  window.spm.runtime.onStatus((status) => useLive.setState({ status }))
  window.spm.runtime.onState((state) => useLive.setState((s) => ({ state, changed: changedAt(s.state.values, state.values, s.changed, Date.now()) })))
  window.spm.runtime.onEvent((e) =>
    useLive.setState((s) => ({ events: [e, ...s.events].slice(0, MAX_EVENTS), machine: machineFrom(e) ?? s.machine, ...ioFrom(e, s), ...motionFrom(e, s) }))
  )
}

/** step 38: the time of every value that differs from the last frame (a first value counts as a change) */
export function changedAt(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  changed: Record<string, number>,
  now: number
): Record<string, number> {
  let out: Record<string, number> | null = null
  for (const k in next)
    if (next[k] !== prev[k]) {
      out ??= { ...changed }
      out[k] = now
    }
  return out ?? changed
}

/** step 38: evt hw / forces / force / audit → the N04 slices of the store (nothing for other events) */
export function ioFrom(e: RuntimeEvent, s: Pick<LiveStore, 'forces' | 'audit'>): Partial<LiveStore> {
  switch (e.ev) {
    case 'hw':
      return typeof e.card === 'string' ? { hw: { card: e.card, sim: e.sim === true } } : {}
    case 'forces': {
      const list = Array.isArray(e.list) ? (e.list as ForceEntry[]) : []
      return { forces: Object.fromEntries(list.map((f) => [f.tag, f])) }
    }
    case 'force': {
      const tag = Number(e.tag)
      if (!Number.isInteger(tag)) return {}
      const forces = { ...s.forces }
      if (e.value === null || e.value === undefined) delete forces[tag]
      else forces[tag] = { tag, name: String(e.name), value: e.value as ForceEntry['value'], by: String(e.by), time: String(e.time) }
      return { forces }
    }
    case 'audit': {
      const { ev: _ev, ts: _ts, t: _t, ...line } = e
      return { audit: [line as unknown as AuditEntry, ...s.audit].slice(0, MAX_AUDIT) }
    }
    default:
      return {}
  }
}

/** step 39: evt axes / points / teach → the N05 slices of the store (nothing for other events) */
export function motionFrom(e: RuntimeEvent, s: Pick<LiveStore, 'points'>): Partial<LiveStore> {
  switch (e.ev) {
    case 'axes':
      return Array.isArray(e.list) ? { axes: e.list as AxisView[] } : {}
    case 'points': {
      const list = Array.isArray(e.list) ? (e.list as PointView[]) : []
      return { points: Object.fromEntries(list.map((p) => [p.tag, p])) }
    }
    case 'teach': {
      const p = e.point as PointView | undefined
      return p && Number.isInteger(p.tag) ? { points: { ...s.points, [p.tag]: p } } : {}
    }
    case 'recipe': // step 40
      return { recipe: (e.active as ActiveRecipe | null | undefined) ?? null }
    default:
      return {}
  }
}

const STATES: readonly string[] = [...WAIT_STATES, ...Object.keys(ACTING)]
/** evt { ev: 'machine', state, mode } → MachineStatus; anything else (or a bad value) → null */
export function machineFrom(e: RuntimeEvent): MachineStatus | null {
  if (e.ev !== 'machine' || !STATES.includes(String(e.state)) || !MODES.includes(e.mode as PackMode)) return null
  const prog = typeof e.prog === 'string' && /^[0-9A-F]{8}$/.test(e.prog) ? e.prog : null // step 34
  return { state: e.state as PackState, mode: e.mode as PackMode, prog }
}
