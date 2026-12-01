/**
 * UI store: the state every shell element reads (one place, no prop drilling).
 * Step 1 = local placeholder values only. In a later step the machine state,
 * mode and alarms come from the C runtime instead of these defaults.
 * Types: model/machine.ts · sample values: fixtures/demo.ts (step 11).
 * Step 14: alarms and events start from the sample data; Ack writes an event.
 * Step 32: machine state and mode follow the runtime (live.store); setMode asks the runtime.
 * Step 33: alarms follow the runtime's alarm events; Ack asks the runtime (the fixtures are the start until it answers).
 */
import { create } from 'zustand'
import { applyTheme, loadTheme, saveTheme, type Theme } from '../app/theme'
import { DEMO_CELL, DEMO_OVERVIEW } from '../fixtures/demo'
import { sortAlarms, topAlarm } from '../features/alarms/alarms'
import { alarmFrom, applyAlarm } from '@shared/alarms'
import type { Alarm, MachineEvent, MachineState, Mode } from '../model/machine'
import type { Role } from '@shared/roles'
import type { AuthResult, AuthState } from '@shared/auth'
import { useLive } from './live.store'
import { runtimeCommand } from './runtime-command'

interface UiState {
  // shell context
  cellName: string
  /** step 44: the logged-in user ('' = nobody — a Viewer, who may still Stop) — what main's session says */
  userName: string
  /** step 32 · step 44: the logged-in user's role; main checks it again on every action */
  userRole: Role
  /** step 44: the session as main knows it (null until it answered) */
  auth: AuthState | null
  /** the login dialog is open (header › Log in) */
  loginOpen: boolean
  activeScreen: string
  // machine: STOPPED / Auto until the runtime has sent its state (step 32)
  machineState: MachineState
  mode: Mode
  alarms: Alarm[] // always sorted: priority, then newest first
  events: MachineEvent[] // newest first
  // display (step 10): saved on this PC
  theme: Theme
  // actions
  openScreen: (id: string) => void
  /** asks the runtime; the mode shown changes when the runtime confirms (evt 'machine') */
  setMode: (m: Mode) => void
  ackAlarm: (code: string) => void
  ackTopAlarm: () => void
  setTheme: (t: Theme) => void
  // step 44 · N10: login / logout — main holds the session, the store shows it
  refreshAuth: () => Promise<void>
  login: (name: string, password: string) => Promise<AuthResult>
  setup: (name: string, password: string) => Promise<AuthResult>
  logout: () => Promise<void>
  showLogin: (open: boolean) => void
}

const fromAuth = (a: AuthState): Pick<UiState, 'auth' | 'userName' | 'userRole'> => ({
  auth: a,
  userName: a.user?.name ?? '',
  userRole: a.user?.role ?? 'Viewer'
})

export const useUi = create<UiState>((set) => ({
  cellName: DEMO_CELL.name, // from the sample data (step 11), later from the project file
  userName: '', // step 44: nobody until main's session says who (refreshAuth at start)
  userRole: 'Viewer',
  auth: null,
  loginOpen: false,
  // a plain id, not SCREENS[0].id: screens.ts imports screen views that use this store,
  // so importing screens.ts here would be a circle (found in step 10)
  activeScreen: 'operate',

  machineState: 'STOPPED',
  mode: 'Auto',
  alarms: sortAlarms(DEMO_OVERVIEW.alarms),
  events: [...DEMO_OVERVIEW.events],
  theme: loadTheme(), // what was chosen last time on this PC (default light)

  openScreen: (id) => set({ activeScreen: id }),
  setMode: (mode) => void runtimeCommand('mode', { mode, user: useUi.getState().userName }), // step 38: who (leaving Maintenance ends the forces: audited)
  // step 33: the runtime acknowledges (with who); the list and the event line change when its evt 'alarm' arrives
  ackAlarm: (code) => void runtimeCommand('ack', { code, user: useUi.getState().userName }),
  ackTopAlarm: () => {
    const top = topAlarm(useUi.getState().alarms)
    if (top) useUi.getState().ackAlarm(top.code)
  },
  setTheme: (theme) => {
    applyTheme(theme)
    saveTheme(theme)
    set({ theme })
  },
  refreshAuth: async () => {
    if (window.spm?.auth) set(fromAuth(await window.spm.auth.state()))
  },
  login: async (name, password) => {
    const r = await window.spm.auth.login(name, password)
    if (r.ok) set({ ...fromAuth(r.state), loginOpen: false })
    return r
  },
  setup: async (name, password) => {
    const r = await window.spm.auth.setup(name, password)
    if (r.ok) set({ ...fromAuth(r.state), loginOpen: false })
    return r
  },
  logout: async () => set(fromAuth(await window.spm.auth.logout())),
  showLogin: (loginOpen) => set({ loginOpen })
}))

/** step 32: the header shows what the runtime says (kept as it was when the link drops) */
useLive.subscribe((l, prev) => {
  if (l.machine && l.machine !== prev.machine) useUi.setState({ machineState: l.machine.state, mode: l.machine.mode })
  // step 33: every alarm event from the runtime → the alarm list (banner, N01, N07) and the event list
  const e = l.events[0]
  const a = e && l.events !== prev.events ? alarmFrom(e) : null
  if (a)
    useUi.setState((s) => {
      const r = applyAlarm(s.alarms, a, typeof e.ts === 'number' ? e.ts : Date.now()) // step 41: since = when it was raised
      return { alarms: sortAlarms(r.alarms), events: r.line ? [r.line, ...s.events] : s.events }
    })
})
