/**
 * Step 42 · N08 Trace (Improved design › N08 'Trace › Scope: record signals and step changes with a trigger').
 * One copy of the rules for main, the screen and the stand-ins:
 *   frames    the binary trace frame of spm_rt (runtime/src/feat/trace.c): "TR", version 1, n · gen u32 · count u32 ·
 *             dropped u32, then per cycle [seq u32][t u32 µs][n × f32] — little-endian (Software implementation › 'trace')
 *   signals   what N08 offers (a tag with one value, an axis position, the step of a flow, the cycle time) and the
 *             trace_start arguments — spm_rt orders the channels tags, steps, cycle
 *   recorder  arm → trigger (edge on any signal, or at once) → record length → done, with the pre-trigger from the
 *             samples before; every cycle arrives, so the trigger is exact to the cycle. Missing samples (a seq gap)
 *             are counted, never hidden.
 *   analysis  the step table of the design (Step · Count · Avg time · Max time · Share of cycle) and CSV export
 */
import type { Tag } from './ipc'

export const TRACE_MAX = 8
export const TRACE_HDR = 16
export const TRACE_VERSION = 1
/** the longest recording the screen offers (s) — 120 s × 1 kHz × 8 signals fits easily in memory */
export const RECORD_MAX_S = 120
export const PRE_MAX_S = 30

// ------------------------------------------------------------------ frames
export interface TraceFrame {
  gen: number
  n: number
  /** samples the runtime could not hand over since its start (its ring was full) */
  dropped: number
  seq: Uint32Array
  /** µs since trace_start (u32, wraps after 71 min) */
  t: Uint32Array
  /** one array per channel, in spm_rt's order */
  v: Float32Array[]
}
export interface TraceSampleIn {
  seq: number
  t: number
  v: readonly number[]
}

export function encodeTraceFrame(gen: number, n: number, dropped: number, samples: readonly TraceSampleIn[]): Uint8Array {
  const rec = 8 + 4 * n
  const buf = new ArrayBuffer(TRACE_HDR + rec * samples.length)
  const dv = new DataView(buf)
  dv.setUint8(0, 0x54) // 'T'
  dv.setUint8(1, 0x52) // 'R'
  dv.setUint8(2, TRACE_VERSION)
  dv.setUint8(3, n)
  dv.setUint32(4, gen >>> 0, true)
  dv.setUint32(8, samples.length, true)
  dv.setUint32(12, dropped >>> 0, true)
  samples.forEach((s, k) => {
    const o = TRACE_HDR + rec * k
    dv.setUint32(o, s.seq >>> 0, true)
    dv.setUint32(o + 4, s.t >>> 0, true)
    for (let i = 0; i < n; i++) dv.setFloat32(o + 8 + 4 * i, s.v[i] ?? 0, true)
  })
  return new Uint8Array(buf)
}

export function decodeTraceFrame(data: ArrayBuffer | ArrayBufferView): { frame: TraceFrame } | { error: string } {
  const dv = ArrayBuffer.isView(data) ? new DataView(data.buffer, data.byteOffset, data.byteLength) : new DataView(data)
  if (dv.byteLength < TRACE_HDR) return { error: `a trace frame has at least ${TRACE_HDR} bytes (got ${dv.byteLength})` }
  if (dv.getUint8(0) !== 0x54 || dv.getUint8(1) !== 0x52) return { error: 'not a trace frame (no "TR")' }
  if (dv.getUint8(2) !== TRACE_VERSION) return { error: `trace frame version ${dv.getUint8(2)} (this studio reads ${TRACE_VERSION})` }
  const n = dv.getUint8(3)
  if (n < 1 || n > TRACE_MAX) return { error: `a trace frame has 1 … ${TRACE_MAX} signals (got ${n})` }
  const count = dv.getUint32(8, true)
  const rec = 8 + 4 * n
  if (dv.byteLength !== TRACE_HDR + rec * count)
    return { error: `${count} samples of ${n} signals are ${TRACE_HDR + rec * count} bytes (got ${dv.byteLength})` }
  const seq = new Uint32Array(count)
  const t = new Uint32Array(count)
  const v = Array.from({ length: n }, () => new Float32Array(count))
  for (let k = 0; k < count; k++) {
    const o = TRACE_HDR + rec * k
    seq[k] = dv.getUint32(o, true)
    t[k] = dv.getUint32(o + 4, true)
    for (let i = 0; i < n; i++) v[i]![k] = dv.getFloat32(o + 8 + 4 * i, true)
  }
  return { frame: { gen: dv.getUint32(4, true), n, dropped: dv.getUint32(12, true), seq, t, v } }
}

