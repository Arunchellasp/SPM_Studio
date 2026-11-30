import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_SHIFTS,
  EXPORT_PARTS_MAX,
  PARTS_MAX,
  buildReport,
  evalWidget,
  simProduction,
  windowsOf,
  type WidgetSpec
} from '../../shared/production'
import { duckReport, duckWidget, duckWidgets } from './duck'
import { readProduction } from './production-file'
import { reportWorkbook } from './report-xlsx'
import ExcelJS from 'exceljs'

const NOW = new Date(2026, 10, 30, 17, 23, 41).getTime()
const D = simProduction(NOW)
const W = windowsOf(DEFAULT_SHIFTS, NOW)

describe('N09 Data (step 43): DuckDB says what the rules say', () => {
  it('U-43.9 the report of every window: KPIs, parts per hour, losses, the newest parts — DuckDB = the TypeScript reference', async () => {
    for (const win of W)
      for (const recipe of ['', 'A-12 v2']) {
        const ref = buildReport(D, win, NOW, 1800, recipe)
        const duck = await duckReport(D, win, NOW, 1800, recipe)
        expect(duck.oee).toEqual(ref.oee)
        if (ref.avgCycleMs === null) expect(duck.avgCycleMs).toBeNull()
        else expect(duck.avgCycleMs).toBeCloseTo(ref.avgCycleMs, 6)
        expect(duck.perHour).toEqual(ref.perHour)
        expect(duck.losses).toEqual(ref.losses)
        expect(duck.parts).toEqual(ref.parts)
        expect(duck.recipes).toEqual(ref.recipes)
      }
    const shift = await duckReport(D, W[0]!, NOW, 1800)
    // found on the PC: the Excel file kept only the screen's newest 500 parts — it keeps every part of the window
    expect(shift.parts).toHaveLength(PARTS_MAX)
    const all = await duckReport(D, W[0]!, NOW, 1800, '', EXPORT_PARTS_MAX)
    expect(all.parts).toHaveLength(shift.oee.total)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load((await reportWorkbook(all, 'demo', 'A. Engineer')) as never)
    expect(wb.getWorksheet('Parts')!.actualRowCount).toBe(shift.oee.total + 1)
    console.log(
      `shift ${W[0]!.label}: ${shift.oee.total} parts, OEE ${(shift.oee.oee! * 100).toFixed(1)} % (A ${(shift.oee.availability! * 100).toFixed(1)} · P ${(shift.oee.performance! * 100).toFixed(1)} · Q ${(shift.oee.quality! * 100).toFixed(1)}), losses ${shift.losses.map((l) => `${l.reason} ${l.minutes}`).join(' / ')}`
    )
  })

  it('U-43.10 every widget the builder can make: DuckDB SQL = the TypeScript fold (the browser simulator’s)', async () => {
    const specs: WidgetSpec[] = []
    for (const g of ['hour', 'day', 'shift', 'recipe', 'result', 'operator', 'flow'] as const)
      for (const fn of ['count', 'avg', 'max'] as const)
        specs.push({ id: 'w', title: 't', source: 'parts', fn, column: 'cycle_ms', group: g, chart: 'bar' })
    for (const g of ['state', 'hour', 'shift'] as const)
      specs.push({ id: 'w', title: 't', source: 'states', fn: 'sum', column: 'minutes', group: g, chart: 'pie' })
    for (const g of ['code', 'priority', 'day'] as const)
      specs.push({ id: 'w', title: 't', source: 'alarms', fn: 'count', group: g, chart: 'table' })
    const all = await duckWidgets(specs, D, W[4]!, NOW, DEFAULT_SHIFTS)
    expect(await duckWidget(specs[0]!, D, W[0]!, NOW, DEFAULT_SHIFTS)).toEqual(evalWidget(specs[0]!, D, W[0]!, NOW, DEFAULT_SHIFTS))
    for (const [i, w] of specs.entries()) {
      const a = all[i]!
      const b = evalWidget(w, D, W[4]!, NOW, DEFAULT_SHIFTS)
      expect(a.map((r) => [r.key, r.label])).toEqual(b.map((r) => [r.key, r.label]))
      a.forEach((r, i) => expect(r.value).toBeCloseTo(b[i]!.value, 6))
    }
  })

  it('U-43.11 production.db as spm_rt writes it: the window’s rows, the state before the window, a foreign file refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spm-prod-'))
    try {
      const file = join(dir, 'production.db')
      const db = new DatabaseSync(file)
      db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE parts(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, flow TEXT NOT NULL, result TEXT NOT NULL, cycle_ms REAL NOT NULL, recipe TEXT NOT NULL DEFAULT '', operator TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE states(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, state TEXT NOT NULL, by TEXT NOT NULL DEFAULT '');
        CREATE TABLE alarms(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, act TEXT NOT NULL, code TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL DEFAULT '');
        INSERT INTO meta VALUES('schema', 'spm.production/1');
        INSERT INTO states(ts, state) VALUES(100, 'STOPPED'), (200, 'EXECUTE'), (900, 'STOPPED');
        INSERT INTO parts(ts, flow, result, cycle_ms) VALUES(250, 'S1_Main', 'OK', 1950), (450, 'S1_Main', 'NG', 2000), (950, 'S1_Main', 'OK', 1900);`)
      db.close()
      const r = readProduction(file, 300, 1000)
      expect(r.ok && r.data.states.map((s) => s.state)).toEqual(['EXECUTE', 'STOPPED']) // EXECUTE: the state at 300
      expect(r.ok && r.data.parts.map((p) => p.ts)).toEqual([450, 950])
      expect(readProduction(join(dir, 'none.db'), 0, 1)).toEqual({
        ok: false,
        why: `no production log yet (${join(dir, 'none.db')}) — spm_rt writes it once it runs this project`
      })
      const other = new DatabaseSync(join(dir, 'other.db'))
      other.exec("CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('schema', 'spm.production/9')")
      other.close()
      expect(readProduction(join(dir, 'other.db'), 0, 1)).toEqual({
        ok: false,
        why: `${join(dir, 'other.db')} is spm.production/9 (this studio reads spm.production/1)`
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
