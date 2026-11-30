import { useEffect, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { PriorityIcon } from '../../components/priority-icon.view'
import { Select } from '../../components/select.view'
import { Table, type Column } from '../../components/table.view'
import { Tabs } from '../../components/tabs.view'
import type { Alarm } from '../../model/machine'
import { helpOf, splitStation } from '@shared/alarm-help'
import { FLOOD_COUNT, HISTORY_LIMIT, TOP_DAYS, rowText, type HistoryRow, type TopRow } from '@shared/alarm-history'
import { may } from '@shared/roles'
import { useLive } from '../../stores/live.store'
import { runtimeCommand } from '../../stores/runtime-command'
import { useUi } from '../../stores/ui.store'
import {
  SHELVE_CHOICES,
  ackView,
  alarmStateText,
  durationText,
  floodCount,
  shelfText,
  shelveView,
  shelvedAlarms,
  shownAlarms,
  sortAlarms,
  unshelveView
} from './alarms'
import './alarms.css'

/**
 * N07 Alarms (Improved design › N07): tabs Active / History / Top 10 / Shelved.
 * Step 33: the Active tab, fed by the runtime's alarm events, Ack per row sent to the runtime.
 * Step 41: ISA-18.2 states, first out, duration, Station; the selected alarm's rationalization (cause, consequence,
 * action) with Acknowledge and Shelve (time-limited — it comes back by itself); History and Top 10 (chattering /
 * standing) from the alarm history (SQLite in main); Shelved with the time left; the flood count and the SimCard flood test.
 */
export function AlarmsScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const all = useUi((s) => s.alarms)
  const now = useNow(1000)
  const shown = sortAlarms(shownAlarms(all))
  const shelved = shelvedAlarms(all)
  const [tab, setTab] = useState('active')
  return (
    <div className="n07">
      <h1 className="sr-only-h1">
        {screen.code} {screen.title}
      </h1>
      <Tabs
        label="Alarm views"
        className="n07-tabs"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'active', label: `Active (${shown.length})`, content: <ActiveView alarms={shown} all={all} now={now} /> },
          { id: 'history', label: 'History', content: tab === 'history' ? <HistoryView /> : null },
          { id: 'top', label: 'Top 10', content: tab === 'top' ? <TopView /> : null },
          { id: 'shelved', label: `Shelved (${shelved.length})`, content: <ShelvedView alarms={shelved} now={now} /> }
        ]}
      />
    </div>
  )
}

/** the clock the Duration column and the shelf time run on */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

function ActiveView({ alarms, all, now }: { alarms: Alarm[]; all: Alarm[]; now: number }): React.JSX.Element {
  const ackAlarm = useUi((s) => s.ackAlarm)
  const role = useUi((s) => s.userRole)
  const link = useLive((s) => s.status.link)
  const [sel, setSel] = useState<string | null>(null)
  const selected = alarms.find((a) => a.code === sel) ?? alarms[0]
  const flood = floodCount(all, now)
  const cols: Column<Alarm>[] = [
    { key: 'p', header: 'P', width: 50, render: (a) => <PriorityIcon p={a.priority} /> },
    {
      key: 'code',
      header: 'Code',
      width: 100,
      align: 'left',
      render: (a) => (
        <button
          type="button"
          className="n07-pick"
          aria-pressed={a.code === selected?.code}
          onClick={() => setSel(a.code)}
          data-testid={`alarm-${a.code}`}
        >
          {a.code}
        </button>
      )
    },
    { key: 'time', header: 'Raised', width: 110, render: (a) => a.time },
    { key: 'msg', header: 'Message', width: 520, align: 'left', render: (a) => splitStation(a.text).message },
    { key: 'st', header: 'Station', width: 130, align: 'left', render: (a) => splitStation(a.text).station },
    {
      key: 'state',
      header: 'State',
      width: 190,
      align: 'left',
      render: (a) => <span data-testid={`state-${a.code}`}>{alarmStateText(a)}</span>,
      cellState: (a) => (a.acked ? 'normal' : 'fault')
    },
    { key: 'fo', header: 'First out', width: 90, render: (a) => (a.first_out ? <span title="The first alarm of this burst">✓</span> : '') },
    { key: 'dur', header: 'Duration', width: 100, render: (a) => (a.active === false ? '—' : durationText(a.since, now)) },
    {
      key: 'act',
      header: 'Action',
      width: 110,
      render: (a) => {
        if (a.acked) return ''
        const v = ackView(a, link, role)
        return (
          <Button
            size="sm"
            variant="ghost"
            className="alm-btn"
            disabled={!v.enabled}
            title={v.why}
            onClick={() => ackAlarm(a.code)}
            aria-label={`Ack ${a.code}`}
          >
            Ack
          </Button>
        )
      }
    }
  ]
  return (
    <div className="n07-active">
      <Card
        title={`Active alarms (${alarms.length})`}
        className="n07-card"
        actions={
          flood > FLOOD_COUNT ? (
            <span className="n07-flood" role="status" data-testid="flood">
              Alarm flood: {flood} raised in the last 10 min — work from the first out (✓) and P1 down
            </span>
          ) : undefined
        }
      >
        <div className="n07-scroll">
          <Table
            label="Active alarms"
            columns={cols}
            rows={alarms}
            rowKey={(a) => a.code}
            striped
            fill
            className="n07-table"
            empty="No active alarms"
          />
        </div>
        {link !== 'online' && <p className="n07-note">Runtime OFFLINE — this is the last list received; it may be old.</p>}
      </Card>
      <div className="n07-lower">
        <DetailCard a={selected} />
        <TopCard compact />
      </div>
    </div>
  )
}

