import { useEffect, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { Field } from '../../components/field.view'
import { Segmented } from '../../components/segmented.view'
import { Select } from '../../components/select.view'
import { Table } from '../../components/table.view'
import type { Theme } from '../../app/theme'
import { toast } from '../../stores/feedback.store'
import { useUi } from '../../stores/ui.store'
import { ROLES, may, type Role } from '@shared/roles'
import type { AuditRow, UserRow } from '@shared/auth'
import { actionText, auditTime, auditUsers, matrixRows, userRowView } from './admin'
import './admin-screen.css'

const THEMES: { value: Theme; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' }
]
const ROLE_OPTIONS = ROLES.map((r) => ({ value: r, label: r }))

/**
 * N10 Admin (Improved design › N10: roles — permissions per action — and the audit trail).
 * Step 10: Display. Step 44: my account, users (Admin), the roles matrix as main checks it, the audit trail —
 * the studio's audit.log (logins, users, saves, downloads, refusals) and spm_rt's (force, simulate, teach, recipe load).
 */
export function AdminScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const theme = useUi((s) => s.theme)
  const setTheme = useUi((s) => s.setTheme)

  return (
    <div className="adm">
      <div className="adm-head">
        <h1>
          <span className="adm-code">{screen.code}</span> {screen.title}
        </h1>
        <p className="adm-purpose">{screen.purpose}</p>
      </div>
      <div className="adm-cols">
        <div className="adm-col">
          <Account />
          <Users />
          <Card title="Display">
            <div className="adm-row">
              <span className="adm-label" id="theme-label">
                Theme
              </span>
              <Segmented label="Theme" options={THEMES} value={theme} onChange={setTheme} />
            </div>
            <p className="adm-note">
              Light is the standard (ISA-101 grey). Dark is for dark rooms and night shifts. Machine state and alarm colours are the same in
              both. The choice is kept on this PC after a restart.
            </p>
          </Card>
        </div>
        <div className="adm-col">
          <Matrix />
          <Audit />
        </div>
      </div>
    </div>
  )
}

/** who is logged in; change one's own password; log out */
function Account(): React.JSX.Element {
  const user = useUi((s) => s.auth?.user)
  const showLogin = useUi((s) => s.showLogin)
  const logout = useUi((s) => s.logout)
  const [old, setOld] = useState('')
  const [pw, setPw] = useState('')
  const [again, setAgain] = useState('')
  const [why, setWhy] = useState<string | undefined>()
  const change = async (): Promise<void> => {
    if (pw !== again) return setWhy('The two new passwords differ')
    const r = await window.spm.auth.changePassword(old, pw)
    setOld('')
    setPw('')
    setAgain('')
    if (!r.ok) return setWhy(r.why)
    setWhy(undefined)
    toast('Password changed', 'done')
  }
  if (!user)
    return (
      <Card title="My account">
        <p className="adm-text" data-testid="account">
          Nobody is logged in — this is a Viewer: everything can be seen, and Stop always works.
        </p>
        <Button size="md" variant="primary" onClick={() => showLogin(true)}>
          Log in…
        </Button>
      </Card>
    )
  return (
    <Card title="My account">
      <div className="adm-row adm-account">
        <p className="adm-text" data-testid="account">
          Logged in as <b>{user.name}</b> · {user.role}
        </p>
        <Button size="md" onClick={() => void logout().then(() => toast(`${user.name} logged out`, 'info'))}>
          Log out
        </Button>
      </div>
      <form
        className="adm-form"
        onSubmit={(e) => {
          e.preventDefault()
          void change()
        }}
      >
        <Field label="Old password" type="password" autoComplete="current-password" value={old} onChange={(e) => setOld(e.target.value)} />
        <Field label="New password" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        <Field
          label="New password again"
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={(e) => setAgain(e.target.value)}
          error={why}
        />
        <Button size="md" type="submit" disabled={!old || !pw}>
          Change password
        </Button>
      </form>
    </Card>
  )
}

