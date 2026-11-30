/**
 * Step 42 · N08 Trace in the stand-ins (browser simulator, mock runtime): trace_start / trace_stop with the rules and
 * words of spm_rt (runtime/src/feat/trace.c, machine.c), and the binary frames it sends — one sample per simulated
 * 1 ms cycle, in batches every ~20 ms. The stand-ins update their values every 50 ms, so between two updates a signal
 * holds its value (as a slow card would); the cycle time jitters a little, like a real PC.
 */
import type { CommandResult } from './ipc'
import { TRACE_MAX, encodeTraceFrame, whyNotTraceable, type TraceSampleIn } from './trace'

export interface SimTraceTag {
  name: string
  kind: string
  dtype?: string
  addr?: unknown
}
export type SimSig = { kind: 'tag'; tag: number } | { kind: 'axis'; tag: number } | { kind: 'step'; flow: number } | { kind: 'cycle' }
/** the value of one channel now (BOOL as 0 / 1) */
export type SimRead = (s: SimSig) => number

const FLOW_MAX = 32
const isWhole = (x: unknown, lo: number, hi: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi

export class TraceSim {
  private gen = 0
  private on = false
  private sigs: SimSig[] = []
  private seq = 0
  private t0 = 0
  private done = 0 // samples made since start
  dropped = 0

  constructor(
    private readonly tags: () => readonly SimTraceTag[],
    private readonly flows: () => number,
    private readonly read: SimRead,
    private readonly now: () => number = () => Date.now()
  ) {}

  get running(): boolean {
    return this.on
  }

  command(op: string, args: Record<string, unknown>): CommandResult | null {
    if (op === 'trace_stop') {
      this.on = false
      return { ok: true }
    }
    if (op !== 'trace_start') return null
    const { tags, steps, cycle } = args
    if (
      (tags !== undefined && !Array.isArray(tags)) ||
      (steps !== undefined && !Array.isArray(steps)) ||
      (cycle !== undefined && typeof cycle !== 'boolean')
    )
      return { ok: false, err: 'VALUE', msg: 'tags and steps must be lists of numbers, cycle true or false' }
    const tl = (tags ?? []) as unknown[]
    const sl = (steps ?? []) as unknown[]
    const total = tl.length + sl.length + (cycle === true ? 1 : 0)
    if (total < 1 || total > TRACE_MAX) return { ok: false, err: 'VALUE', msg: `trace 1 … ${TRACE_MAX} signals (asked for ${total})` }
    const sigs: SimSig[] = []
    for (const x of tl) {
      if (!isWhole(x, 0, 65535))
        return { ok: false, err: 'UNKNOWN_TAG', msg: `no tag ${typeof x === 'string' ? x : JSON.stringify(x)} in tags.json` }
      sigs.push({ kind: 'tag', tag: x })
    }
    for (const x of sl) {
      if (!isWhole(x, 0, FLOW_MAX - 1)) return { ok: false, err: 'VALUE', msg: `steps are flow numbers 0 … ${FLOW_MAX - 1}` }
      sigs.push({ kind: 'step', flow: x })
    }
    if (cycle === true) sigs.push({ kind: 'cycle' })
    const all = this.tags()
    for (const s of sigs) {
      if (s.kind !== 'tag') continue
      const t = all[s.tag]
      if (!t) return { ok: false, err: 'UNKNOWN_TAG', msg: `no tag ${s.tag} in tags.json` }
      const why = whyNotTraceable({ name: t.name, kind: t.kind as never, dtype: t.dtype as never, addr: t.addr })
      if (why) return { ok: false, err: 'NOT_SIGNAL', msg: why }
      if (t.kind === 'AXIS') (s as SimSig).kind = 'axis'
    }
    const nf = this.flows()
    for (const s of sigs)
      if (s.kind === 'step' && s.flow >= nf)
        return {
          ok: false,
          err: 'VALUE',
          msg: nf ? `no flow ${s.flow} in the program (it has ${nf}: 0 … ${nf - 1})` : 'no program in the runtime — no steps to trace'
        }
    this.gen++
    this.sigs = sigs
    this.seq = 0
    this.done = 0
    this.t0 = this.now()
    this.on = true
    return { ok: true, gen: this.gen }
  }

  /** the samples due since the last call, as one binary frame (null: none due, or no trace) */
  tick(): Uint8Array | null {
    if (!this.on) return null
    const due = Math.floor(this.now() - this.t0) - this.done
    if (due <= 0) return null
    const values = this.sigs.map((s) => (s.kind === 'cycle' ? 0 : this.read(s)))
    const out: TraceSampleIn[] = []
    for (let k = 0; k < Math.min(due, 2000); k++) {
      this.done++
      const jitter = (((this.seq * 7919) % 41) - 20) / 2 // ±10 µs, deterministic
      out.push({
        seq: this.seq++,
        t: Math.round(this.done * 1000 + jitter),
        v: this.sigs.map((s, i) => (s.kind === 'cycle' ? 1000 + jitter : values[i]!))
      })
    }
    this.done += Math.max(0, due - 2000) // a stand-in that slept long: those cycles are lost, as in a full ring
    if (due > 2000) {
      this.dropped += due - 2000
      this.seq += due - 2000
    }
    return encodeTraceFrame(this.gen, this.sigs.length, this.dropped, out)
  }
}