/** Selected · rationalization: cause, consequence, operator action, linked signals — Acknowledge, Shelve */
function DetailCard({ a }: { a: Alarm | undefined }): React.JSX.Element {
  const ackAlarm = useUi((s) => s.ackAlarm)
  const role = useUi((s) => s.userRole)
  const user = useUi((s) => s.userName)
  const link = useLive((s) => s.status.link)
  const hw = useLive((s) => s.hw)
  const [minutes, setMinutes] = useState('60')
  const h = a ? helpOf(a.code) : undefined
  const av = a ? ackView(a, link, role) : { enabled: false, why: 'Choose an alarm' }
  const sv = shelveView(a, link, role)
  return (
    <Card title={a ? `Selected · ${a.code} rationalization` : 'Selected'} className="n07-detail">
      {a ? (
        <dl className="n07-help" data-testid="alarm-help">
          <dt>Cause</dt>
          <dd>{h?.cause ?? 'No rationalization for this code yet — add cause and action (tags.json / alarm help)'}</dd>
          <dt>Consequence</dt>
          <dd>{h?.consequence ?? '—'}</dd>
          <dt>Operator action</dt>
          <dd>{h?.action ?? '—'}</dd>
          <dt>Linked signals</dt>
          <dd>{h?.signals.length ? h.signals.join(' · ') : '—'}</dd>
        </dl>
      ) : (
        <p className="n07-note">No active alarm.</p>
      )}
      <div className="n07-acts">
        <Button
          size="lg"
          disabled={!av.enabled || !a || a.acked}
          title={a?.acked ? `${a.code} is already acknowledged` : av.why}
          onClick={() => a && ackAlarm(a.code)}
        >
          Acknowledge
        </Button>
        <Select
          label="Shelve for"
          value={minutes}
          options={SHELVE_CHOICES.map((c) => ({ value: String(c.minutes), label: c.label }))}
          onChange={(e) => setMinutes(e.target.value)}
        />
        <Button
          size="lg"
          disabled={!sv.enabled}
          title={sv.why}
          onClick={() => a && void runtimeCommand('shelve', { code: a.code, minutes: Number(minutes), user })}
        >
          Shelve {SHELVE_CHOICES.find((c) => String(c.minutes) === minutes)?.label}
        </Button>
        {hw?.sim && may(role, 'alarm:flood') && (
          <Button
            size="lg"
            variant="quiet"
            disabled={link !== 'online'}
            title={`Raise 25 test alarms on the SimCard (they clear after 60 s) — is this screen still readable?`}
            onClick={() => void runtimeCommand('alarm_flood', { count: 25, user })}
          >
            Flood test (SimCard)
          </Button>
        )}
      </div>
    </Card>
  )
}

