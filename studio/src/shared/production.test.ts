import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SHIFTS,
  PARTS_MAX,
  buildReport,
  evalWidget,
  firstActive,
  lossesOf,
  oeeOf,
  prodConfigOf,
  shiftAt,
  spansOf,
  widgetProblem,
  widgetSql,
  windowsOf,
  type AlarmRow,
  type PartRow,
  type ProdData,
  type WidgetSpec
} from './production'

const T = (h: number, m = 0, d = 30): number => new Date(2026, 10, d, h, m, 0).getTime()
const part = (id: number, ts: number, result: 'OK' | 'NG' = 'OK', recipe = 'A-12 v2', cycle = 2000): PartRow => ({
  id,
  ts,
  flow: 'S1_Main',
  result,
  cycle_ms: cycle,
  recipe,
  operator: 'A. Engineer',
  data: '{}'
})

describe('N09 Data (step 43): the rules of the report', () => {
  it('U-43.5 config.json "production" with spm_rt’s defaults; the windows (local time, a shift over midnight); the states as spans', () => {
    expect(prodConfigOf({})).toEqual({
      enabled: true,
      db: 'data/production.db',
      partFlow: '',
      ngTag: '',
      record: [],
      idealCycleMs: null,
      shifts: DEFAULT_SHIFTS
    })
    expect(prodConfigOf({ production: { ideal_cycle_ms: 1800, record: ['AI_X'], enabled: false } })).toMatchObject({
      idealCycleMs: 1800,
      record: ['AI_X'],
      enabled: false
    })
    expect(shiftAt(DEFAULT_SHIFTS, T(13, 59))).toEqual({ shift: DEFAULT_SHIFTS[0], from: T(6), to: T(14) })
    expect(shiftAt(DEFAULT_SHIFTS, T(2, 30))).toEqual({ shift: DEFAULT_SHIFTS[2], from: T(22, 0, 29), to: T(6) }) // C began yesterday
    const w = windowsOf(DEFAULT_SHIFTS, T(17, 23))
    expect(w.map((x) => x.label)).toEqual([
      'Shift B · today 14:00 – 22:00',
      'Shift A · today 06:00 – 14:00',
      'Today',
      'Yesterday',
      'Last 7 days'
    ])
    expect([w[3]!.from, w[3]!.to, w[4]!.from]).toEqual([T(0, 0, 29), T(0), T(0, 0, 24)])
    expect(
      windowsOf(DEFAULT_SHIFTS, T(3, 0))
        .slice(0, 2)
        .map((x) => x.label)
    ).toEqual(['Shift C · yesterday 22:00 – 06:00', 'Shift B · yesterday 14:00 – 22:00'])
    const st = [
      { ts: T(13), state: 'STOPPED', by: '' },
      { ts: T(14, 30), state: 'EXECUTE', by: '' },
      { ts: T(15), state: 'HELD', by: '' }
    ]
    expect(spansOf(st, T(14), T(22), T(15, 10))).toEqual([
      { state: 'STOPPED', from: T(14), to: T(14, 30) }, // the state at the window's start
      { state: 'EXECUTE', from: T(14, 30), to: T(15) },
      { state: 'HELD', from: T(15), to: T(15, 10) } // up to now
    ])
    expect(spansOf([], T(14), T(22), T(15))).toEqual([{ state: 'OFF', from: T(14), to: T(15) }]) // nothing known: spm_rt was off
  })

  it('U-43.6 the OEE formula (the design’s numbers); what cannot be said; the losses by reason — the first alarm of a stop, slow cycles, NG', () => {
    // the design: Availability 92.4 % · Performance 88.1 % · Quality 98.9 % → OEE 80.5 %
    const o = oeeOf(480 * 60000, 443.52 * 60000, 1248, 1234, 18742)
    expect([o.availability, o.performance, o.quality].map((x) => +(x! * 100).toFixed(1))).toEqual([92.4, 87.9, 98.9])
    const d = oeeOf(1000, 924, 1000, 989, 0.814)
    expect(+(d.oee! * 100).toFixed(1)).toBe(+(0.924 * 0.881 * 0.989 * 100).toFixed(1)) // A × P × Q
    expect(oeeOf(0, 0, 0, 0, 1800)).toMatchObject({ availability: null, performance: null, quality: null, oee: null })
    expect(oeeOf(1000, 500, 3, 3, null)).toMatchObject({ availability: 0.5, performance: null, quality: 1, oee: null })
    const alarms: AlarmRow[] = [
      { ts: T(14, 10), act: 'raise', code: 'W0310', text: 'Glue low', priority: 3, by: '' },
      { ts: T(14, 20), act: 'raise', code: 'E1202', text: 'Plasma lost', priority: 1, by: '' },
      { ts: T(14, 25), act: 'clear', code: 'W0310', text: '', priority: 3, by: '' }
    ]
    expect(firstActive(alarms, T(14, 21))!.code).toBe('W0310') // raised first, still on
    expect(firstActive(alarms, T(14, 26))!.code).toBe('E1202')
    const spans = [
      { state: 'EXECUTE', from: T(14), to: T(14, 20) },
      { state: 'ABORTED', from: T(14, 20), to: T(14, 26) },
      { state: 'STOPPED', from: T(14, 26), to: T(14, 30) },
      { state: 'OFF', from: T(14, 30), to: T(15) },
      { state: 'EXECUTE', from: T(15), to: T(15, 40) }
    ]
    const oe = oeeOf(90 * 60000, 60 * 60000, 1500, 1490, 2000)
    expect(lossesOf(spans, alarms, oe, 2000)).toEqual([
      { reason: 'Slow cycles', minutes: 10 }, // 60 min run − 1500 × 2 s
      { reason: 'W0310 Glue low', minutes: 6 }, // the stop began while W0310 was the first one on
      { reason: 'E1202 Plasma lost', minutes: 4 }, // the STOPPED span began after W0310 cleared
      { reason: 'NG parts', minutes: 0.3 } // 10 × 2 s
    ])
  })

  it('U-43.7 the report: parts per hour against the target, the recipe filter, the newest parts first (at most 500), the recipes', () => {
    const parts = [part(1, T(14, 5)), part(2, T(14, 50), 'NG'), part(3, T(15, 10), 'OK', 'B-04 v1'), part(4, T(16, 1))]
    const d: ProdData = { parts, states: [{ ts: T(13), state: 'EXECUTE', by: '' }], alarms: [] }
    const win = windowsOf(DEFAULT_SHIFTS, T(16, 30))[0]!
    const r = buildReport(d, win, T(16, 30), 1800)
    expect(r.perHour.map((h) => [h.label, h.count, h.ng, h.target])).toEqual([
      ['14:00', 2, 1, 2000],
      ['15:00', 1, 0, 2000],
      ['16:00', 1, 0, 1000] // the hour is half over
    ])
    expect([r.oee.total, r.oee.good, r.oee.availability, r.parts.map((p) => p.id), r.recipes]).toEqual([
      4,
      3,
      1,
      [4, 3, 2, 1],
      ['A-12 v2', 'B-04 v1']
    ])
    const a = buildReport(d, win, T(16, 30), 1800, 'B-04 v1')
    expect([a.oee.total, a.recipes]).toEqual([1, ['A-12 v2', 'B-04 v1']]) // the list stays: the filter can be changed back
    const many: ProdData = { ...d, parts: Array.from({ length: 700 }, (_, i) => part(i + 1, T(14) + i * 1000)) }
    expect(buildReport(many, win, T(16, 30), 1800).parts).toHaveLength(PARTS_MAX)
    // found on the PC: spm_rt started at 15:30 — the hours before have no target, the machine was off
    const late: ProdData = { ...d, states: [{ ts: T(15, 30), state: 'STOPPED', by: '' }] }
    expect(buildReport(late, win, T(16, 30), 1800).perHour.map((h) => h.target)).toEqual([0, 1000, 1000])
  })

  it('U-43.8 the dashboard builder’s rules: what a widget needs (in words); only known names in the SQL; the TypeScript fold', () => {
    const w: WidgetSpec = {
      id: 'w1',
      title: 'Cycle by recipe',
      source: 'parts',
      fn: 'avg',
      column: 'cycle_ms',
      group: 'recipe',
      chart: 'bar'
    }
    expect(widgetProblem(w)).toBe('')
    expect(widgetProblem({ ...w, title: ' ' })).toBe('Give the widget a title')
    expect(widgetProblem({ ...w, column: undefined })).toBe('Average of which column?')
    expect(widgetProblem({ ...w, column: 'id; DROP TABLE parts' })).toBe('Average of which column?')
    expect(widgetProblem({ ...w, group: 'code' })).toBe('Parts cannot be grouped by Alarm')
    expect(() => widgetSql({ ...w, group: 'code' }, DEFAULT_SHIFTS)).toThrow('Parts cannot be grouped by Alarm')
    expect(widgetSql(w, DEFAULT_SHIFTS)).toBe(
      'SELECT recipe AS k, CAST(avg(cycle_ms) AS DOUBLE) AS v FROM parts WHERE ts >= $from AND ts < $to GROUP BY k ORDER BY k'
    )
    expect(widgetSql({ ...w, group: 'shift', fn: 'count' }, DEFAULT_SHIFTS)).toContain(
      "CASE WHEN (((ts + $off) % 86400000) / 60000) >= 360 AND (((ts + $off) % 86400000) / 60000) < 840 THEN 'A'"
    )
    const d: ProdData = {
      parts: [part(1, T(14, 5), 'OK', 'A', 1000), part(2, T(14, 6), 'OK', 'B', 3000), part(3, T(23, 6), 'OK', 'A', 2000)],
      states: [],
      alarms: []
    }
    const win = windowsOf(DEFAULT_SHIFTS, T(23, 30))[2]! // today
    expect(evalWidget(w, d, win, T(23, 30), DEFAULT_SHIFTS)).toEqual([
      { key: 'A', label: 'A', value: 1500 },
      { key: 'B', label: 'B', value: 3000 }
    ])
    expect(evalWidget({ ...w, fn: 'count', group: 'shift' }, d, win, T(23, 30), DEFAULT_SHIFTS).map((r) => [r.label, r.value])).toEqual([
      ['Shift B', 2],
      ['Shift C', 1]
    ])
  })
})
