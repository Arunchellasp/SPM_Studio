import { useEffect, useMemo, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { Field } from '../../components/field.view'
import { Segmented } from '../../components/segmented.view'
import { Select } from '../../components/select.view'
import { Table, type Column } from '../../components/table.view'
import { Tabs } from '../../components/tabs.view'
import type { DataInfo } from '@shared/ipc'
import type { Dashboard, PartRow, Report, WidgetRow, WidgetSpec } from '@shared/production'
import { toast } from '../../stores/feedback.store'
import { useProject } from '../../stores/project.store'
import { useUi } from '../../stores/ui.store'
import { EChart } from './echart.view'
import {
  CHART_OPTIONS,
  FN_OPTIONS,
  SOURCE_OPTIONS,
  columnOptions,
  dataKeys,
  dataOf,
  editView,
  editWidget,
  exportView,
  groupOptions,
  hourChart,
  kpis,
  lossChart,
  newWidget,
  round,
  timeText,
  valueText,
  widgetChart,
  widgetLine,
  widgetWhy
} from './data'
import './data.css'

const REFRESH_MS = 10_000

/**
 * N09 Data › Production, OEE and traceability (Improved design › N09): filter once (window, recipe), the KPIs, output per
 * hour against the target, the losses, the part traceability; Export report (.xlsx); a Dashboard tab with the builder
 * (source · function · column · group · chart, saved as dashboards.json).
 * Step 43: spm_rt writes production.db; main reads it in the data worker (DuckDB).
 */
export function DataScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const project = useProject((s) => s.project)
  const openProject = useProject((s) => s.open)
  const role = useUi((s) => s.userRole)
  const user = useUi((s) => s.userName)
  const [info, setInfo] = useState<DataInfo | null>(null)
  const [win, setWin] = useState('shift')
  const [recipe, setRecipe] = useState('')
  const [report, setReport] = useState<Report | null>(null)
  const [why, setWhy] = useState('')
  const [tab, setTab] = useState('report')

  useEffect(() => {
    let live = true
    const run = (): Promise<void> =>
      window.spm.data.info().then(async (i) => {
        const r = i.ok ? await window.spm.data.report({ window: win, recipe }) : null
        if (!live) return
        setInfo(i)
        if (r?.ok) {
          setReport(r.report)
          setWhy('')
        } else {
          setReport(null)
          setWhy(r ? r.why : (i.why ?? ''))
        }
      })
    void run()
    const t = setInterval(() => void run(), REFRESH_MS)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [win, recipe, project])

  const ev = exportView('n/a', role, report)
  const onExport = async (): Promise<void> => {
    const r = await window.spm.data.exportReport({ window: win, recipe, user })
    if (r.ok) toast(`Report exported to ${r.file}`, 'done')
    else if (!r.cancelled) toast(`Not exported: ${r.errors[0] ?? 'unknown reason'}`, 'error', 8000)
  }

  if (!project && info && !info.ok && /Open a project/.test(info.why ?? ''))
    return (
      <div className="n09">
        <h1 className="sr-only-h1">
          {screen.code} {screen.title}
        </h1>
        <Card title="Data" className="n09-empty">
          <p>{info.why}.</p>
          <Button variant="primary" onClick={() => void openProject()}>
            Open project…
          </Button>
        </Card>
      </div>
    )

  return (
    <div className="n09">
      <h1 className="sr-only-h1">
        {screen.code} {screen.title}
      </h1>
      <div className="n09-filter" role="group" aria-label="Filter">
        <Select
          label="Window"
          value={win}
          options={(info?.windows ?? []).map((w) => ({ value: w.key, label: w.label }))}
          onChange={(e) => setWin(e.target.value)}
        />
        <Select
          label="Recipe"
          value={recipe}
          options={[{ value: '', label: 'Recipe: all' }, ...(report?.recipes ?? []).map((r) => ({ value: r, label: r }))]}
          onChange={(e) => setRecipe(e.target.value)}
        />
        <span className="n09-src" data-testid="data-source">
          {info?.db ? `from ${info.db}` : ''}
        </span>
        <Button variant="primary" disabled={!ev.enabled} title={ev.why} onClick={() => void onExport()}>
          Export report
        </Button>
      </div>
      {why && (
        <p className="n09-why" data-testid="data-why">
          {why}
        </p>
      )}
      <Tabs
        label="Data views"
        className="n09-tabs"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'report', label: 'Shift report', content: report ? <ReportView r={report} /> : null },
          { id: 'dash', label: 'Dashboard', content: tab === 'dash' ? <DashboardView win={win} /> : null }
        ]}
      />
    </div>
  )
}