// ------------------------------------------------------------------ signals
export type TraceSignal =
  | { kind: 'tag'; tag: number; name: string; bool: boolean; unit?: string; axis?: boolean }
  | { kind: 'step'; flow: number; name: string }
  | { kind: 'cycle'; name: string }

export const signalKey = (s: TraceSignal): string => (s.kind === 'tag' ? `t${s.tag}` : s.kind === 'step' ? `s${s.flow}` : 'cycle')
export const isBoolSignal = (s: TraceSignal): boolean => s.kind === 'tag' && s.bool

const ONE_VALUE_KINDS = ['DI', 'DO', 'AI', 'AO', 'REG', 'RECIPE']
const ONE_VALUE_TYPES = ['BOOL', 'INT', 'DINT', 'REAL']
/** spm_rt's trace_check, in its words: '' = traceable */
export function whyNotTraceable(t: Pick<Tag, 'name' | 'kind' | 'dtype'> & { addr?: unknown }): string {
  if (t.kind === 'AXIS') return t.addr ? '' : `${t.name} is not on the card`
  if (ONE_VALUE_KINDS.includes(t.kind) && ONE_VALUE_TYPES.includes(t.dtype ?? '')) return ''
  return `${t.name} is a ${t.kind} ${t.dtype === 'STRING' ? 'STRING' : 'structure'} — it has no single value to trace`
}

/** everything N08 offers: the steps of the flows first (the design's 'Station.Step'), the tags, the cycle time */
export function traceCatalog(tags: readonly Tag[], flows: readonly { name: string }[]): TraceSignal[] {
  const out: TraceSignal[] = flows.map((f, i) => ({ kind: 'step', flow: i, name: `${f.name}.Step` }))
  tags.forEach((t, id) => {
    if (whyNotTraceable(t)) return
    out.push({
      kind: 'tag',
      tag: id,
      name: t.kind === 'AXIS' ? `${t.name} position` : t.name,
      bool: t.dtype === 'BOOL' && t.kind !== 'AXIS',
      ...(t.kind === 'AXIS' ? { axis: true, unit: 'mm' } : t.unit ? { unit: t.unit } : {})
    })
  })
  out.push({ kind: 'cycle', name: 'Cycle time (µs)' })
  return out
}

export interface TraceStartArgs {
  tags: number[]
  steps: number[]
  cycle: boolean
}
/** the command's arguments, and for each signal of the screen's list its channel in the frames (spm_rt's order) */
export function traceStart(signals: readonly TraceSignal[]): { args: TraceStartArgs; channel: number[] } {
  const tags = signals.flatMap((s) => (s.kind === 'tag' ? [s.tag] : []))
  const steps = signals.flatMap((s) => (s.kind === 'step' ? [s.flow] : []))
  let ti = 0
  let si = 0
  const channel = signals.map((s) => (s.kind === 'tag' ? ti++ : s.kind === 'step' ? tags.length + si++ : tags.length + steps.length))
  return { args: { tags, steps, cycle: signals.some((s) => s.kind === 'cycle') }, channel }
}

// ------------------------------------------------------------------ recorder
export type Edge = 'rising' | 'falling'
export interface TriggerSpec {
  /** index in the recorder's signal list */
  signal: number
  edge: Edge
  /** crossing level; for a BOOL 0.5 */
  level: number
}
export interface RecordSpec {
  /** null = record at once (no trigger) */
  trigger: TriggerSpec | null
  preMs: number
  lengthMs: number
}
export type RecState = 'armed' | 'recording' | 'done'

/** why a record spec cannot be used, or '' */
export function specProblem(s: RecordSpec, nSignals: number): string {
  if (nSignals < 1) return 'Pick at least one signal'
  if (nSignals > TRACE_MAX) return `At most ${TRACE_MAX} signals`
  if (!(s.lengthMs >= 100 && s.lengthMs <= RECORD_MAX_S * 1000)) return `Record length 0.1 … ${RECORD_MAX_S} s`
  if (!(s.preMs >= 0 && s.preMs < s.lengthMs)) return 'Pre-trigger 0 … less than the record length'
  if (s.trigger && (s.trigger.signal < 0 || s.trigger.signal >= nSignals)) return 'The trigger signal is not one of the traced signals'
  if (s.trigger && !Number.isFinite(s.trigger.level)) return 'The trigger level must be a number'
  return ''
}

