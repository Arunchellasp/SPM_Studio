/**
 * Step 42 · N08 Trace: the recording lives here, not in the screen — switching to another screen does not lose it.
 * Frames come from the preload API (onTrace), are decoded once (shared/trace.ts) and go to the recorder of the current
 * trace (same gen). When the recording is done the trace is stopped in the runtime.
 */
import { create } from 'zustand'
import { TraceRecorder, decodeTraceFrame, traceStart, type RecordSpec, type TraceSignal } from '@shared/trace'
import { runtimeCommand } from './runtime-command'
import { useUi } from './ui.store'
import { DEFAULT_SPEC } from '../features/trace/trace'

interface TraceState {
  /** 'starting': trace_start sent, no answer yet */
  phase: 'idle' | 'starting' | 'running'
  rec: TraceRecorder | null
  signals: TraceSignal[]
  /** studio clock (ms) when the runtime started this trace — the trigger's time of day is this + trigMs */
  wallStart: number
  /** frames that could not be read (should stay 0) */
  bad: number
  /** bumped ~10 times a second while frames come: the screen re-renders on it */
  tick: number
  /** the screen's choices (signal keys, trigger, times) — kept here so they survive a visit to another screen
   *  (found on the PC: back from N04 the form showed the defaults beside a recording of other signals) */
  form: TraceForm
}
export interface TraceForm {
  /** null = the first pick of the project */
  picked: string[] | null
  /** null = not chosen yet (the first BOOL) */
  trigger: string | null
  edge: 'rising' | 'falling'
  level: string
  preS: string
  lengthS: string
}
export const FORM0: TraceForm = {
  picked: null,
  trigger: null,
  edge: 'rising',
  level: '0',
  preS: String(DEFAULT_SPEC.preS),
  lengthS: String(DEFAULT_SPEC.lengthS)
}

export const useTrace = create<TraceState>(() => ({ phase: 'idle', rec: null, signals: [], wallStart: 0, bad: 0, tick: 0, form: FORM0 }))
export const setTraceForm = (patch: Partial<TraceForm>): void => useTrace.setState((s) => ({ form: { ...s.form, ...patch } }))

let connected = false
let dirty = false
export function connectTraceStore(): void {
  if (connected || !globalThis.window?.spm?.runtime.onTrace) return
  connected = true
  window.spm.runtime.onTrace((bytes) => takeFrame(bytes))
  setInterval(() => {
    if (!dirty) return
    dirty = false
    useTrace.setState((s) => ({ tick: s.tick + 1 }))
  }, 100)
}

/** one binary frame from the runtime (exported for the unit tests) */
export function takeFrame(bytes: Uint8Array): void {
  const s = useTrace.getState()
  const r = decodeTraceFrame(bytes)
  if ('error' in r) {
    useTrace.setState({ bad: s.bad + 1 })
    return
  }
  if (!s.rec) return
  if (s.rec.push(r.frame)) {
    void runtimeCommand('trace_stop', { user: useUi.getState().userName })
    useTrace.setState((x) => ({ phase: 'idle', tick: x.tick + 1 }))
    return
  }
  dirty = true
}

/** Record: start a trace of these signals in the runtime, then arm */
export async function startRecording(signals: TraceSignal[], spec: RecordSpec): Promise<boolean> {
  const { args, channel } = traceStart(signals)
  useTrace.setState({ phase: 'starting', rec: null, signals })
  const r = await runtimeCommand('trace_start', { ...args, user: useUi.getState().userName })
  if (!r.ok || typeof r.gen !== 'number') {
    useTrace.setState({ phase: 'idle' })
    return false
  }
  useTrace.setState((s) => ({
    phase: 'running',
    rec: new TraceRecorder(r.gen as number, channel, spec),
    wallStart: Date.now(),
    tick: s.tick + 1
  }))
  return true
}

/** Stop: end the trace in the runtime; what was recorded stays on the screen */
export async function stopRecording(): Promise<void> {
  useTrace.setState((s) => ({ phase: 'idle', tick: s.tick + 1 }))
  await runtimeCommand('trace_stop', { user: useUi.getState().userName })
}
