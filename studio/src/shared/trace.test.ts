import { describe, expect, it } from 'vitest'
import {
  TraceRecorder,
  decodeTraceFrame,
  encodeTraceFrame,
  specProblem,
  stepTable,
  traceCatalog,
  traceCsv,
  traceStart,
  whyNotTraceable,
  type TraceFrame,
  type TraceSignal
} from './trace'
import { TraceSim } from './trace-sim'
import type { Tag } from './ipc'

const frameOf = (gen: number, from: number, rows: number[][], tStep = 1000, t0 = 0): TraceFrame => {
  const d = decodeTraceFrame(
    encodeTraceFrame(
      gen,
      rows[0]!.length,
      0,
      rows.map((v, k) => ({ seq: from + k, t: t0 + (from + k + 1) * tStep, v }))
    )
  )
  if ('error' in d) throw new Error(d.error)
  return d.frame
}

describe('N08 Trace (step 42): the binary frame of spm_rt, byte for byte', () => {
  it('U-42.6 encode / decode: the header, little-endian, f32; what is not a frame is refused with the reason', () => {
    // the same two samples as U-42.3 in runtime/tests/test_trace.c
    const b = encodeTraceFrame(7, 2, 3, [
      { seq: 100, t: 1000, v: [1, 1234.5] },
      { seq: 101, t: 2010, v: [0, -0.25] }
    ])
    expect(b.length).toBe(48)
    const u32 = (o: number): number => new DataView(b.buffer).getUint32(o, true)
    expect([b[0], b[1], b[2], b[3]]).toEqual([0x54, 0x52, 1, 2])
    expect([u32(4), u32(8), u32(12), u32(16), u32(20), u32(24), u32(28), u32(32), u32(36), u32(44)]).toEqual([
      7, 2, 3, 100, 1000, 0x3f800000, 0x449a5000, 101, 2010, 0xbe800000
    ])
    const d = decodeTraceFrame(b)
    expect('frame' in d && { ...d.frame, seq: [...d.frame.seq], t: [...d.frame.t], v: d.frame.v.map((a) => [...a]) }).toEqual({
      gen: 7,
      n: 2,
      dropped: 3,
      seq: [100, 101],
      t: [1000, 2010],
      v: [
        [1, 0],
        [1234.5, -0.25]
      ]
    })
    expect(decodeTraceFrame(new Uint8Array(10))).toEqual({ error: 'a trace frame has at least 16 bytes (got 10)' })
    expect(decodeTraceFrame(new Uint8Array(16))).toEqual({ error: 'not a trace frame (no "TR")' })
    expect(decodeTraceFrame(b.slice(0, 40))).toEqual({ error: '2 samples of 2 signals are 48 bytes (got 40)' })
    const v2 = b.slice()
    v2[2] = 2
    expect(decodeTraceFrame(v2)).toEqual({ error: 'trace frame version 2 (this studio reads 1)' })
  })

  it('U-42.7 what can be traced (spm_rt’s words), the catalog of a project, the channel order of trace_start', () => {
    expect(whyNotTraceable({ name: 'T_S1_ClampDwell', kind: 'TIMER', dtype: 'STRUCT' })).toBe(
      'T_S1_ClampDwell is a TIMER structure — it has no single value to trace'
    )
    expect(whyNotTraceable({ name: 'AX_A', kind: 'AXIS', dtype: 'STRUCT' })).toBe('AX_A is not on the card')
    expect(whyNotTraceable({ name: 'R_X', kind: 'REG', dtype: 'DINT' })).toBe('')
    const tags = [
      { name: 'AI_T', kind: 'AI', dtype: 'REAL', unit: 'degC' },
      { name: 'AX_X', kind: 'AXIS', dtype: 'STRUCT', addr: { bus: 'ecat', slave: 1 } },
      { name: 'T_A', kind: 'TIMER', dtype: 'STRUCT' },
      { name: 'DI_A', kind: 'DI', dtype: 'BOOL' }
    ] as Tag[]
    const cat = traceCatalog(tags, [{ name: 'S1' }])
    expect(cat).toEqual([
      { kind: 'step', flow: 0, name: 'S1.Step' },
      { kind: 'tag', tag: 0, name: 'AI_T', bool: false, unit: 'degC' },
      { kind: 'tag', tag: 1, name: 'AX_X position', bool: false, axis: true, unit: 'mm' },
      { kind: 'tag', tag: 3, name: 'DI_A', bool: true },
      { kind: 'cycle', name: 'Cycle time (µs)' }
    ])
    // the screen's order: cycle, DI_A, step, AI_T → spm_rt's: tags [3, 0], steps [0], cycle
    const sel: TraceSignal[] = [cat[4]!, cat[3]!, cat[0]!, cat[1]!]
    expect(traceStart(sel)).toEqual({ args: { tags: [3, 0], steps: [0], cycle: true }, channel: [3, 0, 2, 1] })
  })

  it('U-42.8 the recorder: no trigger = exactly the record length; a trigger with its pre-trigger; edges and levels; gaps counted; the µs counter wraps', () => {
    // at once, 50 ms: 50 samples of 1 ms
    let r = new TraceRecorder(1, [0], { trigger: null, preMs: 0, lengthMs: 50 })
    expect(
      r.push(
        frameOf(
          1,
          0,
          Array.from({ length: 40 }, (_, k) => [k])
        )
      )
    ).toBe(false)
    expect(r.state).toBe('recording')
    expect(
      r.push(
        frameOf(
          1,
          40,
          Array.from({ length: 40 }, (_, k) => [40 + k])
        )
      )
    ).toBe(true)
    expect(r.stats.samples).toBe(50)
    expect(r.stats.missing).toBe(0)
    expect(r.samples().t[49]).toBeCloseTo(0.049, 9)
    expect(r.push(frameOf(2, 0, [[1]]))).toBe(false) // another trace's frame: not ours
    // rising edge of a BOOL at sample 300, pre 100 ms, length 300 ms
    r = new TraceRecorder(5, [1, 0], { trigger: { signal: 0, edge: 'rising', level: 0.5 }, preMs: 100, lengthMs: 300 })
    const rows = Array.from({ length: 1000 }, (_, k) => [k, k >= 300 ? 1 : 0]) // channel 1 is the BOOL
    for (let k = 0; k < 1000 && r.state !== 'done'; k += 100) r.push(frameOf(5, k, rows.slice(k, k + 100)))
    expect(r.state).toBe('done')
    expect(r.trigMs).toBe(301) // the sample of seq 300 is at t = 301 ms
    const s = r.samples()
    expect(s.t.length).toBe(300)
    expect(s.t[0]).toBeCloseTo(-0.1, 9)
    expect(s.v[0]![99]).toBe(0)
    expect(s.v[0]![100]).toBe(1)
    expect(s.v[1]![100]).toBe(300) // the other channel, in the screen's order
    // falling edge through a level on an analog value; a gap of 5 counted; the counter wraps
    r = new TraceRecorder(9, [0], { trigger: { signal: 0, edge: 'falling', level: 50 }, preMs: 0, lengthMs: 10 })
    const t0 = 2 ** 32 - 3000
    r.push(frameOf(9, 0, [[80], [60], [51]], 1000, t0))
    expect(r.state).toBe('armed')
    r.push(frameOf(9, 8, [[49], [10], [10]], 1000, t0)) // seq 3 … 7 never came
    expect(r.stats.missing).toBe(5)
    expect(r.state).toBe('recording')
    r.push(
      frameOf(
        9,
        11,
        Array.from({ length: 20 }, () => [0]),
        1000,
        t0
      )
    )
    expect(r.state).toBe('done')
    expect(r.samples().t.length).toBe(10) // over the wrap of the µs counter, still 1 ms apart
    expect(specProblem({ trigger: null, preMs: 0, lengthMs: 50 }, 0)).toBe('Pick at least one signal')
    expect(specProblem({ trigger: null, preMs: 0, lengthMs: 121000 }, 1)).toBe('Record length 0.1 … 120 s')
    expect(specProblem({ trigger: { signal: 0, edge: 'rising', level: 0 }, preMs: 500, lengthMs: 500 }, 1)).toBe(
      'Pre-trigger 0 … less than the record length'
    )
  })

  it('U-42.9 the step table finds the bottleneck (whole visits only); CSV of the recording', () => {
    // step 1 for 100 ms, 2 for 700 ms, 3 for 200 ms, twice; the first and last visits are cut by the recording
    const t: number[] = []
    const st: number[] = []
    const plan = [
      [3, 50],
      [1, 100],
      [2, 700],
      [3, 200],
      [1, 100],
      [2, 700],
      [3, 200],
      [1, 30]
    ]
    let ms = 0
    for (const [pc, d] of plan)
      for (let k = 0; k < d!; k++, ms++) {
        t.push(ms / 1000)
        st.push(pc!)
      }
    const rows = stepTable(t, st, (pc) => `s${pc}`)
    expect(rows.map((r) => [r.label, r.count, Math.round(r.avgMs), Math.round(r.maxMs), Math.round(r.share * 100)])).toEqual([
      ['s2', 2, 700, 700, 70],
      ['s3', 2, 200, 200, 20],
      ['s1', 2, 100, 100, 10]
    ])
    expect(traceCsv(['S1.Step', 'Valve, out'], [-0.001, 0], [Float32Array.of(2, 3), Float32Array.of(0, 1)])).toBe(
      't_s,S1.Step,"Valve, out"\n-0.001000,2,0\n0.000000,3,1\n'
    )
  })
})