/** Chattering / standing alarms of the last 7 days (from the alarm history) */
function TopCard({ compact = false }: { compact?: boolean }): React.JSX.Element {
  const rows = useTop()
  const max = Math.max(1, ...rows.map((r) => r.raises))
  return (
    <Card title={`Chattering / standing alarms (last ${TOP_DAYS} days)`} className={compact ? 'n07-top n07-top-compact' : 'n07-top'}>
      {rows.length === 0 ? (
        <p className="n07-empty">No alarms in the history yet.</p>
      ) : (
        <ul className="n07-bars" aria-label="Most raised alarms">
          {rows.slice(0, compact ? 5 : 10).map((r) => (
            <li key={r.code} title={r.text}>
              <span className="n07-bar-code">{r.code}</span>
              <span className="n07-bar">
                <span style={{ width: `${(r.raises / max) * 100}%` }} />
              </span>
              <span className="n07-bar-n">{r.raises}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
/** the Top 10 of the last 7 days — read again when a new alarm event arrives */
function useTop(): TopRow[] {
  const [rows, setRows] = useState<TopRow[]>([])
  const n = useUi((s) => s.events.length + s.alarms.length)
  useEffect(() => {
    let live = true
    void window.spm.alarms.top(TOP_DAYS).then((r) => live && setRows(r))
    return () => {
      live = false
    }
  }, [n])
  return rows
}

function TopView(): React.JSX.Element {
  const rows = useTop()
  const cols: Column<TopRow>[] = [
    { key: 'p', header: 'P', width: 50, render: (r) => (r.priority ? <PriorityIcon p={r.priority} /> : '') },
    { key: 'code', header: 'Code', width: 110, align: 'left', render: (r) => r.code },
    { key: 'text', header: 'Message', width: 760, align: 'left', render: (r) => r.text },
    { key: 'n', header: `Raised (${TOP_DAYS} days)`, width: 170, render: (r) => r.raises },
    { key: 't', header: 'Active in all', width: 170, render: (r) => durationText(0, r.activeMs) }
  ]
  return (
    <div className="n07-history">
      <Card title={`Top 10 · most raised, then longest active (last ${TOP_DAYS} days)`} className="n07-card">
        <Table label="Top 10" columns={cols} rows={rows} rowKey={(r) => r.code} striped fill empty="No alarms in the history yet" />
        <p className="n07-note">Chattering (raised again and again) and standing (active for long) alarms are the first to rationalize.</p>
      </Card>
      <TopCard />
    </div>
  )
}

function HistoryView(): React.JSX.Element {
  const [code, setCode] = useState('')
  const [rows, setRows] = useState<HistoryRow[]>([])
  const n = useUi((s) => s.events.length + s.alarms.length)
  useEffect(() => {
    let live = true
    void window.spm.alarms.list({ code: code || undefined, limit: HISTORY_LIMIT }).then((r) => live && setRows(r))
    return () => {
      live = false
    }
  }, [code, n])
  const codes = [...new Set(rows.map((r) => r.code))].sort()
  const cols: Column<HistoryRow>[] = [
    { key: 'd', header: 'Date', width: 120, render: (r) => new Date(r.ts).toLocaleDateString('en-GB') },
    { key: 't', header: 'Time', width: 100, render: (r) => r.time },
    { key: 'p', header: 'P', width: 50, render: (r) => (r.priority ? <PriorityIcon p={r.priority} /> : '') },
    { key: 'code', header: 'Code', width: 100, align: 'left', render: (r) => r.code },
    { key: 'ev', header: 'Event', width: 380, align: 'left', render: (r) => <span data-testid={`hist-${r.id}`}>{rowText(r)}</span> },
    { key: 'msg', header: 'Message', width: 700, align: 'left', render: (r) => r.text }
  ]
  return (
    <Card title={`History (newest first, last ${HISTORY_LIMIT})`} className="n07-card">
      <div className="n07-filter">
        <Select
          label="Code"
          value={code}
          placeholder="All alarms"
          options={[
            { value: '', label: 'All alarms' },
            ...(code && !codes.includes(code) ? [code, ...codes] : codes).map((c) => ({ value: c, label: c }))
          ]}
          onChange={(e) => setCode(e.target.value)}
        />
      </div>
      <Table label="Alarm history" columns={cols} rows={rows} rowKey={(r) => String(r.id)} striped fill empty="Nothing recorded yet" />
    </Card>
  )
}

function ShelvedView({ alarms, now }: { alarms: Alarm[]; now: number }): React.JSX.Element {
  const role = useUi((s) => s.userRole)
  const user = useUi((s) => s.userName)
  const link = useLive((s) => s.status.link)
  const cols: Column<Alarm>[] = [
    { key: 'p', header: 'P', width: 50, render: (a) => <PriorityIcon p={a.priority} /> },
    { key: 'code', header: 'Code', width: 100, align: 'left', render: (a) => a.code },
    { key: 'msg', header: 'Message', width: 600, align: 'left', render: (a) => a.text },
    { key: 'c', header: 'Condition', width: 150, align: 'left', render: (a) => (a.active === false ? 'gone' : 'still active') },
    {
      key: 'sh',
      header: 'Shelved',
      width: 420,
      align: 'left',
      render: (a) => <span data-testid={`shelf-${a.code}`}>{shelfText(a, now)}</span>
    },
    {
      key: 'act',
      header: 'Action',
      width: 140,
      render: (a) => {
        const v = unshelveView(a, link, role)
        return (
          <Button
            size="sm"
            variant="ghost"
            disabled={!v.enabled}
            title={v.why}
            aria-label={`Unshelve ${a.code}`}
            onClick={() => void runtimeCommand('unshelve', { code: a.code, user })}
          >
            Unshelve
          </Button>
        )
      }
    }
  ]
  return (
    <Card title={`Shelved (${alarms.length})`} className="n07-card">
      <Table label="Shelved alarms" columns={cols} rows={alarms} rowKey={(a) => a.code} striped fill empty="Nothing shelved" />
      <p className="n07-note">
        Shelving is always time-limited (at most 8 h): the alarm comes back by itself, and if it is still active it needs a new acknowledge.
      </p>
    </Card>
  )
}