function ReportView({ r }: { r: Report }): React.JSX.Element {
  const keys = useMemo(() => dataKeys(r), [r])
  const cols: Column<PartRow>[] = [
    { key: 'id', header: 'Part', width: 80, render: (p) => String(p.id) },
    { key: 'ts', header: 'Time', width: 100, render: (p) => timeText(p.ts) },
    {
      key: 'res',
      header: 'Result',
      width: 80,
      render: (p) => <span className={p.result === 'NG' ? 'n09-ng' : 'n09-ok'}>{p.result}</span>
    },
    { key: 'cyc', header: 'Cycle', width: 90, render: (p) => `${(p.cycle_ms / 1000).toFixed(2)} s` },
    { key: 'rec', header: 'Recipe', width: 110, render: (p) => p.recipe || '—' },
    ...keys.map((k) => ({ key: `d_${k}`, header: k, width: 150, render: (p: PartRow) => valueText(dataOf(p.data)[k]) })),
    { key: 'op', header: 'Operator', width: 140, align: 'left' as const, render: (p) => p.operator || '—' }
  ]
  return (
    <div className="n09-report">
      <div className="n09-kpis">
        {kpis(r).map((k) => (
          <div key={k.id} className={`n09-kpi n09-kpi-${k.id}`} data-testid={`kpi-${k.id}`}>
            <span className="n09-kpi-label">{k.label}</span>
            <span className="n09-kpi-value">{k.value}</span>
            <span className="n09-kpi-note">{k.note}</span>
          </div>
        ))}
      </div>
      <div className="n09-charts">
        <Card title="Output per hour vs target">
          <EChart option={hourChart(r)} label="Output per hour vs target" />
        </Card>
        <Card title="Losses (minutes)">
          <EChart option={lossChart(r)} label="Losses in minutes" />
        </Card>
      </div>
      <Card title={`Part traceability (${r.parts.length < r.oee.total ? `newest ${r.parts.length} of ${r.oee.total}` : r.parts.length})`}>
        <div className="n09-scroll">
          <Table
            label="Part traceability"
            columns={cols}
            rows={r.parts}
            rowKey={(p) => String(p.id)}
            striped
            empty="No parts in this window"
          />
        </div>
      </Card>
    </div>
  )
}

