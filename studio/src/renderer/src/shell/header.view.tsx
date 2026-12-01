import { useEffect, useState } from 'react'
import { Icon } from '../components/icon.view'
import { Segmented } from '../components/segmented.view'
import { StatePill } from '../components/state-pill.view'
import { COMMANDS, MODES } from '@shared/packml'
import { useLive } from '../stores/live.store'
import { runtimeCommand } from '../stores/runtime-command'
import { confirmDialog, toast } from '../stores/feedback.store'
import type { PackMode } from '@shared/packml'
import { useUi } from '../stores/ui.store'
import { commandView, modeView, type CommandContext } from './machine-commands'
import { RuntimeLink } from './runtime-link.view'

const LABEL = { start: 'Start', hold: 'Hold', stop: 'Stop', reset: 'Reset' } as const

/**
 * Header (56 px): product · cell · machine state · mode · commands · user and clock, runtime link under them (step 31).
 * Same on every screen. Step 32: state and mode come from the runtime; a button is on only when the runtime
 * is online, the user's role may do it and PackML allows it now — otherwise its tooltip says why.
 */
/**
 * Step 38 · leaving Maintenance ends every force (the runtime does it, audited): with forces active, ask first
 * (Improved design › N04: 'leaving Maintenance mode asks to remove all forces').
 */
export async function changeMode(from: PackMode, to: PackMode, setMode: (m: PackMode) => void): Promise<void> {
  const n = Object.keys(useLive.getState().forces).length
  if (from === 'Maintenance' && to !== 'Maintenance' && n > 0) {
    const ok = await confirmDialog({
      title: 'Remove all forces?',
      message: `${n} I/O ${n === 1 ? 'channel is' : 'channels are'} forced. Leaving Maintenance removes every force: forced outputs go back to what the program writes, forced inputs to the card.`,
      confirmLabel: `Remove forces · ${to}`,
      danger: true
    })
    if (!ok) return
  }
  setMode(to)
}

export function Header(): React.JSX.Element {
  const cellName = useUi((s) => s.cellName)
  const machineState = useUi((s) => s.machineState)
  const mode = useUi((s) => s.mode)
  const setMode = useUi((s) => s.setMode)
  const role = useUi((s) => s.userRole)
  const link = useLive((s) => s.status.link)
  const ctx: CommandContext = { link, state: machineState, mode, role }
  const online = link === 'online'

  return (
    <header className="header">
      <div className="header-product">SPM Studio</div>
      <div className="header-cell">{cellName}</div>

      <StatePill state={machineState} stale={!online} />

      {/* since step 5 the shared Segmented component, dark tone */}
      <Segmented
        label="Machine mode"
        tone="dark"
        className="header-modes"
        options={MODES.map((m) => {
          const v = modeView(m, ctx)
          return { value: m, disabled: !v.enabled, title: v.why }
        })}
        value={mode}
        onChange={(m) => m !== mode && void changeMode(mode, m, setMode)}
      />

      <div className="header-commands">
        {COMMANDS.map((c) => {
          const v = commandView(c, ctx)
          return (
            <button key={c} disabled={!v.enabled} title={v.why} onClick={() => void runtimeCommand(c)}>
              <Icon name={c} /> {LABEL[c]}
            </button>
          )
        })}
      </div>

      <div className="header-side">
        <div className="header-user">
          <UserButton /> · <Clock />
        </div>
        <RuntimeLink />
      </div>
    </header>
  )
}

/**
 * Step 44 · N10: who is logged in — the name as in the design's header (the role in the tooltip and on N10); click: log out. Nobody logged in: 'Log in' (a Viewer, who may
 * still Stop the machine). The session is main's; this only shows it.
 */
function UserButton(): React.JSX.Element {
  const user = useUi((s) => s.auth?.user)
  const showLogin = useUi((s) => s.showLogin)
  const logout = useUi((s) => s.logout)
  if (!user)
    return (
      <button
        className="header-login"
        data-testid="header-user"
        onClick={() => showLogin(true)}
        title="Log in (nobody is logged in: Viewer)"
      >
        Log in
      </button>
    )
  return (
    <button
      className="header-login"
      data-testid="header-user"
      title={`${user.name} · ${user.role} — click to log out`}
      aria-label={`${user.name} (${user.role}) — log out`}
      onClick={() => void logout().then(() => toast(`${user.name} logged out`, 'info'))}
    >
      {user.name}
    </button>
  )
}

/** Own component so only the clock re-renders every second, not the whole header. */
function Clock(): React.JSX.Element {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t) // stop the timer when the component goes away
  }, [])
  return <span className="mono">{now.toLocaleTimeString('en-GB')}</span>
}