describe('N08 Trace in the stand-ins (shared/trace-sim.ts)', () => {
  it('U-42.10 trace_start / trace_stop with spm_rt’s rules and words; one sample per ms of the clock, in frames; gen counts up', () => {
    let now = 1000
    let pc = 0
    const tags = [
      { name: 'DI_A', kind: 'DI', dtype: 'BOOL' },
      { name: 'T_A', kind: 'TIMER', dtype: 'STRUCT' }
    ]
    const sim = new TraceSim(
      () => tags,
      () => 1,
      (s) => (s.kind === 'step' ? pc : 1),
      () => now
    )
    expect(sim.command('trace_start', {})).toEqual({ ok: false, err: 'VALUE', msg: 'trace 1 … 8 signals (asked for 0)' })
    expect(sim.command('trace_start', { tags: [1] })).toEqual({
      ok: false,
      err: 'NOT_SIGNAL',
      msg: 'T_A is a TIMER structure — it has no single value to trace'
    })
    expect(sim.command('trace_start', { tags: [5] })).toEqual({ ok: false, err: 'UNKNOWN_TAG', msg: 'no tag 5 in tags.json' })
    expect(sim.command('trace_start', { steps: [1] })).toEqual({
      ok: false,
      err: 'VALUE',
      msg: 'no flow 1 in the program (it has 1: 0 … 0)'
    })
    expect(sim.command('trace_start', { steps: [32] })).toEqual({ ok: false, err: 'VALUE', msg: 'steps are flow numbers 0 … 31' })
    expect(sim.command('trace_start', { tags: [0], steps: [0], cycle: true })).toEqual({ ok: true, gen: 1 })
    expect(sim.tick()).toBeNull() // no ms passed yet
    now += 20
    pc = 3
    const d = decodeTraceFrame(sim.tick()!)
    if ('error' in d) throw new Error(d.error)
    expect([d.frame.gen, d.frame.n, d.frame.seq.length, d.frame.seq[0], d.frame.seq[19]]).toEqual([1, 3, 20, 0, 19])
    expect([...d.frame.v[0]!.slice(0, 2), ...d.frame.v[1]!.slice(0, 2)]).toEqual([1, 1, 3, 3])
    expect(Math.abs(d.frame.v[2]![0]! - 1000)).toBeLessThanOrEqual(10) // the cycle time jitters a little
    now += 5
    const e = decodeTraceFrame(sim.tick()!)
    expect('frame' in e && e.frame.seq[0]).toBe(20) // seq goes on
    expect(sim.command('trace_stop', {})).toEqual({ ok: true })
    now += 50
    expect(sim.tick()).toBeNull()
    expect(sim.command('trace_start', { cycle: true })).toEqual({ ok: true, gen: 2 })
    expect(sim.command('jog', {})).toBeNull() // not a trace command
  })
})
