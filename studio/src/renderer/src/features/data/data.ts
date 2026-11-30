/**
 * N09 Data (Improved design › N09 'Production, OEE and traceability (one screen, filter once)').
 * Step 43: the logic of the screen without React — the KPI cards, the traceability columns, the chart options, and the
 * dashboard builder's lists and views.
 */
import type { LinkState } from '@shared/ipc'
import { may, type Role } from '@shared/roles'
import {
  FN_LABEL,
  GROUP_LABEL,
  SOURCES,
  pcs,
  pct,
  secs,
  widgetProblem,
  type Report,
  type WidgetChart,
  type WidgetFn,
  type WidgetGroup,
  type WidgetRow,
  type WidgetSource,
  type WidgetSpec
} from '@shared/production'

export interface Kpi {
  id: string
  label: string
  value: string
  /** a word under the value: what it is made of */
  note: string
}
export function kpis(r: Report): Kpi[] {
  const o = r.oee
  const min = (ms: number): string => `${Math.round(ms / 60000)} min`
  return [
    { id: 'oee', label: 'OEE', value: pct(o.oee), note: 'Availability × Performance × Quality' },
    { id: 'availability', label: 'Availability', value: pct(o.availability), note: `run ${min(o.runMs)} of ${min(o.plannedMs)} planned` },
    {
      id: 'performance',
      label: 'Performance',
      value: pct(o.performance),
      note:
        o.performance === null
          ? 'set production.ideal_cycle_ms'
          : o.performance > 1
            ? 'faster than the ideal cycle: check production.ideal_cycle_ms'
            : 'ideal cycle × parts / run time'
    },
    { id: 'quality', label: 'Quality', value: pct(o.quality), note: `${o.total - o.good} NG of ${o.total}` },
    { id: 'output', label: 'Output', value: pcs(o.total), note: `${o.good} good` },
    { id: 'cycle', label: 'Avg cycle', value: secs(r.avgCycleMs), note: 'Start to END of the part flow' }
  ]
}

/** the traceability columns: the fixed ones and the values config "record" keeps with each part */
export function dataKeys(r: Report): string[] {
  const keys = new Set<string>()
  for (const p of r.parts)
    try {
      Object.keys(JSON.parse(p.data) as object).forEach((k) => keys.add(k))
    } catch {
      /* a part without values */
    }
  return [...keys]
}
export function dataOf(json: string): Record<string, unknown> {
  try {
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return {}
  }
}
export const valueText = (v: unknown): string =>
  v === undefined || v === null ? '—' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v)
export const timeText = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function exportView(link: LinkState | 'n/a', role: Role, r: Report | null): { enabled: boolean; why?: string } {
  void link // the report comes from production.db: no runtime needed
  if (!may(role, 'data:export')) return { enabled: false, why: `Your role (${role}) may not export reports` }
  if (!r) return { enabled: false, why: 'No production data' }
  return { enabled: true }
}
export function editView(role: Role): { enabled: boolean; why?: string } {
  return may(role, 'dashboard:edit') ? { enabled: true } : { enabled: false, why: `Your role (${role}) may not change dashboards` }
}

// ------------------------------------------------------------------ the builder
export const SOURCE_OPTIONS = (Object.keys(SOURCES) as WidgetSource[]).map((v) => ({ value: v, label: SOURCES[v].label }))
export const FN_OPTIONS = (Object.keys(FN_LABEL) as WidgetFn[]).map((v) => ({ value: v, label: FN_LABEL[v] }))
export const groupOptions = (s: WidgetSource): { value: WidgetGroup; label: string }[] =>
  SOURCES[s].groups.map((g) => ({ value: g, label: GROUP_LABEL[g] }))
export const columnOptions = (s: WidgetSource): { value: string; label: string }[] =>
  Object.entries(SOURCES[s].columns).map(([value, label]) => ({ value, label }))
