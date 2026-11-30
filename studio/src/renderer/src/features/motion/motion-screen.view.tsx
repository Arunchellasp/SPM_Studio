import { useEffect, useMemo, useRef, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { Field } from '../../components/field.view'
import { Modal } from '../../components/modal.view'
import { Segmented } from '../../components/segmented.view'
import { Table, type Column } from '../../components/table.view'
import type { AxisView, PointHist, PointView } from '@shared/motion-sim'
import { g } from '@shared/motion-sim'
import { useLive } from '../../stores/live.store'
import { useProject } from '../../stores/project.store'
import { runtimeCommand } from '../../stores/runtime-command'
import { toast } from '../../stores/feedback.store'
import { useUi } from '../../stores/ui.store'
import {
  JOG_MODES,
  JOG_MODE_DEFAULT,
  JogHold,
  SPEED_DEFAULT_TEXT,
  reached,
  deltaOf,
  fmt,
  homeView,
  jogView,
  limitsText,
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
  unitOf,
  type JogMode,
  type MotionContext
} from './motion'
import './motion.css'

/**
 * N05 Motion (Improved design › N05): the axes with their PLCopen state · the jog pad of the selected axis
 * (Continuous / Step 0.01 … 10, ◀ − / + ▶ hold-to-run, Speed, Target, Move to target, Home, Reset error,
 * Enable / disable) · the points (taught positions) with who / when, Δ to actual, Teach · Move · History.
 * Step 39: everything goes to the runtime (spm_rt, the mock or the browser simulator), which checks it again.
 */
export function MotionScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const project = useProject((s) => s.project)
  const openProject = useProject((s) => s.open)
  const tags = useMemo(() => project?.tags.tags ?? [], [project])
  const axes = useLive((s) => s.axes)
  const live = useLive((s) => s.points)
  const [sel, setSel] = useState<number | null>(null)
  const axis = axes.find((a) => a.tag === sel) ?? axes[0]
  const x = useMotionContext()
  const points = useMemo(() => pointRows(tags, live), [tags, live])

  if (!project)
    return (
      <div className="n05">
        <h1 className="sr-only-h1">
          {screen.code} {screen.title}
        </h1>
        <Card title="Motion" className="n05-empty">
          <p>Open a project to see its axes and points.</p>
          <Button variant="primary" onClick={() => void openProject()}>
            Open project…
          </Button>
        </Card>
      </div>
    )

  return (
    <div className="n05">
      <h1 className="sr-only-h1">
        {screen.code} {screen.title}
      </h1>
      <Card className="n05-axes">
        <AxisTable axes={axes} selected={axis?.tag} onPick={setSel} />
      </Card>
      <Card title={axis ? `Jog · ${axis.name}` : 'Jog'} className="n05-jog">
        <JogPad axis={axis} x={x} unit={unitOf(axis ? tags[axis.tag] : undefined)} />
      </Card>
      <Card title="Points (taught positions)" className="n05-points">
        <PointTable rows={points} axes={axes} x={x} />
      </Card>
    </div>
  )
}

function useMotionContext(): MotionContext {
  const link = useLive((s) => s.status.link)
  const machine = useLive((s) => s.machine)
  const role = useUi((s) => s.userRole)
  return { link, machine, role }
}
const user = (): string => useUi.getState().userName
/** Move to a point: every axis at 50 units/s, or the vmax of the slowest axis of the point if that is less */
const POINT_SPEED = 50