/** a growing column store of samples: time (ms since the trace started) and one Float32 column per signal */
class Columns {
  t = new Float64Array(4096)
  v: Float32Array[]
  len = 0
  constructor(readonly n: number) {
    this.v = Array.from({ length: n }, () => new Float32Array(4096))
  }
  push(t: number, row: ArrayLike<number>): void {
    if (this.len === this.t.length) {
      const grow = <T extends Float64Array | Float32Array>(a: T, make: (n: number) => T): T => {
        const b = make(a.length * 2)
        b.set(a)
        return b
      }
      this.t = grow(this.t, (k) => new Float64Array(k))
      this.v = this.v.map((a) => grow(a, (k) => new Float32Array(k)))
    }
    this.t[this.len] = t
    for (let i = 0; i < this.n; i++) this.v[i]![this.len] = row[i]!
    this.len++
  }
  /** keep only the samples from index k on */
  dropBefore(k: number): void {
    if (k <= 0) return
    this.t.copyWithin(0, k, this.len)
    this.v.forEach((a) => a.copyWithin(0, k, this.len))
    this.len -= k
  }
}

export interface TraceStats {
  samples: number
  /** samples spm_rt numbered but that never arrived (seq gaps) */
  missing: number
  /** samples per second over the last second of trace time */
  rate: number
}

/**
 * One recording. push() takes the frames as they come (only those of this trace's gen); the screen reads view()
 * for the scope and, when done, the whole recording.
 */
export class TraceRecorder {
  state: RecState = 'armed'
  /** ms since the trace started, of the sample that fired the trigger (or the first sample, without a trigger) */
  trigMs: number | null = null
  private cols: Columns
  private nextSeq: number | null = null
  private missing = 0
  private tHigh = 0
  private lastRaw = -1
  private prev: number | null = null

  constructor(
    readonly gen: number,
    /** channel in the frame of each signal of the screen's list (traceStart().channel) */
    readonly channel: readonly number[],
    readonly spec: RecordSpec
  ) {
    this.cols = new Columns(channel.length)
  }

  get stats(): TraceStats {
    const c = this.cols
    let rate = 0
    if (c.len > 1) {
      const end = c.t[c.len - 1]!
      let k = c.len - 1
      while (k > 0 && end - c.t[k - 1]! <= 1000) k--
      const span = end - c.t[k]!
      rate = span > 0 ? Math.round(((c.len - 1 - k) * 1000) / span) : 0
    }
    return { samples: c.len, missing: this.missing, rate }
  }

  /** take one frame; returns true when the recording became done with it */
  push(f: TraceFrame): boolean {
    if (f.gen !== this.gen || this.state === 'done') return false
    const row = new Float32Array(this.channel.length)
    for (let k = 0; k < f.seq.length; k++) {
      const seq = f.seq[k]!
      if (this.nextSeq !== null && seq !== this.nextSeq) this.missing += (seq - this.nextSeq) >>> 0
      this.nextSeq = (seq + 1) >>> 0
      const raw = f.t[k]!
      if (raw < this.lastRaw) this.tHigh += 2 ** 32 // the µs counter wrapped
      this.lastRaw = raw
      const ms = (this.tHigh + raw) / 1000
      for (let i = 0; i < this.channel.length; i++) row[i] = f.v[this.channel[i]!]![k]!
      this.cols.push(ms, row)
      if (this.state === 'armed' && this.fires(row)) {
        this.state = 'recording'
        this.trigMs = ms
      }
      if (this.state === 'armed') this.trimArmed(ms)
      if (this.state === 'recording' && ms >= this.endMs()) {
        this.state = 'done'
        this.trim()
        return true
      }
    }
    return false
  }

