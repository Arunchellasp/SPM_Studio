import { useMemo, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { Field } from '../../components/field.view'
import { Icon } from '../../components/icon.view'
import { Modal } from '../../components/modal.view'
import { Table, type Column } from '../../components/table.view'
import { Tabs } from '../../components/tabs.view'
import type { AuditEntry, ForceEntry } from '@shared/io-sim'
import { isBoolKind, isInputKind } from '@shared/io-sim'
import { may } from '@shared/roles'
import { useLive } from '../../stores/live.store'
import { useProject } from '../../stores/project.store'
import { runtimeCommand } from '../../stores/runtime-command'
import { useUi } from '../../stores/ui.store'
import {
  changedText,
  forceView,
  ioChannels,
  ioTree,
  isInputGroup,
  isOn,
  parseAnalog,
  simulateView,
  stateText,
  toggled,
  valueText,
  type IoChannel,
  type IoContext,
  type IoGroup
} from './io'
import './io.css'

type TabId = 'inputs' | 'outputs' | 'diag'

/**
 * N04 I/O (Improved design › N04): Hardware tree · tabs Inputs / Outputs / Diagnostics · channel grid
 * Ch · State · Tag · Comment · Mode · Last change, with force / simulate per channel.
 * Step 38: the values come live from the runtime (spm_rt, the mock or the browser simulator); forcing only in
 * Maintenance, marked ⓕ and listed in one place (Diagnostics); every force, release and simulate is audited.
 */
export function IoScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const project = useProject((s) => s.project)
  const openProject = useProject((s) => s.open)
  const tags = useMemo(() => project?.tags.tags ?? [], [project])
  const tree = useMemo(() => ioTree(tags), [tags])
  const [tab, setTab] = useState<TabId>('inputs')
  const [selIn, setSelIn] = useState<string | null>(null)
  const [selOut, setSelOut] = useState<string | null>(null)
  const inputs = tree.groups.filter(isInputGroup)
  const outputs = tree.groups.filter((g) => !isInputGroup(g))
  const gIn = inputs.find((g) => g.id === selIn) ?? inputs[0]
  const gOut = outputs.find((g) => g.id === selOut) ?? outputs[0]
  const selected = tab === 'inputs' ? gIn : tab === 'outputs' ? gOut : undefined
  const pick = (g: IoGroup): void => {
    if (isInputGroup(g)) {
      setSelIn(g.id)
      setTab('inputs')
    } else {
      setSelOut(g.id)
      setTab('outputs')
    }
  }
  const forces = useLive((s) => s.forces)
  const nForced = Object.keys(forces).length

  if (!project)
    return (
      <div className="n04">
        <h1 className="sr-only-h1">
          {screen.code} {screen.title}
        </h1>
        <Card title="I/O" className="n04-empty">
          <p>Open a project to see its cards and channels: the channels come from the tags' addresses.</p>
          <Button variant="primary" onClick={() => void openProject()}>
            Open project…
          </Button>
        </Card>
      </div>
    )

  return (
    <div className="n04">
      <h1 className="sr-only-h1">
        {screen.code} {screen.title}
      </h1>
      <Card title="Hardware" className="n04-tree">
        <HwTree tree={tree} selected={selected?.id} onPick={pick} />
      </Card>
      <Card className="n04-main">
        <Tabs
          label="I/O views"
          className="n04-tabs"
          value={tab}
          onChange={(t) => setTab(t as TabId)}
          tabs={[
            { id: 'inputs', label: 'Inputs', content: gIn ? <ChannelGrid group={gIn} /> : <p className="n04-none">No inputs in this project</p> },
            { id: 'outputs', label: 'Outputs', content: gOut ? <ChannelGrid group={gOut} /> : <p className="n04-none">No outputs in this project</p> },
            { id: 'diag', label: nForced ? `Diagnostics · ⓕ ${nForced}` : 'Diagnostics', content: <Diagnostics /> }
          ]}
        />
      </Card>
    </div>
  )
}