function DashboardView({ win }: { win: string }): React.JSX.Element {
  const role = useUi((s) => s.userRole)
  const ed = editView(role)
  const [dash, setDash] = useState<Dashboard | null>(null)
  const [rows, setRows] = useState<WidgetRow[][]>([])
  const [draft, setDraft] = useState<WidgetSpec | null>(null)
  const [preview, setPreview] = useState<WidgetRow[] | null>(null)
  const [why, setWhy] = useState('')
  useEffect(() => {
    void window.spm.data.dashboards().then(setDash)
  }, [])
  useEffect(() => {
    if (!dash?.widgets.length) return
    void window.spm.data.widgets({ window: win, widgets: dash.widgets }).then((r) => {
      if (r.ok) setRows(r.rows)
      else setWhy(r.why)
    })
  }, [dash, win])
  useEffect(() => {
    if (!draft || widgetWhy(draft)) return
    void window.spm.data.widgets({ window: win, widgets: [draft] }).then((r) => setPreview(r.ok ? r.rows[0]! : null))
  }, [draft, win])
  const save = async (d: Dashboard): Promise<boolean> => {
    const r = await window.spm.data.saveDashboards(d)
    if (!r.ok) {
      toast(`Not saved: ${r.errors[0]}`, 'error', 8000)
      return false
    }
    setDash(d)
    return true
  }
  if (!dash) return <p className="n09-note">Loading…</p>
  const set = (p: Partial<WidgetSpec>): void => setDraft((d) => (d ? editWidget(d, p) : d))
  const dw = draft ? widgetWhy(draft) : ''
  return (
    <div className="n09-dash">
      <div className="n09-dash-bar">
        <span className="n09-note">
          {dash.widgets.length
            ? `${dash.widgets.length} widget${dash.widgets.length === 1 ? '' : 's'} · dashboards.json of the project`
            : 'No widgets yet.'}
        </span>
        <Button disabled={!ed.enabled || !!draft} title={ed.why} onClick={() => setDraft(newWidget(dash.widgets.length))}>
          + Add widget
        </Button>
      </div>
      {why && <p className="n09-why">{why}</p>}
      {draft && (
        <Card title="New widget" className="n09-builder">
          <div className="n09-builder-form" role="group" aria-label="Widget builder">
            <Field label="Title" value={draft.title} onChange={(e) => set({ title: e.target.value })} />
            <Select
              label="Source"
              value={draft.source}
              options={SOURCE_OPTIONS}
              onChange={(e) => set({ source: e.target.value as WidgetSpec['source'] })}
            />
            <Select
              label="Function"
              value={draft.fn}
              options={FN_OPTIONS}
              onChange={(e) => set({ fn: e.target.value as WidgetSpec['fn'] })}
            />
            {draft.fn !== 'count' && (
              <Select
                label="Column"
                value={draft.column ?? ''}
                options={columnOptions(draft.source)}
                onChange={(e) => set({ column: e.target.value })}
              />
            )}
            <Select
              label="Group by"
              value={draft.group}
              options={groupOptions(draft.source)}
              onChange={(e) => set({ group: e.target.value as WidgetSpec['group'] })}
            />
            <Segmented label="Chart" value={draft.chart} options={CHART_OPTIONS} onChange={(v) => set({ chart: v })} />
          </div>
          <p className="n09-note" data-testid="builder-line">
            {dw || widgetLine(draft)}
          </p>
          {preview && !dw && <WidgetBody w={draft} rows={preview} testid="preview" />}
          <div className="n09-builder-acts">
            <Button
              variant="primary"
              disabled={!!dw}
              title={dw || undefined}
              onClick={() => void save({ ...dash, widgets: [...dash.widgets, draft] }).then((ok) => ok && setDraft(null))}
            >
              Save widget
            </Button>
            <Button onClick={() => setDraft(null)}>Cancel</Button>
          </div>
        </Card>
      )}
      <div className="n09-widgets">
        {dash.widgets.map((w, i) => (
          <Card
            key={w.id}
            title={w.title}
            className="n09-widget"
            actions={
              <Button
                size="sm"
                disabled={!ed.enabled}
                title={ed.why}
                aria-label={`Remove ${w.title}`}
                onClick={() => void save({ ...dash, widgets: dash.widgets.filter((x) => x.id !== w.id) })}
              >
                Remove
              </Button>
            }
          >
            <p className="n09-note">{widgetLine(w)}</p>
            <WidgetBody w={w} rows={rows[i] ?? []} testid={`widget-${i}`} />
          </Card>
        ))}
      </div>
    </div>
  )
}

function WidgetBody({ w, rows, testid }: { w: WidgetSpec; rows: WidgetRow[]; testid: string }): React.JSX.Element {
  if (w.chart === 'table') {
    const cols: Column<WidgetRow>[] = [
      { key: 'k', header: 'Group', width: 200, align: 'left', render: (r) => r.label },
      { key: 'v', header: 'Value', width: 120, render: (r) => String(round(r.value)) }
    ]
    return (
      <div data-testid={testid}>
        <Table label={w.title} columns={cols} rows={rows} rowKey={(r) => String(r.key)} striped empty="No rows in this window" />
      </div>
    )
  }
  return (
    <div data-testid={testid}>
      <EChart option={widgetChart(w, rows)} height={220} label={w.title} />
    </div>
  )
}