  private fires(row: Float32Array): boolean {
    const tr = this.spec.trigger
    if (!tr) return true
    const x = row[tr.signal]!
    const p = this.prev
    this.prev = x
    if (p === null) return false
    return tr.edge === 'rising' ? p < tr.level && x >= tr.level : p >= tr.level && x < tr.level
  }
  private startMs(): number {
    return (this.trigMs ?? 0) - (this.spec.trigger ? this.spec.preMs : 0)
  }
  /** the recording covers [start, start + length): a sample at the end belongs to the next one */
  private endMs(): number {
    return this.startMs() + this.spec.lengthMs
  }
  /** while armed, keep the pre-trigger (and a little more) only */
  private trimArmed(now: number): void {
    const keep = Math.max(this.spec.preMs, 1000) + 1000
    if (this.cols.len < 8192) return
    let k = 0
    while (k < this.cols.len && this.cols.t[k]! < now - keep) k++
    this.cols.dropBefore(k)
  }
  private trim(): void {
    let k = 0
    while (k < this.cols.len && this.cols.t[k]! < this.startMs() - 1e-9) k++
    this.cols.dropBefore(k)
    while (this.cols.len && this.cols.t[this.cols.len - 1]! >= this.endMs() - 1e-9) this.cols.len--
  }

  /** the scope: time in s (relative to the trigger once it fired; else to the newest sample) and the columns */
  view(maxPoints = Infinity): { x: number[]; y: number[][] } {
    const c = this.cols
    const zero = this.trigMs ?? (c.len ? c.t[c.len - 1]! : 0)
    let from = 0
    if (this.state === 'armed') {
      const span = this.spec.trigger ? Math.max(this.spec.preMs, 1000) : this.spec.lengthMs
      while (from < c.len && c.t[from]! < zero - span) from++
    } else {
      while (from < c.len && c.t[from]! < this.startMs() - 1e-9) from++
    }
    const n = c.len - from
    const step = n > maxPoints ? Math.ceil(n / maxPoints) : 1
    const x: number[] = []
    const y: number[][] = c.v.map(() => [])
    for (let k = from; k < c.len; k += step) {
      x.push((c.t[k]! - zero) / 1000)
      c.v.forEach((a, i) => y[i]!.push(a[k]!))
    }
    return { x, y }
  }

  /** every sample of the recording (seconds from the trigger) */
  samples(): { t: Float64Array; v: Float32Array[] } {
    const c = this.cols
    const zero = this.trigMs ?? 0
    const t = new Float64Array(c.len)
    for (let k = 0; k < c.len; k++) t[k] = (c.t[k]! - zero) / 1000
    return { t, v: c.v.map((a) => a.slice(0, c.len)) }
  }
}

// ------------------------------------------------------------------ analysis
export interface StepRow {
  step: number
  label: string
  count: number
  avgMs: number
  maxMs: number
  /** share of the time between the first and the last step change (0 … 1) */
  share: number
}
/**
 * The design's table under the scope: how long each step of a flow took in the recording. Only whole visits count
 * (the first and the last are cut by the recording's edges). Sorted by share, the bottleneck first.
 */
export function stepTable(t: ArrayLike<number>, step: ArrayLike<number>, label: (pc: number) => string = (pc) => `step ${pc}`): StepRow[] {
  const visits = new Map<number, number[]>()
  let start = -1
  for (let k = 1; k < step.length; k++) {
    if (step[k] === step[k - 1]) continue
    if (start >= 0) {
      const pc = step[start]!
      const d = (t[k]! - t[start]!) * 1000
      visits.set(pc, [...(visits.get(pc) ?? []), d])
    }
    start = k
  }
  const total = [...visits.values()].flat().reduce((a, b) => a + b, 0)
  return [...visits.entries()]
    .map(([pc, ds]) => ({
      step: pc,
      label: label(pc),
      count: ds.length,
      avgMs: ds.reduce((a, b) => a + b, 0) / ds.length,
      maxMs: Math.max(...ds),
      share: total ? ds.reduce((a, b) => a + b, 0) / total : 0
    }))
    .sort((a, b) => b.share - a.share || a.step - b.step)
}

/** CSV of the recording: t_s, then one column per signal (BOOL as 0 / 1) */
export function traceCsv(names: readonly string[], t: ArrayLike<number>, v: readonly ArrayLike<number>[]): string {
  const q = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  const lines = [['t_s', ...names].map(q).join(',')]
  for (let k = 0; k < t.length; k++) lines.push([t[k]!.toFixed(6), ...v.map((a) => String(+a[k]!.toPrecision(7)))].join(','))
  return lines.join('\n') + '\n'
}
