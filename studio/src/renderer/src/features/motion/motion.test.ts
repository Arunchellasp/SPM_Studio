import { describe, expect, it, vi } from 'vitest'
import demo from '../../../../../../projects/demo/tags.json'
import type { Tag } from '@shared/ipc'
import type { AxisView, PointView } from '@shared/motion-sim'
import { motionFrom } from '../../stores/live.store'
import { valueText } from '../io/io'
import {
  JogHold,
  deltaOf,
  homeView,
  jogView,
  moveView,
  parseSpeed,
  parseTarget,
  pointAxes,
  pointRows,
  pointView,
  powerView,
  resetView,
  shortName,
  stepOf,
  taughtText,
  teachPreview,
  type MotionContext
} from './motion'

const tags = (demo as { tags: Tag[] }).tags
const id = (n: string): number => tags.findIndex((t) => t.name === n)
const M: MotionContext = { link: 'online', role: 'Engineer', machine: { state: 'STOPPED', mode: 'Manual', prog: null } }
const ax = (o: Partial<AxisView> = {}): AxisView => ({
  tag: id('AX_S1_X'),
  name: 'AX_S1_X',
  state: 'Standstill',
  pos: 0,
  vel: 0,
  target: 0,
  homed: true,
  vmax: 500,
  soft_min: 0,
  soft_max: 600,
  err: '',
  ...o
})
const az = (o: Partial<AxisView> = {}): AxisView => ax({ tag: id('AX_S1_Z'), name: 'AX_S1_Z', vmax: 200, soft_max: 120, ...o })