/** the users of this PC (Admin): add, role, new password, disable — main keeps them in users.json (argon2id) */
function Users(): React.JSX.Element {
  const me = useUi((s) => s.auth?.user)
  const admin = !!me && may(me.role, 'users:manage')
  const [rows, setRows] = useState<UserRow[]>([])
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [role, setRole] = useState<Role>('Operator')
  const [pw, setPw] = useState('')
  const [reset, setReset] = useState<string | null>(null)
  const [why, setWhy] = useState<string | undefined>()
  useEffect(() => {
    let live = true
    if (admin)
      void window.spm.auth.users().then((r) => {
        if (live && r.ok) setRows(r.users)
      })
    return () => {
      live = false
    }
  }, [admin, me?.name])
  const save = async (c: Parameters<typeof window.spm.auth.saveUser>[0], done: string): Promise<boolean> => {
    const r = await window.spm.auth.saveUser(c)
    if (!r.ok) {
      setWhy(r.why)
      toast(r.why, 'error')
      return false
    }
    setRows(r.users)
    setWhy(undefined)
    toast(done, 'done')
    return true
  }
  if (!admin)
    return (
      <Card title="Users">
        <p className="adm-text">Only an Admin manages users (design N10: ‘Manage users’). The roles of everyone are on the right.</p>
      </Card>
    )
  return (
    <Card title={`Users (${rows.length})`}>
      <Table<UserRow>
        label="Users"
        fill
        rows={rows}
        rowKey={(u) => u.name}
        rowState={(u) => (u.disabled ? 'fault' : 'normal')}
        columns={[
          { key: 'name', header: 'Name', width: 170, align: 'left' },
          {
            key: 'role',
            header: 'Role',
            width: 170,
            render: (u) => {
              const v = userRowView(u, me)
              return (
                <select
                  className="adm-select"
                  aria-label={`Role of ${u.name}`}
                  value={u.role}
                  disabled={!v.role.enabled}
                  title={v.role.why}
                  onChange={(e) => void save({ name: u.name, role: e.target.value as Role }, `${u.name} is ${e.target.value} now`)}
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              )
            }
          },
          { key: 'status', header: 'Status', width: 90, render: (u) => (u.disabled ? 'disabled' : 'active') },
          { key: 'by', header: 'Added by / when', width: 200, align: 'left', render: (u) => `${u.by} · ${u.created.slice(0, 16)}` },
          {
            key: 'actions',
            header: 'Actions',
            width: 230,
            render: (u) => {
              const v = userRowView(u, me)
              return (
                <span className="adm-actions">
                  <button
                    className="adm-link"
                    disabled={!v.password.enabled}
                    onClick={() => setReset(u.name)}
                    aria-label={`New password for ${u.name}`}
                  >
                    New password…
                  </button>
                  <button
                    className="adm-link"
                    disabled={!v.disable.enabled}
                    title={v.disable.why}
                    aria-label={`${u.disabled ? 'Enable' : 'Disable'} ${u.name}`}
                    onClick={() => void save({ name: u.name, disabled: !u.disabled }, `${u.name} ${u.disabled ? 'enabled' : 'disabled'}`)}
                  >
                    {u.disabled ? 'Enable' : 'Disable'}
                  </button>
                </span>
              )
            }
          }
        ]}
      />
      {reset && (
        <form
          className="adm-form"
          aria-label={`New password for ${reset}`}
          onSubmit={(e) => {
            e.preventDefault()
            void save({ name: reset, password: pw }, `New password set for ${reset}`).then((ok) => {
              if (ok) {
                setReset(null)
                setPw('')
              }
            })
          }}
        >
          <Field
            label={`New password for ${reset}`}
            type="password"
            autoComplete="new-password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            error={why}
          />
          <Button size="md" type="submit" variant="primary" disabled={!pw}>
            Set password
          </Button>
          <Button size="md" onClick={() => setReset(null)}>
            Cancel
          </Button>
        </form>
      )}
      {!adding && !reset && (
        <Button size="md" className="adm-add" onClick={() => setAdding(true)}>
          + Add user
        </Button>
      )}
      {adding && (
        <form
          className="adm-form"
          aria-label="Add user"
          onSubmit={(e) => {
            e.preventDefault()
            void save({ name, role, password: pw, isNew: true }, `${name.trim()} added as ${role}`).then((ok) => {
              if (ok) {
                setAdding(false)
                setName('')
                setPw('')
              }
            })
          }}
        >
          <Field label="Name" value={name} autoComplete="off" onChange={(e) => setName(e.target.value)} />
          <Select label="Role" options={ROLE_OPTIONS} value={role} onChange={(e) => setRole(e.target.value as Role)} />
          <Field
            label="Password"
            type="password"
            autoComplete="new-password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            error={why}
            hint="At least 8 characters"
          />
          <Button size="md" type="submit" variant="primary" disabled={!name.trim() || !pw}>
            Add
          </Button>
          <Button size="md" onClick={() => setAdding(false)}>
            Cancel
          </Button>
        </form>
      )}
    </Card>
  )
}

