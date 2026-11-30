/**
 * Step 43 · N09 Export report: the shift report as an Excel workbook (the roadmap's "done when": a shift report exported
 * to Excel). Sheets: Summary (the KPIs of the design), Output per hour, Losses, Parts (traceability), Alarms.
 */
import ExcelJS from 'exceljs'
import { pct, type Report } from '../../shared/production'

const fmtTime = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export async function reportWorkbook(r: Report, project: string, user: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'SPM Studio'
  wb.created = new Date(r.now)
  const head = (ws: ExcelJS.Worksheet, cols: { header: string; key: string; width: number }[]): void => {
    ws.columns = cols
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2C3E50' } }
    ws.views = [{ state: 'frozen', ySplit: 1 }]
  }
  const s = wb.addWorksheet('Summary')
  s.columns = [
    { key: 'a', width: 28 },
    { key: 'b', width: 44 }
  ]
  const o = r.oee
  const rows: [string, string | number][] = [
    ['Shift report', `${project} · ${r.window.label}`],
    ['From', fmtTime(r.window.from)],
    ['To', fmtTime(Math.min(r.window.to, r.now))],
    ['Recipe', r.recipe || 'all'],
    ['Exported', `${fmtTime(r.now)} by ${user}`],
    ['', ''],
    ['OEE', pct(o.oee)],
    ['Availability', pct(o.availability)],
    ['Performance', pct(o.performance)],
    ['Quality', pct(o.quality)],
    ['Output (pcs)', o.total],
    ['Good (pcs)', o.good],
    ['NG (pcs)', o.total - o.good],
    ['Avg cycle (s)', r.avgCycleMs === null ? '—' : Math.round(r.avgCycleMs) / 1000],
    ['Planned time (min)', Math.round(o.plannedMs / 6000) / 10],
    ['Run time (min)', Math.round(o.runMs / 6000) / 10],
    ...(o.performance !== null && o.performance > 1
      ? ([['Note', 'Performance over 100 %: the machine ran faster than production.ideal_cycle_ms — the ideal cycle is set too slow']] as [
          string,
          string
        ][])
      : [])
  ]
  rows.forEach(([a, b]) => s.addRow({ a, b }))
  s.getRow(1).font = { bold: true, size: 14 }
  for (let i = 7; i <= 10; i++) s.getRow(i).font = { bold: true }

  const h = wb.addWorksheet('Output per hour')
  head(h, [
    { header: 'Hour', key: 'hour', width: 10 },
    { header: 'Parts', key: 'count', width: 10 },
    { header: 'NG', key: 'ng', width: 8 },
    { header: 'Target', key: 'target', width: 10 }
  ])
  r.perHour.forEach((x) => h.addRow({ hour: x.label, count: x.count, ng: x.ng, target: x.target ?? '' }))

  const l = wb.addWorksheet('Losses')
  head(l, [
    { header: 'Reason', key: 'reason', width: 60 },
    { header: 'Minutes', key: 'minutes', width: 12 }
  ])
  r.losses.forEach((x) => l.addRow(x))

  const p = wb.addWorksheet('Parts')
  const keys = [...new Set(r.parts.flatMap((x) => Object.keys(safeJson(x.data))))]
  head(p, [
    { header: 'Part', key: 'id', width: 9 },
    { header: 'Time', key: 'time', width: 20 },
    { header: 'Result', key: 'result', width: 8 },
    { header: 'Cycle (s)', key: 'cycle', width: 10 },
    { header: 'Recipe', key: 'recipe', width: 12 },
    { header: 'Operator', key: 'operator', width: 18 },
    ...keys.map((k) => ({ header: k, key: `d_${k}`, width: Math.max(12, k.length + 2) }))
  ])
  for (const x of r.parts) {
    const d = safeJson(x.data)
    p.addRow({
      id: x.id,
      time: fmtTime(x.ts),
      result: x.result,
      cycle: Math.round(x.cycle_ms) / 1000,
      recipe: x.recipe,
      operator: x.operator,
      ...Object.fromEntries(keys.map((k) => [`d_${k}`, d[k] ?? '']))
    })
  }
  const a = wb.addWorksheet('Alarms')
  head(a, [
    { header: 'Time', key: 'time', width: 20 },
    { header: 'Code', key: 'code', width: 10 },
    { header: 'P', key: 'priority', width: 4 },
    { header: 'Message', key: 'text', width: 60 }
  ])
  r.alarms.forEach((x) => a.addRow({ time: fmtTime(x.ts), code: x.code, priority: x.priority, text: x.text }))
  return Buffer.from(await wb.xlsx.writeBuffer())
}
function safeJson(s: string): Record<string, string | number | boolean> {
  try {
    const v = JSON.parse(s) as unknown
    return v && typeof v === 'object' ? (v as Record<string, string | number | boolean>) : {}
  } catch {
    return {}
  }
}