/** the axes: one row each, the selected one drives the jog pad */
function AxisTable({ axes, selected, onPick }: { axes: AxisView[]; selected?: number; onPick: (tag: number) => void }): React.JSX.Element {
  const cols: Column<AxisView>[] = [
    {
      key: 'name',
      header: 'Axis',
      width: 150,
      align: 'left',
      render: (a) => (
        <button
          type="button"
          className="n05-pick"
          aria-pressed={a.tag === selected}
          onClick={() => onPick(a.tag)}
          data-testid={`axis-${a.name}`}
        >
          {a.name}
        </button>
      )
    },
    {
      key: 'state',
      header: 'State (PLCopen)',
      width: 140,
      align: 'left',
      render: (a) => <span data-testid={`state-${a.name}`}>{a.state}</span>,
      cellState: (a) => (a.state === 'ErrorStop' ? 'fault' : a.state === 'Disabled' ? 'warn' : 'normal')
    },
    { key: 'pos', header: 'Position', width: 100, align: 'right', render: (a) => <span data-testid={`pos-${a.name}`}>{fmt(a.pos)}</span> },
    { key: 'vel', header: 'Velocity', width: 90, align: 'right', render: (a) => fmt(a.vel) },
    { key: 'homed', header: 'Homed', width: 70, render: (a) => (a.homed ? '✓' : '—') },
    { key: 'lim', header: 'Limits', width: 110, align: 'left', render: (a) => limitsText(a) },
    { key: 'err', header: 'Error', width: 200, align: 'left', render: (a) => a.err }
  ]
  return (
    <Table
      label="Axes"
      columns={cols}
      rows={axes}
      rowKey={(a) => String(a.tag)}
      rowState={(a) => (a.state === 'ErrorStop' ? 'fault' : 'normal')}
      fill
      empty="No axes yet — the runtime sends them when it is connected"
    />
  )
}

/** the jog pad of one axis */
function JogPad({ axis, x, unit }: { axis: AxisView | undefined; x: MotionContext; unit: string }): React.JSX.Element {
  const [mode, setMode] = useState<JogMode>(JOG_MODE_DEFAULT)
  const [speedText, setSpeedText] = useState(SPEED_DEFAULT_TEXT)
  const [targetText, setTargetText] = useState('')
  const [why, setWhy] = useState<string | undefined>()
  const hold = useRef<JogHold | null>(null)
  hold.current ??= new JogHold(
    (op, args) => window.spm.runtime.command(op, { ...args, user: user() }),
    (w) => {
      setWhy(w)
      toast(`Jog stopped: ${w}`, 'error')
    }
  )
  useEffect(() => {
    const h = hold.current!
    const up = (): void => h.release()
    window.addEventListener('blur', up) // the window lost focus: let go
    return () => {
      window.removeEventListener('blur', up)
      h.release()
    }
  }, [])
  const targetShown = targetText === '' && axis ? axis.pos.toFixed(3) : targetText // empty: where the axis is
  const speed = parseSpeed(speedText, axis)
  const target = parseTarget(targetShown, axis)
  const step = stepOf(mode)
  const name = axis ? shortName(axis.name) : ''

  const press = (dir: 1 | -1): void => {
    if (!axis || !speed.ok) return
    setWhy(undefined)
    if (step > 0)
      void runtimeCommand('jog', { tag: axis.tag, dir, speed: speed.value, step, user: user() }) // one step per press
    else hold.current!.press(axis.tag, dir, speed.value, user())
  }
  const release = (): void => hold.current!.release()
  const jogBtn = (dir: 1 | -1): React.JSX.Element => {
    const v = jogView(axis, dir, x)
    const enabled = v.enabled && speed.ok
    const label = dir < 0 ? `◀ ${name} −` : `${name} + ▶`
    return (
      <button
        type="button"
        className="n05-jogbtn"
        disabled={!enabled}
        title={v.why ?? (speed.ok ? (step > 0 ? `One step of ${g(step)} ${unit}` : 'Hold to move, let go to stop') : speed.why)}
        aria-label={`Jog ${axis?.name ?? ''} ${dir < 0 ? 'minus' : 'plus'}`}
        data-testid={dir < 0 ? 'jog-minus' : 'jog-plus'}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture?.(e.pointerId)
          press(dir)
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onLostPointerCapture={release}
        onKeyDown={(e) => {
          if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
            e.preventDefault()
            press(dir)
          }
        }}
        onKeyUp={(e) => (e.key === ' ' || e.key === 'Enter') && release()}
        onBlur={release}
        onContextMenu={(e) => e.preventDefault()}
      >
        {label}
      </button>
    )
  }
  const hv = homeView(axis, x)
  const mv = moveView(axis, x)
  const rv = resetView(axis, x)
  const pv = powerView(axis, x)
  const enabled = axis?.state !== 'Disabled'
  return (
    <div className="n05-pad">
      <Segmented
        label="Jog mode"
        className="n05-modes"
        options={JOG_MODES.map((j) => ({ value: j.id, label: j.label }))}
        value={mode}
        onChange={(m) => setMode(m)}
      />
      <div className="n05-jogrow">
        {jogBtn(-1)}
        {jogBtn(1)}
      </div>
      <div className="n05-fields">
        <Field
          label="Speed"
          unit={`${unit}/s`}
          inputMode="decimal"
          value={speedText}
          error={speed.ok ? undefined : speed.why}
          onChange={(e) => setSpeedText(e.target.value)}
          block
        />
        <Field
          label="Target"
          unit={unit}
          inputMode="decimal"
          value={targetShown}
          error={target.ok ? undefined : target.why}
          onChange={(e) => setTargetText(e.target.value)}
          block
        />
        <Button
          variant="primary"
          size="lg"
          disabled={!mv.enabled || !speed.ok || !target.ok}
          title={mv.why}
          onClick={() =>
            axis &&
            speed.ok &&
            target.ok &&
            void runtimeCommand('move', { tag: axis.tag, target: target.value, speed: speed.value, user: user() })
          }
        >
          Move to target
        </Button>
      </div>
      <div className="n05-acts">
        <Button
          size="lg"
          disabled={!hv.enabled}
          title={hv.why}
          onClick={() => axis && void runtimeCommand('home', { tag: axis.tag, user: user() })}
        >
          Home
        </Button>
        <Button
          size="lg"
          disabled={!rv.enabled}
          title={rv.why}
          onClick={() => axis && void runtimeCommand('axis_reset', { tag: axis.tag, user: user() })}
        >
          Reset error
        </Button>
        <Button
          size="lg"
          disabled={!pv.enabled}
          title={pv.why}
          onClick={() => axis && void runtimeCommand('power', { tag: axis.tag, on: !enabled, user: user() })}
        >
          {enabled ? 'Disable' : 'Enable'}
        </Button>
      </div>
      <p className="n05-hint" data-testid="jog-hint">
        {why ?? jogView(axis, 1, x).why ?? 'Jog only in Manual mode; hold-to-run; speed limited by axis spec.'}
      </p>
    </div>
  )
}

