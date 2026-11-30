import { describe, expect, it } from 'vitest'
import demo from '../../../projects/demo/tags.json'
import { JOG_DEADMAN_MS, MotionBook, g, rnd3, type AxisView, type MoEvent, type MoTag, type PointView } from './motion-sim'
import { may } from './roles'

const tags = (demo as { tags: MoTag[] }).tags
const id = (n: string): number => tags.findIndex((t) => t.name === n)
const at = new Date(2026, 10, 30, 10, 15, 0, 0)
const U = 'A. Engineer'
const setup = (): {
  b: MotionBook
  sent: MoEvent[]
  cmd: (op: string, a: Record<string, unknown>, mode?: string, state?: string) => unknown
  ax: (n: string) => AxisView
  run: (ms: number) => void
} => {
  const sent: MoEvent[] = []
  const b = new MotionBook(
    () => tags,
    (e) => sent.push(e),
    () => at
  )
  const cmd = (op: string, a: Record<string, unknown>, mode = 'Manual', state = 'STOPPED'): unknown =>
    b.command(op, { user: U, ...a }, mode, state)
  const ax = (n: string): AxisView => (b.axesEvt().list as AxisView[]).find((a) => a.name === n)!
  const run = (ms: number): void => {
    for (let t = 0; t < ms; t++) b.tick(1) // 1 ms, as the C rig
  }
  return { b, sent, cmd, ax, run }
}
const X = id('AX_S1_X')
const Z = id('AX_S1_Z')