export const CHART_OPTIONS: { value: WidgetChart; label: string }[] = [
  { value: 'bar', label: 'Bar' },
  { value: 'line', label: 'Line' },
  { value: 'pie', label: 'Pie' },
  { value: 'table', label: 'Table' }
]
/** a new widget: parts per hour, as a bar chart */
export const newWidget = (n: number): WidgetSpec => ({
  id: `w${Date.now().toString(36)}${n}`,
  title: 'Parts per hour',
  source: 'parts',
  fn: 'count',
  group: 'hour',
  chart: 'bar'
})
/** a change in the builder keeps the widget valid: a source change picks its first column / group when needed */
export function editWidget(w: WidgetSpec, patch: Partial<WidgetSpec>): WidgetSpec {
  const n = { ...w, ...patch }
  const src = SOURCES[n.source]
  if ((patch.source && patch.source !== w.source && !patch.group) || !src.groups.includes(n.group)) n.group = src.groups[0]! // a new source: its first group
  if (n.fn === 'count') delete n.column
  else if (!n.column || !(n.column in src.columns)) n.column = Object.keys(src.columns)[0]
  return n
}
export const widgetWhy = (w: WidgetSpec): string => widgetProblem(w)
/** "Count of parts by hour" */
export function widgetLine(w: WidgetSpec): string {
  const what =
    w.fn === 'count'
      ? `Count of ${SOURCES[w.source].label.toLowerCase()}`
      : `${FN_LABEL[w.fn]} ${SOURCES[w.source].columns[w.column!]?.toLowerCase()}`
  return `${what} by ${GROUP_LABEL[w.group].toLowerCase()}`
}

// ------------------------------------------------------------------ chart options (ECharts)
const INK = '#5B6672'
const GRID = 'rgba(128,128,128,.18)'
export const BLUE = '#2563A6'
export function hourChart(r: Report): Record<string, unknown> {
  return {
    animation: false,
    grid: { left: 44, right: 16, top: 24, bottom: 28 },
    tooltip: { trigger: 'axis' },
    legend: { data: ['Parts', 'Target'], right: 8, top: 0, textStyle: { color: INK } },
    xAxis: { type: 'category', data: r.perHour.map((h) => h.label), axisLabel: { color: INK } },
    yAxis: { type: 'value', axisLabel: { color: INK }, splitLine: { lineStyle: { color: GRID } } },
    series: [
      { name: 'Parts', type: 'bar', data: r.perHour.map((h) => h.count), itemStyle: { color: BLUE } },
      {
        name: 'Target',
        type: 'line',
        symbol: 'circle',
        symbolSize: 7,
        data: r.perHour.map((h) => h.target),
        itemStyle: { color: '#D3312B' },
        lineStyle: { color: '#D3312B', type: 'dashed' }
      }
    ]
  }
}
export function lossChart(r: Report): Record<string, unknown> {
  const l = [...r.losses].slice(0, 8).reverse()
  return {
    animation: false,
    grid: { left: 8, right: 40, top: 8, bottom: 8, containLabel: true },
    tooltip: { trigger: 'item', formatter: '{b}: {c} min' },
    xAxis: { type: 'value', axisLabel: { color: INK }, splitLine: { lineStyle: { color: GRID } } },
    yAxis: {
      type: 'category',
      data: l.map((x) => (x.reason.length > 34 ? x.reason.slice(0, 33) + '…' : x.reason)),
      axisLabel: { color: INK }
    },
    series: [
      {
        type: 'bar',
        data: l.map((x) => x.minutes),
        itemStyle: { color: '#F28C28' },
        label: { show: true, position: 'right', formatter: '{c}', color: INK }
      }
    ]
  }
}
export function widgetChart(w: WidgetSpec, rows: WidgetRow[]): Record<string, unknown> {
  if (w.chart === 'pie')
    return {
      animation: false,
      tooltip: { trigger: 'item' },
      series: [
        { type: 'pie', radius: ['35%', '70%'], data: rows.map((r) => ({ name: r.label, value: round(r.value) })), label: { color: INK } }
      ]
    }
  return {
    animation: false,
    grid: { left: 48, right: 16, top: 16, bottom: 28 },
    tooltip: { trigger: 'axis' },
    xAxis: { type: 'category', data: rows.map((r) => r.label), axisLabel: { color: INK } },
    yAxis: { type: 'value', axisLabel: { color: INK }, splitLine: { lineStyle: { color: GRID } } },
    series: [{ type: w.chart === 'line' ? 'line' : 'bar', data: rows.map((r) => round(r.value)), itemStyle: { color: BLUE } }]
  }
}
export const round = (x: number): number => Math.round(x * 100) / 100
