import { useMemo, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { Field } from '../../components/field.view'
import { Segmented } from '../../components/segmented.view'
import { Select } from '../../components/select.view'
import { Table, type Column } from '../../components/table.view'
import { TRACE_MAX, stepTable, traceCsv, type StepRow, type TraceSignal } from '@shared/trace'
import { useLive } from '../../stores/live.store'
import { useProject } from '../../stores/project.store'
import { startRecording, stopRecording, useTrace } from '../../stores/trace.store'
import { useUi } from '../../stores/ui.store'
import { toast } from '../../stores/feedback.store'
import { Scope } from './scope.view'
import {
  DEFAULT_SPEC,
  clockMs,
  defaultPick,
  keyOf,
  laneColor,
  msText,
  rateText,
  recordSpec,
  recordView,
  shareText,
  statusText,
  traceProject,
  type UiSpec
} from './trace'
import './trace.css'

/**
 * N08 Trace › Scope (Improved design › N08): pick signals, a trigger, the pre-trigger and the record length; Record
 * arms it; the scope shows every cycle (1 kHz) as stacked lanes; the step table finds the bottleneck; Export CSV.
 * Step 42: spm_rt samples up to 8 signals every cycle and sends them as binary frames (shared/trace.ts).
 */
export function TraceScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const project = useProject((s) => s.project)
  const openProject = useProject((s) => s.open)
  const tp = useMemo(() => traceProject(project?.tags, project?.program), [project])
  const [picked, setPicked] = useState<string[] | null>(null)
  const keys = picked ?? defaultPick(tp.signals)
  const chosen = keys.map((k) => tp.signals.find((s) => keyOf(s) === k)).filter((s): s is TraceSignal => !!s)
  const firstBool = chosen.find((s) => s.kind === 'tag' && s.bool)
  const [ui, setUi] = useState<UiSpec>({
    trigger: '',
    edge: 'rising',
    level: '0',
    preS: String(DEFAULT_SPEC.preS),
    lengthS: String(DEFAULT_SPEC.lengthS)
  })
  /** null = not chosen yet: the first BOOL signal, rising (the design: 'Plasma.Ready falling edge') */
  const [trigChoice, setTrigChoice] = useState<string | null>(null)
  const want = trigChoice ?? (firstBool ? keyOf(firstBool) : '')
  const trigger = chosen.some((x) => keyOf(x) === want) ? want : ''
  const spec = recordSpec({ ...ui, trigger }, chosen)
  const link = useLive((s) => s.status.link)
  const role = useUi((s) => s.userRole)
  const t = useTrace()
  const rv = recordView(link, role, chosen.length, spec)
  const busy = t.phase !== 'idle'

  if (!project)
    return (
      <div className="n08">
        <h1 className="sr-only-h1">
          {screen.code} {screen.title}
        </h1>
        <Card title="Trace" className="n08-empty">
          <p>Open a project to trace its signals and steps.</p>
          <Button variant="primary" onClick={() => void openProject()}>
            Open project…
          </Button>
        </Card>
      </div>
    )

  const toggle = (k: string): void => {
    setPicked(keys.includes(k) ? keys.filter((x) => x !== k) : [...keys, k])
    if (trigChoice === null) setTrigChoice(trigger) // the default trigger stays when the list changes
  }
  const set = (patch: Partial<UiSpec>): void => {
    if (patch.trigger !== undefined) setTrigChoice(patch.trigger)
    setUi({ ...ui, ...patch })
  }
  const trigSig = chosen.find((s) => keyOf(s) === trigger)
  const trigBool = !!trigSig && trigSig.kind === 'tag' && trigSig.bool

  return (
    <div className="n08">
      <h1 className="sr-only-h1">
        {screen.code} {screen.title}
      </h1>
      <Card title="Signals" className="n08-side">
        <ul className="n08-sigs" aria-label="Signals to trace">
          {tp.signals.map((s) => {
            const k = keyOf(s)
            const on = keys.includes(k)
            const i = keys.indexOf(k)
            const full = !on && keys.length >= TRACE_MAX
            return (
              <li key={k}>
                <label title={full ? `At most ${TRACE_MAX} signals` : undefined}>
                  <input type="checkbox" aria-label={s.name} checked={on} disabled={busy || full} onChange={() => toggle(k)} />
                  <span className="n08-swatch" style={{ background: on ? laneColor(i) : 'transparent' }} />
                  <span className="n08-signame">{s.name}</span>
                  {s.kind === 'tag' && s.unit && <span className="n08-unit">{s.unit}</span>}
                </label>
              </li>
            )
          })}
        </ul>
        <div className="n08-form">
          <Select
            label="Trigger"
            value={trigger}
            disabled={busy}
            options={[{ value: '', label: 'None — record at once' }, ...chosen.map((s) => ({ value: keyOf(s), label: s.name }))]}
            onChange={(e) => set({ trigger: e.target.value })}
          />
          {trigger !== '' && (
            <Segmented
              label="Edge"
              value={ui.edge}
              onChange={(v) => set({ edge: v })}
              options={[
                { value: 'rising', label: '↑ Rising' },
                { value: 'falling', label: '↓ Falling' }
              ]}
            />
          )}
          {trigger !== '' && !trigBool && (
            <Field label="Level" value={ui.level} disabled={busy} onChange={(e) => set({ level: e.target.value })} inputMode="decimal" />
          )}
          <Field
            label="Pre-trigger"
            unit="s"
            value={trigger === '' ? '0' : ui.preS}
            disabled={busy || trigger === ''}
            onChange={(e) => set({ preS: e.target.value })}
            inputMode="decimal"
          />
          <Field
            label="Record length"
            unit="s"
            value={ui.lengthS}
            disabled={busy}
            onChange={(e) => set({ lengthS: e.target.value })}
            inputMode="decimal"
          />
        </div>
        <div className="n08-acts">
          {busy ? (
            <Button size="lg" onClick={() => void stopRecording()}>
              ■ Stop
            </Button>
          ) : (
            <Button
              size="lg"
              variant="primary"
              disabled={!rv.enabled}
              title={rv.why}
              onClick={() => 'spec' in spec && void startRecording(chosen, spec.spec)}
            >
              ● Record
            </Button>
          )}
          <Button size="lg" disabled={!t.rec || busy || t.rec.stats.samples === 0} onClick={() => void exportCsv(t.signals)}>
            Export CSV
          </Button>
        </div>
        {!rv.enabled && !busy && rv.why && (
          <p className="n08-why" data-testid="record-why">
            {rv.why}
          </p>
        )}
      </Card>
      <Card title="Scope" className="n08-main">
        <Recording stepLabel={tp.stepLabel} />
      </Card>
    </div>
  )
}