describe('stand-in runtime: N05 motion (step 39) — the rules and words of spm_rt motion.c', () => {
  it('U-39.10 printf %g and rnd3 as the C runtime', () => {
    expect(g(500.5)).toBe('500.5')
    expect(g(0)).toBe('0')
    expect(g(-0.1)).toBe('-0.1')
    expect(g(482.382)).toBe('482.382')
    expect(g(1e6)).toBe('1e+06')
    expect(g(0.00001)).toBe('1e-05')
    expect(g(120)).toBe('120')
    expect(rnd3(10.0004)).toBe(10)
    expect(rnd3(-0.0996)).toBe(-0.1)
  })

  it('U-39.11 jog only in Manual, never while running, speed ≤ vmax — the same refusals as U-39.1 in C', () => {
    const { cmd } = setup()
    expect(cmd('jog', { tag: X, dir: 1, speed: 10, step: 0 }, 'Auto')).toEqual({
      ok: false,
      err: 'MODE',
      msg: 'jogging only in Manual mode (now Auto)'
    })
    expect(cmd('home', { tag: X }, 'Auto')).toEqual({ ok: false, err: 'MODE', msg: 'homing only in Manual mode (now Auto)' })
    expect(cmd('teach', { tag: id('P_S1_Pick') }, 'Auto')).toEqual({
      ok: false,
      err: 'MODE',
      msg: 'teaching only in Manual mode (now Auto)'
    })
    expect(cmd('halt', { tag: X }, 'Auto')).toEqual({ ok: true })
    expect(cmd('jog', { tag: X, dir: 1, speed: 500.5 })).toEqual({
      ok: false,
      err: 'SPEED',
      msg: 'speed 500.5 is outside 0 … 500 (vmax of AX_S1_X)'
    })
    expect(cmd('jog', { tag: Z, dir: 1, speed: 0 })).toEqual({
      ok: false,
      err: 'SPEED',
      msg: 'speed 0 is outside 0 … 200 (vmax of AX_S1_Z)'
    })
    expect(cmd('jog', { tag: id('DO_S1_ClampValve'), dir: 1, speed: 10 })).toEqual({
      ok: false,
      err: 'NOT_AXIS',
      msg: 'DO_S1_ClampValve is a DO — not an axis'
    })
    expect(cmd('teach', { tag: X })).toEqual({ ok: false, err: 'NOT_POINT', msg: 'AX_S1_X is a AXIS — not a point' })
    expect(cmd('jog', { tag: 9999, dir: 1, speed: 10 })).toEqual({ ok: false, err: 'UNKNOWN_TAG', msg: 'no tag 9999 in tags.json' })
    expect(cmd('jog', { tag: X, dir: 1, speed: 10 }, 'Manual', 'EXECUTE')).toEqual({
      ok: false,
      err: 'STATE',
      msg: 'the program is running (EXECUTE) — Hold or Stop it first'
    })
    // what msg_decode refuses
    expect(cmd('jog', { tag: 'P1', dir: 1, speed: 1 })).toEqual({ ok: false, err: 'UNKNOWN_TAG', msg: 'no tag P1 in tags.json' })
    expect(cmd('jog', { tag: X, dir: 2, speed: 1 })).toEqual({ ok: false, err: 'VALUE', msg: 'dir must be -1 or 1' })
    expect(cmd('move', { tag: X, speed: 10, target: 'x' })).toEqual({ ok: false, err: 'VALUE', msg: 'target must be a number' })
    expect(cmd('start', {})).toBeNull() // not a motion op: the caller answers it
    expect(may('Operator', 'jog')).toBe(false)
    expect(may('Technician', 'teach')).toBe(true)
  })

  it('U-39.12 jog limits and hold-to-run: stops at the soft limit; a step beyond refused; 300 ms deadman', () => {
    const { cmd, ax, run } = setup()
    for (let i = 0; i < 6; i++) {
      expect(cmd('jog', { tag: Z, dir: 1, speed: 200, step: 0 })).toEqual({ ok: true })
      expect(ax('AX_S1_Z').state).toBe('ContinuousMotion')
      run(100)
    }
    run(300)
    expect(ax('AX_S1_Z').pos).toBe(120)
    expect(ax('AX_S1_Z').state).toBe('Standstill')
    expect(cmd('jog', { tag: Z, dir: 1, speed: 200 })).toEqual({
      ok: false,
      err: 'LIMIT',
      msg: 'AX_S1_Z is at its soft limit 120 — jog the other way'
    })
    expect(cmd('jog', { tag: Z, dir: 1, speed: 10, step: 1 })).toEqual({
      ok: false,
      err: 'LIMIT',
      msg: 'a step of 1 to 121 would leave the soft limits of AX_S1_Z (0 … 120)'
    })
    expect(cmd('jog', { tag: X, dir: 1, speed: 100, step: 0 })).toEqual({ ok: true }) // one jog, then nothing
    run(JOG_DEADMAN_MS - 1)
    expect(ax('AX_S1_X').state).toBe('ContinuousMotion')
    run(1)
    expect(ax('AX_S1_X').state).toBe('Standstill')
    expect(ax('AX_S1_X').pos).toBeCloseTo(30, 1)
    // steps
    const p = ax('AX_S1_X').pos
    expect(cmd('jog', { tag: X, dir: 1, speed: 50, step: 0.1 })).toEqual({ ok: true })
    expect(cmd('jog', { tag: X, dir: 1, speed: 50, step: 0.1 })).toEqual({
      ok: false,
      err: 'BUSY',
      msg: 'AX_S1_X is moving — a step starts from standstill'
    })
    run(100)
    expect(ax('AX_S1_X').pos).toBeCloseTo(rnd3(p + 0.1), 6)
  })

  it('U-39.13 home, teach (who / when / history, evt teach + audit) and move back; Abort → ErrorStop → Reset', () => {
    const { b, sent, cmd, ax, run } = setup()
    expect(cmd('move', { tag: X, speed: 100, target: 50 })).toEqual({
      ok: false,
      err: 'NOT_HOMED',
      msg: 'AX_S1_X is not homed — home it first'
    })
    expect(cmd('home', { tag: X })).toEqual({ ok: true })
    expect(cmd('home', { tag: Z })).toEqual({ ok: true })
    expect(ax('AX_S1_X').state).toBe('Homing')
    run(3001)
    expect(ax('AX_S1_X').homed).toBe(true)
    expect(ax('AX_S1_Z').pos).toBe(120) // pos_limit → soft_max
    expect(cmd('move', { tag: X, speed: 500, target: 150.25 })).toEqual({ ok: true })
    expect(cmd('jog', { tag: Z, dir: -1, speed: 200, step: 40 })).toEqual({ ok: true })
    expect(cmd('teach', { tag: id('P_S1_Pick') })).toEqual({ ok: false, err: 'BUSY', msg: 'AX_S1_X is moving — teach at standstill' })
    run(1000)
    sent.length = 0
    expect(cmd('teach', { tag: id('P_S1_Pick') })).toEqual({ ok: true })
    const teach = sent.find((e) => e.ev === 'teach')!.point as PointView
    expect(teach).toEqual({
      tag: id('P_S1_Pick'),
      name: 'P_S1_Pick',
      values: { AX_S1_X: 150.25, AX_S1_Z: 80 },
      teach: true,
      by: U,
      at: '2026-11-30 10:15:00.000',
      history: [{ values: { AX_S1_X: 120, AX_S1_Z: 85.5 }, by: 'tags.json', at: '' }]
    })
    expect(sent.find((e) => e.ev === 'audit')).toEqual({
      ev: 'audit',
      ts: at.getTime(),
      time: '2026-11-30 10:15:00.000',
      user: U,
      action: 'teach',
      tag: 'P_S1_Pick',
      kind: 'POINT',
      value: { AX_S1_X: 150.25, AX_S1_Z: 80 },
      was: { AX_S1_X: 120, AX_S1_Z: 85.5 }
    })
    expect(cmd('move_point', { tag: id('P_S1_Place'), speed: 200 })).toEqual({ ok: true })
    run(2000)
    expect(ax('AX_S1_X').pos).toBe(480)
    expect(cmd('move_point', { tag: id('P_S1_Pick'), speed: 300 })).toEqual({
      ok: false,
      err: 'SPEED',
      msg: 'speed 300 is outside 0 … 200 (vmax of AX_S1_Z)'
    })
    expect(cmd('move_point', { tag: id('P_S1_Pick'), speed: 200 })).toEqual({ ok: true })
    run(2000)
    expect(ax('AX_S1_X').pos).toBe(150.25)
    expect(ax('AX_S1_Z').pos).toBe(80)
    // Abort while jogging
    expect(cmd('jog', { tag: X, dir: 1, speed: 100 })).toEqual({ ok: true })
    run(50)
    b.abort()
    expect(ax('AX_S1_X').state).toBe('ErrorStop')
    expect(ax('AX_S1_X').err).toBe('stopped by Abort while moving')
    expect(ax('AX_S1_Z').state).toBe('Standstill')
    expect(cmd('jog', { tag: X, dir: 1, speed: 10 })).toEqual({
      ok: false,
      err: 'ERROR',
      msg: 'AX_S1_X is in ErrorStop (stopped by Abort while moving) — reset the error first'
    })
    expect(cmd('axis_reset', { tag: X })).toEqual({ ok: true })
    expect(cmd('power', { tag: X, on: false })).toEqual({ ok: true })
    expect(cmd('jog', { tag: X, dir: 1, speed: 10 })).toEqual({ ok: false, err: 'DISABLED', msg: 'AX_S1_X is disabled — enable it first' })
    expect(cmd('axis_reset', { tag: X })).toEqual({ ok: false, err: 'NO_ERROR', msg: 'AX_S1_X has no error' })
    // evt axes: only when something changed
    const n = sent.filter((e) => e.ev === 'axes').length
    run(10)
    expect(sent.filter((e) => e.ev === 'axes').length).toBe(n + 1) // Disabled shows once
    run(10)
    expect(sent.filter((e) => e.ev === 'axes').length).toBe(n + 1)
  })
})