/** the points: values per axis, who / when, Δ to actual, Teach · Move · History */
function PointTable({ rows, axes, x }: { rows: PointView[]; axes: AxisView[]; x: MotionContext }): React.JSX.Element {
  const names = pointAxes(rows)
  const [teach, setTeach] = useState<PointView | null>(null)
  const [hist, setHist] = useState<PointView | null>(null)
  const cols: Column<PointView>[] = [
    { key: 'name', header: 'Point', width: 150, align: 'left', render: (p) => p.name },
    ...names.map((n): Column<PointView> => ({
      key: `ax-${n}`,
      header: n,
      width: 100,
      align: 'right',
      render: (p) => <span data-testid={`pt-${p.name}-${n}`}>{p.values[n] === undefined ? '' : fmt(p.values[n])}</span>
    })),
    { key: 'by', header: 'Taught by / when', width: 230, align: 'left', render: (p) => taughtText(p) },
    {
      key: 'delta',
      header: 'Δ to actual',
      width: 100,
      align: 'right',
      render: (p) => <span data-testid={`delta-${p.name}`}>{fmt(deltaOf(p, axes))}</span>,
      cellState: (p) => (deltaOf(p, axes) === undefined || reached(deltaOf(p, axes)) ? 'normal' : 'warn')
    },
    {
      key: 'act',
      header: 'Actions',
      width: 240,
      align: 'left',
      render: (p) => {
        const tv = pointView(p, axes, x, 'teach')
        const mv = pointView(p, axes, x, 'move')
        const slowest = Math.min(...Object.keys(p.values).map((n) => axes.find((a) => a.name === n)?.vmax ?? Infinity))
        const speed = Math.min(POINT_SPEED, slowest)
        return (
          <span className="n05-pacts">
            <Button
              size="sm"
              variant="quiet"
              disabled={!tv.enabled}
              title={tv.why}
              aria-label={`Teach ${p.name}`}
              onClick={() => setTeach(p)}
            >
              Teach
            </Button>
            <Button
              size="sm"
              variant="quiet"
              disabled={!mv.enabled}
              title={mv.why ?? `All axes to ${p.name} at ${g(speed)}/s`}
              aria-label={`Move to ${p.name}`}
              onClick={() => void runtimeCommand('move_point', { tag: p.tag, speed, user: user() })}
            >
              Move
            </Button>
            <Button size="sm" variant="quiet" aria-label={`History of ${p.name}`} onClick={() => setHist(p)}>
              History
            </Button>
          </span>
        )
      }
    }
  ]
  return (
    <>
      <Table label="Points" columns={cols} rows={rows} rowKey={(p) => String(p.tag)} striped fill empty="No POINT tags in this project" />
      <p className="n05-hint">
        Teaching stores who and when and keeps the history; the difference to the current position is shown before saving. Every teach is
        audited.
      </p>
      {teach && <TeachDialog point={rows.find((r) => r.tag === teach.tag) ?? teach} axes={axes} onClose={() => setTeach(null)} />}
      {hist && <HistoryDialog point={rows.find((r) => r.tag === hist.tag) ?? hist} onClose={() => setHist(null)} />}
    </>
  )
}