function Recording({ stepLabel }: { stepLabel: (flow: number, pc: number) => string }): React.JSX.Element {
  const t = useTrace()
  const rec = t.rec
  const view = useMemo(() => (rec ? rec.view(6000) : { x: [], y: [] }), [rec, t.tick]) // eslint-disable-line react-hooks/exhaustive-deps
  const st = rec?.stats
  const state = t.phase === 'starting' ? 'starting' : rec ? (t.phase === 'idle' && rec.state !== 'done' ? 'done' : rec.state) : 'idle'
  const trigSig = rec?.spec.trigger ? t.signals[rec.spec.trigger.signal] : undefined
  const lastMs = view.x.length ? (rec!.trigMs ?? 0) + view.x[view.x.length - 1]! * 1000 : 0
  const steps = useMemo(() => {
    if (!rec || rec.state !== 'done') return []
    const all = rec.samples()
    return t.signals.flatMap((s, i) => (s.kind === 'step' ? [{ s, rows: stepTable(all.t, all.v[i]!, (pc) => stepLabel(s.flow, pc)) }] : []))
  }, [rec, rec?.state, t.signals, stepLabel]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="n08-rec">
      <div className="n08-status">
        <span data-testid="trace-status" className={`n08-state n08-${state}`}>
          {statusText(state, rec?.spec ?? null, trigSig?.name ?? '', lastMs, rec?.trigMs ?? null)}
        </span>
        {st && (
          <span data-testid="trace-rate" className={st.missing ? 'n08-gaps' : ''}>
            {rateText(st)}
          </span>
        )}
      </div>
      {rec ? (
        <Scope
          signals={t.signals}
          x={view.x}
          y={view.y}
          triggered={rec.trigMs !== null && !!rec.spec.trigger}
          label={rec.trigMs !== null ? `trigger ${clockMs(t.wallStart + rec.trigMs)}` : ''}
        />
      ) : (
        <p className="n08-note">Nothing recorded yet. Every cycle of the runtime (1 ms) is recorded — up to {TRACE_MAX} signals.</p>
      )}
      {steps.map(({ s, rows }) => (
        <StepTable key={s.name} title={s.name} rows={rows} />
      ))}
    </div>
  )
}

function StepTable({ title, rows }: { title: string; rows: StepRow[] }): React.JSX.Element {
  const top = rows[0]?.step
  const cols: Column<StepRow>[] = [
    { key: 'step', header: 'Step', width: 260, align: 'left', render: (r) => r.label },
    { key: 'n', header: 'Count', width: 100, render: (r) => String(r.count) },
    { key: 'avg', header: 'Avg time', width: 120, render: (r) => msText(r.avgMs) },
    { key: 'max', header: 'Max time', width: 120, render: (r) => msText(r.maxMs) },
    {
      key: 'share',
      header: 'Share of cycle',
      width: 140,
      render: (r) => <span className={r.step === top ? 'n08-top' : undefined}>{shareText(r.share)}</span>
    }
  ]
  return (
    <div className="n08-steps">
      <h3>{title} — time per step (whole visits in the recording; the bottleneck first)</h3>
      <Table
        label={`Steps of ${title}`}
        columns={cols}
        rows={rows}
        rowKey={(r) => String(r.step)}
        striped
        empty="No whole step in the recording"
      />
    </div>
  )
}

async function exportCsv(signals: readonly TraceSignal[]): Promise<void> {
  const rec = useTrace.getState().rec
  if (!rec) return
  const all = rec.samples()
  const name = `trace-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`
  const r = await window.spm.saveCsv(
    name,
    traceCsv(
      signals.map((s) => s.name),
      all.t,
      all.v
    )
  )
  if (r.ok) toast(`Exported ${all.t.length.toLocaleString('en-US')} samples to ${r.file}`, 'done')
  else if (!r.cancelled) toast(`Not exported: ${r.errors[0] ?? 'unknown reason'}`, 'error', 8000)
}