describe('N05 Motion (step 39): why a button is off, before the runtime is asked', () => {
  it("U-39.14 jog: link, role, Manual mode, program running, axis state, soft limit — the runtime's words", () => {
    expect(jogView(ax({ pos: 10 }), 1, M)).toEqual({ enabled: true })
    expect(jogView(undefined, 1, M).why).toBe('No axis selected')
    expect(jogView(ax(), 1, { ...M, link: 'offline' }).why).toBe('Runtime OFFLINE')
    expect(jogView(ax(), 1, { ...M, role: 'Operator' }).why).toBe('Your role (Operator) may not move axes')
    expect(jogView(ax(), 1, { ...M, machine: { state: 'IDLE', mode: 'Auto', prog: null } }).why).toBe('Jog only in Manual mode (now Auto)')
    expect(jogView(ax(), 1, { ...M, machine: { state: 'EXECUTE', mode: 'Manual', prog: null } }).why).toBe(
      'The program is running (EXECUTE) — Hold or Stop it first'
    )
    expect(jogView(ax({ state: 'Disabled' }), 1, M).why).toBe('AX_S1_X is disabled — enable it first')
    expect(jogView(ax({ state: 'ErrorStop', err: 'stopped by Abort while moving' }), 1, M).why).toBe(
      'AX_S1_X is in ErrorStop (stopped by Abort while moving) — reset the error first'
    )
    expect(jogView(ax({ pos: 0 }), -1, M).why).toBe('AX_S1_X is at its soft limit 0 — jog the other way') // only the way back
    expect(jogView(ax({ pos: 0 }), 1, M).enabled).toBe(true)
    expect(jogView(ax({ state: 'ContinuousMotion', pos: 5 }), 1, M).enabled).toBe(true) // held: still pressable
    expect(homeView(ax({ state: 'DiscreteMotion' }), M).why).toBe('AX_S1_X is moving — wait for standstill')
    expect(moveView(ax({ homed: false }), M).why).toBe('AX_S1_X is not homed — home it first')
    expect(resetView(ax(), M).why).toBe('AX_S1_X has no error')
    expect(resetView(ax({ state: 'ErrorStop' }), M).enabled).toBe(true)
    expect(powerView(ax({ state: 'Disabled' }), M).enabled).toBe(true)
    expect(shortName('AX_S1_X')).toBe('X')
    expect(stepOf('cont')).toBe(0)
    expect(stepOf('0.01')).toBe(0.01)
  })

  it('U-39.15 speed limited by the axis spec, target inside the soft limits', () => {
    expect(parseSpeed('10.0', ax())).toEqual({ ok: true, value: 10 })
    expect(parseSpeed('12,5', ax())).toEqual({ ok: true, value: 12.5 })
    expect(parseSpeed('', ax())).toEqual({ ok: false, why: 'Enter a number' })
    expect(parseSpeed('600', ax())).toEqual({ ok: false, why: 'More than 0 and at most 500 (vmax of AX_S1_X)' })
    expect(parseSpeed('0', ax()).ok).toBe(false)
    expect(parseTarget('482.382', ax())).toEqual({ ok: true, value: 482.382 })
    expect(parseTarget('600.5', ax())).toEqual({ ok: false, why: 'Inside the soft limits 0 … 600' })
  })

  it('U-39.16 points: project values until the runtime tells; Δ to actual; the teach preview; who / when', () => {
    const rows = pointRows(tags, {})
    expect(rows.map((p) => [p.name, p.values, p.by])).toEqual([
      ['P_S1_Pick', { AX_S1_X: 120, AX_S1_Z: 85.5 }, null],
      ['P_S1_Place', { AX_S1_X: 480, AX_S1_Z: 85.5 }, null]
    ])
    expect(pointAxes(rows)).toEqual(['AX_S1_X', 'AX_S1_Z'])
    const axes = [ax({ pos: 123 }), az({ pos: 89.5 })]
    expect(deltaOf(rows[0]!, axes)).toBe(5) // 3-4-5
    expect(deltaOf(rows[0]!, [ax()])).toBeUndefined()
    expect(teachPreview(rows[0]!, axes)).toEqual([
      { axis: 'AX_S1_X', stored: 120, now: 123, delta: 3 },
      { axis: 'AX_S1_Z', stored: 85.5, now: 89.5, delta: 4 }
    ])
    expect(pointView(rows[0]!, axes, M, 'teach')).toEqual({ enabled: true })
    expect(pointView(rows[0]!, [ax({ homed: false }), az()], M, 'teach').why).toBe('AX_S1_X is not homed — home it first')
    expect(pointView(rows[0]!, [ax(), az({ state: 'DiscreteMotion' })], M, 'teach').why).toBe('AX_S1_Z is moving — teach at standstill')
    expect(pointView(rows[0]!, axes, { ...M, role: 'Viewer' }, 'teach').why).toBe('Your role (Viewer) may not teach points')
    expect(taughtText(rows[0]!)).toBe('tags.json')
    // the runtime's evt points / teach replace the project's values
    const taught: PointView = { ...rows[0]!, values: { AX_S1_X: 150.25, AX_S1_Z: 80 }, by: 'A. Engineer', at: '2026-11-30 10:15:00.000' }
    const s = motionFrom({ ev: 'points', ts: 1, list: rows }, { points: {} })
    expect(Object.keys(s.points!)).toEqual([String(id('P_S1_Pick')), String(id('P_S1_Place'))])
    const s2 = motionFrom({ ev: 'teach', ts: 2, point: taught }, { points: s.points! })
    expect(pointRows(tags, s2.points!)[0]!.values).toEqual({ AX_S1_X: 150.25, AX_S1_Z: 80 })
    expect(taughtText(taught)).toBe('A. Engineer · 2026-11-30 10:15')
    expect(motionFrom({ ev: 'axes', ts: 3, list: axes }, { points: {} }).axes).toEqual(axes)
    expect(motionFrom({ ev: 'machine', ts: 3 }, { points: {} })).toEqual({})
    expect(valueText({ AX_S1_X: 150.25, AX_S1_Z: 80 })).toBe('AX_S1_X 150.25 · AX_S1_Z 80') // the teach line in N04's audit
  })

  it('U-39.17 hold-to-run: jog at once and every 100 ms while held, halt when let go; a refusal ends the hold', async () => {
    vi.useFakeTimers()
    const sent: [string, Record<string, unknown>][] = []
    let answer = { ok: true } as { ok: boolean; msg?: string }
    const refused: string[] = []
    const h = new JogHold(
      async (op, args) => {
        sent.push([op, args])
        return answer
      },
      (w) => refused.push(w)
    )
    h.press(5, -1, 12.5, 'A. Engineer')
    expect(sent).toEqual([['jog', { tag: 5, dir: -1, speed: 12.5, step: 0, user: 'A. Engineer' }]])
    await vi.advanceTimersByTimeAsync(350)
    expect(sent.filter(([op]) => op === 'jog')).toHaveLength(4) // 0, 100, 200, 300 ms
    h.release()
    expect(sent.at(-1)).toEqual(['halt', { tag: 5 }])
    expect(h.held).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(sent).toHaveLength(5) // nothing after the release
    h.release() // twice: no second halt
    expect(sent).toHaveLength(5)
    h.press(5, 1, 200, 'A. Engineer')
    answer = { ok: false, msg: 'AX_S1_Z is at its soft limit 120 — jog the other way' }
    await vi.advanceTimersByTimeAsync(100)
    expect(h.held).toBe(false)
    expect(refused).toEqual(['AX_S1_Z is at its soft limit 120 — jog the other way'])
    const n = sent.length
    await vi.advanceTimersByTimeAsync(300)
    expect(sent).toHaveLength(n)
    vi.useRealTimers()
  })
})