/** before saving: what is stored, where the axes are now, the difference */
function TeachDialog({ point, axes, onClose }: { point: PointView; axes: AxisView[]; onClose: () => void }): React.JSX.Element {
  const lines = teachPreview(point, axes)
  const ok = async (): Promise<void> => {
    const r = await runtimeCommand('teach', { tag: point.tag, user: user() })
    if (r.ok) toast(`${point.name} taught`, 'info')
    onClose()
  }
  return (
    <Modal
      title={`Teach ${point.name}`}
      onClose={onClose}
      actions={
        <>
          <Button size="xl" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" onClick={() => void ok()}>
            Teach
          </Button>
        </>
      }
    >
      <p>The point takes the positions the axes have now. Stored by {taughtText(point)}.</p>
      <table className="n05-preview" aria-label={`Teach ${point.name}`}>
        <thead>
          <tr>
            <th>Axis</th>
            <th>Stored</th>
            <th>Now</th>
            <th>Δ</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.axis}>
              <td>{l.axis}</td>
              <td>{fmt(l.stored)}</td>
              <td>{fmt(l.now)}</td>
              <td className={l.delta ? 'n05-delta' : undefined} data-testid={`teach-delta-${l.axis}`}>
                {l.delta === undefined ? '—' : `${l.delta > 0 ? '+' : ''}${l.delta.toFixed(3)}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  )
}

function HistoryDialog({ point, onClose }: { point: PointView; onClose: () => void }): React.JSX.Element {
  const names = Object.keys(point.values)
  const rows: PointHist[] = [{ values: point.values, by: point.by ?? 'tags.json', at: point.at ?? '' }, ...point.history]
  return (
    <Modal
      title={`History · ${point.name}`}
      onClose={onClose}
      actions={
        <Button size="xl" onClick={onClose}>
          Close
        </Button>
      }
    >
      <table className="n05-preview" aria-label={`History of ${point.name}`}>
        <thead>
          <tr>
            <th>When</th>
            <th>By</th>
            {names.map((n) => (
              <th key={n}>{n}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((h, i) => (
            <tr key={i} className={i === 0 ? 'n05-now' : undefined}>
              <td>{i === 0 ? `${h.at || '—'} (now)` : h.at || '—'}</td>
              <td>{h.by}</td>
              {names.map((n) => (
                <td key={n}>{fmt(h.values[n])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  )
}