/** the design's table: permissions per action (what you may do), not per page */
function Matrix(): React.JSX.Element {
  const rows = matrixRows()
  const role = useUi((s) => s.userRole)
  return (
    <Card title="Roles · permissions per action">
      <Table
        label="Roles"
        fill
        rows={rows}
        rowKey={(r) => r.label}
        columns={[
          { key: 'label', header: 'Action', width: 260, align: 'left' },
          ...ROLES.map((r) => ({
            key: r,
            header: r === role ? <b>{r} (you)</b> : r,
            width: 104,
            render: (x: (typeof rows)[number]) => (x.cells[r] ? '✓' : '')
          }))
        ]}
      />
      <p className="adm-note">
        Main checks this table on every action — a button the screen shows greyed out is refused there too, and the refusal is written to
        the audit trail. A Stop is never locked.
      </p>
    </Card>
  )
}

/** the audit trail: who did what, when — the studio's lines and spm_rt's, newest first */
function Audit(): React.JSX.Element {
  const [rows, setRows] = useState<AuditRow[]>([])
  const [user, setUser] = useState('')
  const [text, setText] = useState('')
  const [all, setAll] = useState<AuditRow[]>([])
  const [tick, setTick] = useState(0)
  const me = useUi((s) => s.auth?.user?.name)
  useEffect(() => {
    let live = true
    const go = (): void => {
      void Promise.all([
        window.spm.auth.audit({ user: user || undefined, text: text || undefined, limit: 500 }),
        window.spm.auth.audit({ limit: 2000 })
      ]).then(([f, a]) => {
        if (!live) return
        setRows(f)
        setAll(a)
      })
    }
    go()
    const t = setInterval(go, 5000)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [user, text, me, tick])
  const d = new Date()
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return (
    <Card title={`Audit trail (${rows.length})`}>
      <div className="adm-filter" role="group" aria-label="Audit filter">
        <Select
          label="User"
          options={[{ value: '', label: 'All users' }, ...auditUsers(all).map((u) => ({ value: u, label: u }))]}
          value={user}
          onChange={(e) => setUser(e.target.value)}
        />
        <Field label="Find" value={text} placeholder="action or detail" onChange={(e) => setText(e.target.value)} />
        <Button size="md" onClick={() => setTick((t) => t + 1)}>
          Refresh
        </Button>
      </div>
      <div className="adm-audit">
        <Table<AuditRow>
          label="Audit trail"
          fill
          striped
          rows={rows}
          rowKey={(r) => `${r.time}|${r.user}|${r.action}|${r.detail}`}
          rowState={(r) => (r.action === 'denied' || r.action === 'locked' ? 'fault' : 'normal')}
          empty="Nothing yet"
          columns={[
            { key: 'time', header: 'Time', width: 160, render: (r) => <span className="mono">{auditTime(r.time, today)}</span> },
            { key: 'user', header: 'User', width: 140, align: 'left' },
            { key: 'action', header: 'Action', width: 150, align: 'left', render: (r) => actionText(r.action) },
            { key: 'detail', header: 'Detail', width: 420, align: 'left' },
            { key: 'source', header: 'By', width: 80, render: (r) => (r.source === 'runtime' ? 'spm_rt' : 'studio') }
          ]}
        />
      </div>
      <p className="adm-note">
        Studio: logins, users, saves, downloads, mode changes, shelving, refusals (this PC’s audit.log). spm_rt: force, simulate, teach,
        recipe load (the project’s logs/audit.log). Lines are only ever added.
      </p>
    </Card>
  )
}
