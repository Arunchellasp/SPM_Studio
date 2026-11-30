import { describe, expect, it } from 'vitest'
import { DEFAULT_SHIFTS, buildReport, simProduction, windowsOf, type WidgetSpec } from '@shared/production'
import { dataKeys, editView, editWidget, exportView, kpis, widgetLine } from './data'

describe('N09 (step 43): what the screen shows and allows', () => {
  it('U-43.12 the KPI cards, the traceability columns, the builder keeping a widget valid, who may export and edit', () => {
    const now = new Date(2026, 10, 30, 17, 23, 41).getTime()
    const r = buildReport(simProduction(now), windowsOf(DEFAULT_SHIFTS, now)[0]!, now, 1800)
    const k = kpis(r)
    expect(k.map((x) => x.label)).toEqual(['OEE', 'Availability', 'Performance', 'Quality', 'Output', 'Avg cycle']) // the design's six
    expect(k[0]!.value).toMatch(/^\d+\.\d %$/)
    expect(k[4]!.value).toMatch(/^[\d ]+ pcs$/)
    expect(k[3]!.note).toMatch(/^\d+ NG of \d+$/)
    expect(k[2]!.note).toBe('ideal cycle × parts / run time')
    // found on the PC: a 0.5 s machine with ideal_cycle_ms 1800 → Performance 351 %; the card says why
    expect(kpis(buildReport(simProduction(now), windowsOf(DEFAULT_SHIFTS, now)[0]!, now, 9000))[2]!.note).toBe(
      'faster than the ideal cycle: check production.ideal_cycle_ms'
    )
    expect(dataKeys(r)).toEqual(['AI_Sealer_Temp', 'AO_Dispense_Pressure', 'RP_SealTime'])
    const w: WidgetSpec = { id: 'w', title: 'T', source: 'parts', fn: 'count', group: 'recipe', chart: 'bar' }
    expect(editWidget(w, { source: 'states' })).toMatchObject({ group: 'state' }) // a new source: its first group
    expect(editWidget(w, { fn: 'avg' })).toMatchObject({ column: 'cycle_ms' })
    expect(editWidget({ ...w, fn: 'avg', column: 'cycle_ms' }, { fn: 'count' }).column).toBeUndefined()
    expect(widgetLine({ ...w, fn: 'avg', column: 'cycle_ms' })).toBe('Average cycle time (ms) by recipe')
    expect(widgetLine({ ...w, source: 'alarms', group: 'code' })).toBe('Count of alarms raised by alarm')
    expect(exportView('n/a', 'Operator', r)).toEqual({ enabled: true })
    expect(exportView('n/a', 'Viewer', r)).toEqual({ enabled: false, why: 'Your role (Viewer) may not export reports' })
    expect(exportView('n/a', 'Engineer', null)).toEqual({ enabled: false, why: 'No production data' })
    expect(editView('Operator')).toEqual({ enabled: false, why: 'Your role (Operator) may not change dashboards' })
    expect(editView('Technician').enabled).toBe(true)
  })
})