/** the card tree: the card the runtime drives → its axes and its I/O groups (bus · slave · kind) */
function HwTree({ tree, selected, onPick }: { tree: ReturnType<typeof ioTree>; selected?: string; onPick: (g: IoGroup) => void }): React.JSX.Element {
  const hw = useLive((s) => s.hw)
  const link = useLive((s) => s.status.link)
  const online = link === 'online'
  const card = hw?.card ?? 'Card'
  return (
    <ul className="n04-tree-list" aria-label="Cards and channels">
      <li>
        <span className="n04-card" data-testid="io-card">
          <Icon name="io" /> {card}
          <span className={online ? 'n04-ok' : 'n04-off'}>{online ? '● ok' : '○ offline'}</span>
        </span>
        <ul>
          {tree.axes.length > 0 && (
            <li className="n04-axes" title="Jog, home and teach: N05 Motion (step 39)">
              Axes ({tree.axes.length}): {tree.axes.map((a) => a.name).join(', ')}
            </li>
          )}
          {tree.groups.map((g) => (
            <li key={g.id}>
              <button
                type="button"
                className="n04-group"
                aria-current={g.id === selected ? 'true' : undefined}
                onClick={() => onPick(g)}
                title={`${g.used} of ${g.n} channels bound to tags`}
              >
                {g.label}
                <span className="n04-used">
                  {g.used}/{g.n}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </li>
    </ul>
  )
}

function useIoContext(): IoContext {
  const link = useLive((s) => s.status.link)
  const hw = useLive((s) => s.hw)
  const role = useUi((s) => s.userRole)
  const mode = useUi((s) => s.mode)
  return { link, hw, role, mode }
}

const user = (): string => useUi.getState().userName
const force = (c: IoChannel, value: boolean | number): void => void runtimeCommand('force', { tag: c.id, value, user: user() })
const release = (id: number): void => void runtimeCommand('unforce', { tag: id, user: user() })
const simulate = (c: IoChannel, value: boolean | number): void => void runtimeCommand('write', { tag: c.id, value, user: user() })

/** the channels of one group: live LED / value, the tag bound to it, Real or Forced ⓕ, last change, actions */
function ChannelGrid({ group }: { group: IoGroup }): React.JSX.Element {
  const tags = useProject((s) => s.project?.tags.tags ?? [])
  const values = useLive((s) => s.state.values)
  const forces = useLive((s) => s.forces)
  const changed = useLive((s) => s.changed)
  const x = useIoContext()
  const rows = ioChannels(group, tags, values, forces, changed)
  const [ask, setAsk] = useState<{ c: IoChannel; what: 'force' | 'simulate' } | null>(null)
  const input = isInputKind(group.kind)
  const bool = isBoolKind(group.kind)

  const cols: Column<IoChannel>[] = [
    { key: 'ch', header: 'Ch', width: 90, align: 'left', render: (c) => c.label },
    {
      key: 'state',
      header: 'State',
      width: 150,
      align: 'left',
      render: (c) => (
        <span className={isOn(c) ? 'n04-led n04-led-on' : 'n04-led'} data-testid={`led-${c.label}`}>
          {stateText(c)}
        </span>
      )
    },
    { key: 'tag', header: 'Tag', width: 300, align: 'left', render: (c) => c.tag?.name ?? '' },
    { key: 'desc', header: 'Comment', width: 330, align: 'left', render: (c) => (c.tag ? (c.tag.desc ?? '') : 'spare') },
    {
      key: 'mode',
      header: 'Mode',
      width: 150,
      align: 'left',
      render: (c) => (c.forced ? 'Forced ⓕ' : c.tag ? 'Real' : ''),
      cellState: (c) => (c.forced ? 'forced' : 'normal')
    },
    { key: 'last', header: 'Last change', width: 150, align: 'left', render: (c) => (c.tag ? changedText(c.changed) : '') },
    {
      key: 'act',
      header: 'Force / simulate',
      width: 400,
      align: 'left',
      render: (c) => {
        if (!c.tag) return ''
        const f = forceView(c, x)
        const sv = simulateView(c, x)
        const name = c.tag.name
        return (
          <span className="n04-acts">
            {input && x.hw?.sim && (
              <Button
                size="sm"
                variant="quiet"
                disabled={!sv.enabled}
                title={sv.why}
                aria-label={`Simulate ${name}`}
                onClick={() => (bool ? simulate(c, toggled(c)) : setAsk({ c, what: 'simulate' }))}
              >
                {bool ? (isOn(c) ? 'Sim off' : 'Sim ON') : 'Simulate…'}
              </Button>
            )}
            {c.forced ? (
              <Button size="sm" variant="default" disabled={!f.enabled} title={f.why} aria-label={`Release ${name}`} onClick={() => release(c.id!)}>
                Release
              </Button>
            ) : bool ? (
              <>
                <Button size="sm" variant="default" disabled={!f.enabled} title={f.why} aria-label={`Force ${name} ON`} onClick={() => force(c, true)}>
                  Force ON
                </Button>
                <Button size="sm" variant="default" disabled={!f.enabled} title={f.why} aria-label={`Force ${name} off`} onClick={() => force(c, false)}>
                  Force off
                </Button>
              </>
            ) : (
              <Button size="sm" variant="default" disabled={!f.enabled} title={f.why} aria-label={`Force ${name}`} onClick={() => setAsk({ c, what: 'force' })}>
                Force…
              </Button>
            )}
          </span>
        )
      }
    }
  ]
  return (
    <div className="n04-grid">
      <p className="n04-group-head" data-testid="io-group">
        {group.label} · {group.used} of {group.n} bound
        {x.mode !== 'Maintenance' && <span className="n04-hint"> · forcing only in Maintenance mode (now {x.mode})</span>}
      </p>
      <Table
        label={`Channels ${group.label}`}
        columns={cols}
        rows={rows}
        rowKey={(c) => c.label}
        rowState={(c) => (c.forced ? 'forced' : 'normal')}
        striped
        fill
        className="n04-table"
      />
      {ask && <AnalogDialog c={ask.c} what={ask.what} onClose={() => setAsk(null)} />}
    </div>
  )
}

/** a number for an analog force / simulate, in the tag's engineering unit */
function AnalogDialog({ c, what, onClose }: { c: IoChannel; what: 'force' | 'simulate'; onClose: () => void }): React.JSX.Element {
  const [text, setText] = useState(c.value === undefined ? '' : String(c.value))
  const [err, setErr] = useState<string | undefined>()
  const ok = (): void => {
    const r = parseAnalog(text)
    if (!r.ok) return setErr(r.why)
    if (what === 'force') force(c, r.value)
    else simulate(c, r.value)
    onClose()
  }
  return (
    <Modal
      title={`${what === 'force' ? 'Force' : 'Simulate'} · ${c.tag!.name}`}
      onClose={onClose}
      actions={
        <>
          <Button size="xl" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" onClick={ok}>
            {what === 'force' ? 'Force' : 'Simulate'}
          </Button>
        </>
      }
    >
      <div onKeyDown={(e) => e.key === 'Enter' && ok()}>
        <Field label="Value" unit={c.tag!.unit} inputMode="decimal" value={text} error={err} onChange={(e) => setText(e.target.value)} block />
      </div>
    </Modal>
  )
}

/** Diagnostics: the card and link, every force in one place (Release / Release all), the audit lines of this session */
function Diagnostics(): React.JSX.Element {
  const hw = useLive((s) => s.hw)
  const status = useLive((s) => s.status)
  const forces = useLive((s) => s.forces)
  const audit = useLive((s) => s.audit)
  const role = useUi((s) => s.userRole)
  const list = Object.values(forces)
  const online = status.link === 'online'
  const canRelease = online && may(role, 'force')
  const fcols: Column<ForceEntry>[] = [
    { key: 'name', header: 'Tag', width: 300, align: 'left', render: (f) => f.name },
    { key: 'value', header: 'Forced to', width: 140, align: 'left', render: (f) => valueText(f.value) },
    { key: 'by', header: 'By', width: 200, align: 'left', render: (f) => f.by },
    { key: 'time', header: 'Since', width: 120, align: 'left', render: (f) => f.time },
    {
      key: 'act',
      header: '',
      width: 140,
      render: (f) => (
        <Button size="sm" variant="default" disabled={!canRelease} aria-label={`Release ${f.name}`} onClick={() => release(f.tag)}>
          Release
        </Button>
      )
    }
  ]
  const acols: Column<AuditEntry>[] = [
    { key: 'time', header: 'Time', width: 220, align: 'left', render: (a) => a.time },
    { key: 'user', header: 'User', width: 170, align: 'left', render: (a) => a.user },
    { key: 'action', header: 'Action', width: 110, align: 'left', render: (a) => a.action },
    { key: 'tag', header: 'Tag', width: 260, align: 'left', render: (a) => a.tag },
    { key: 'value', header: 'Value', width: 100, align: 'left', render: (a) => valueText(a.value) },
    { key: 'was', header: 'Was', width: 100, align: 'left', render: (a) => valueText(a.was) },
    { key: 'why', header: 'Why', width: 200, align: 'left', render: (a) => a.why ?? '' }
  ]
  return (
    <div className="n04-diag">
      <p className="n04-group-head" data-testid="io-diag">
        Card: {hw?.card ?? 'not told yet'} · {online ? `online · cycle ${((status.cycleUs ?? 0) / 1000).toFixed(2)} ms` : 'runtime OFFLINE'}
        {hw?.sim ? ' · simulated card: inputs can be simulated' : ''}
      </p>
      <div className="n04-diag-head">
        <h4>Forced I/O ({list.length})</h4>
        <Button
          size="sm"
          variant="danger"
          disabled={!canRelease || list.length === 0}
          onClick={() => void runtimeCommand('unforce_all', { user: useUi.getState().userName })}
        >
          Release all
        </Button>
      </div>
      <Table label="Forced I/O" columns={fcols} rows={list} rowKey={(f) => String(f.tag)} rowState={() => 'forced'} fill empty="Nothing is forced" />
      <h4 className="n04-diag-title">Audit · this session ({audit.length})</h4>
      <p className="n04-hint">Every force, release and simulate, newest first — the runtime also writes them to logs/audit.log.</p>
      <Table label="Audit" columns={acols} rows={audit} rowKey={(a) => `${a.time}-${a.action}-${a.tag}`} striped fill empty="No entries yet" />
    </div>
  )
}
