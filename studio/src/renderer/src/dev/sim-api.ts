/**
 * Browser simulator for window.spm.
 * Used only when the screens run outside Electron (plain browser preview, web demo).
 * Behaves like tools/mock-runtime.mjs: 20 Hz state, step / mode events, start / stop / write.
 * Step 31: the link behaves like the bridge (same LINK timing): window.spmSim stops, hangs or starts
 * the simulated runtime, so the header's OFFLINE can be tried without Electron.
 * Step 38: N04 I/O — inputs can be simulated (cmd write), I/O tags forced in Maintenance (shared/io-sim.ts, the same
 * rules and words as spm_rt); evt hw + forces on connect, evt force / audit on every change.
 * Step 39: N05 Motion — jog / halt / home / power / axis_reset / move / move_point / teach (shared/motion-sim.ts, the
 * rules and words of spm_rt); evt axes + points on connect, evt axes when an axis changes, evt teach / audit.
 * Step 40: N06 Recipes — recipe_load (shared/recipe-sim.ts, the rules and words of spm_rt); the RECIPE tags in the
 * state frames; evt recipe on connect and after a load, evt audit.
 * Step 42: N08 Trace — trace_start / trace_stop (shared/trace-sim.ts, the rules and words of spm_rt); binary trace
 * frames every 20 ms, one sample per simulated 1 ms cycle, to onTrace.
 */
import { makeSimProject } from './sim-project'
import { simHasher, simUsers } from './sim-users'
import { AuthCore, auditRows, type StudioAuditLine, type UsersFile } from '@shared/auth'
import { PackMachine } from '@shared/packml-sim'
import { FlowRunner } from '@shared/flow-sim'
import { verifyRt } from '@shared/compile'
import type { RtFile } from '@shared/generated/rt'
import { AlarmBook } from '@shared/alarm-sim'
import { IoBook, isInputKind, type IoTag, type IoValue } from '@shared/io-sim'
import { MotionBook, type MoTag } from '@shared/motion-sim'
import { RecipeRuntime } from '@shared/recipe-sim'
import { MemoryAlarmHistory, alarmRecorder } from '@shared/alarm-history'
import { TraceSim } from '@shared/trace-sim'
import { DEFAULT_SHIFTS, buildReport, evalWidget, simProduction, widgetProblem, windowsOf, type Dashboard } from '@shared/production'
import type { RecipeTag } from '@shared/recipes'
import demoTags from '../../../../../projects/demo/tags.json'
import { DEMO_OVERVIEW } from '../fixtures/demo'
import type { PackCommand, PackMode } from '@shared/packml'
import { LINK, type CommandResult, type RuntimeEvent, type RuntimeState, type RuntimeStatus, type StudioApi } from '@shared/ipc'

type Cb<T> = (v: T) => void

/** running = answers; stopped = process gone (socket closes, connects refused); hung = socket open, no answer */
export type SimRuntime = 'running' | 'stopped' | 'hung'
export interface SimRuntimeControl {
  set(r: SimRuntime): void
  get(): SimRuntime
  /** step 33: raise / clear a demo alarm (E1202, W0310) as the runtime would */
  raise(code: string): void
  clear(code: string): void
}

export function installSimApi(): void {
  const statusCbs = new Set<Cb<RuntimeStatus>>()
  const stateCbs = new Set<Cb<RuntimeState>>()
  const eventCbs = new Set<Cb<RuntimeEvent>>()
  const traceCbs = new Set<Cb<Uint8Array>>()

  // step 34: the downloaded program runs in the same simulated flow engine as the mock runtime
  let rt: RtFile | null = null
  let runner: FlowRunner | null = null
  const fresh = (): void => {
    runner = rt ? new FlowRunner(rt, (p) => emitEvent({ ev: 'step', ts: Date.now(), flow: p.flow, pc: p.pc })) : null
  }
  let seq = 0
  let tick = 0
  // step 38: the I/O the program does not drive — simulated sensors (cmd write) — and the forces over everything
  const ioTags = (demoTags as { tags: IoTag[] }).tags
  const ioVals = new Map<number, IoValue>()
  const current = (id: number): IoValue | undefined => ioVals.get(id) ?? (runner?.values.get(id) as IoValue | undefined)
  const io = new IoBook(
    () => ioTags,
    (e) => {
      if (status.link === 'online' && runtime === 'running') emitEvent(e)
    }
  )
  // step 40: the RECIPE tags at their defaults, then what a recipe_load writes
  const recipes = new RecipeRuntime(
    () => demoTags.tags as RecipeTag[],
    (e) => {
      if (status.link === 'online' && runtime === 'running') emitEvent(e)
    }
  )
  const hwEvt = (): RuntimeEvent => ({ ev: 'hw', ts: Date.now(), card: 'Simulator (browser)', sim: true })
  // step 39: the demo's axes and points
  const motion = new MotionBook(
    () => demoTags.tags as MoTag[],
    (e) => {
      if (status.link === 'online' && runtime === 'running') emitEvent(e)
    }
  )

  const status: RuntimeStatus = {
    link: 'online',
    url: 'simulator (browser)',
    runtimeVersion: '0.0.0-sim',
    cycleUs: 1000,
    cycleMaxUs: 1000
  }

  // step 41: the alarm history of the simulator — every alarm event it sends, in memory (main: SQLite)
  const history = new MemoryAlarmHistory()
  const record = alarmRecorder((r) => history.add(r))
  // step 44 · N10: the session, the users and both audit logs of the simulator (main: users.json, audit.log files)
  const studioLines: StudioAuditLine[] = []
  const runtimeLines: Record<string, unknown>[] = [] // what spm_rt would append to logs/audit.log (evt audit)
  let usersFile: UsersFile | null = simUsers()
  const auth = new AuthCore(
    simHasher,
    { load: async () => usersFile, save: async (f) => void (usersFile = structuredClone(f)) },
    (l) => studioLines.push(l),
    Date.now,
    { name: 'A. Engineer', role: 'Engineer' }
  )
  const emitEvent = (e: RuntimeEvent): void => {
    if (e.ev === 'audit') {
      const { ev: _ev, ts: _ts, t: _t, ...line } = e as RuntimeEvent & { t?: unknown }
      runtimeLines.push(line)
    }
    record(e)
    eventCbs.forEach((cb) => cb(e))
  }
  // step 32: the same simulated PackML machine as the mock runtime
  const machine = new PackMachine((m) => {
    if (m.state === 'RESETTING') fresh() // Reset: every flow back to its Start
    if (m.state === 'ABORTING') io.unforceAll('runtime', current, 'abort') // step 38: an abort leaves nothing forced
    if (m.state === 'ABORTING') motion.abort() // step 39: a moving axis → ErrorStop
    if (m.state === 'STARTING') motion.haltManual() // the program takes the axes
    if (status.link === 'online' && runtime === 'running') emitEvent(machineEvt())
  })
  const machineEvt = (): RuntimeEvent => ({ ev: 'machine', ts: Date.now(), ...machine.status, prog: rt ? rt.crc : null })
  // step 33: the alarm list starts like the design's N01 (E1202 unacked, W0310 acked)
  const alarms = new AlarmBook(
    (e) => {
      if (status.link === 'online' && runtime === 'running') emitEvent({ ts: Date.now(), ...e })
    },
    DEMO_OVERVIEW.alarms.map((a) => ({ ...a, active: true }))
  )

  // step 42: N08 — what the trace samples is what the last state frame had (the stand-in moves every 50 ms)
  let lastValues: Record<string, unknown> = {}
  const num = (v: unknown): number => (typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'number' ? v : 0)
  const trace = new TraceSim(
    () => demoTags.tags,
    () => rt?.flows.length ?? 0,
    (sig) =>
      sig.kind === 'step'
        ? (runner?.pc[sig.flow] ?? 0)
        : sig.kind === 'axis'
          ? (motion.axis(sig.tag)?.pos ?? 0)
          : sig.kind === 'tag'
            ? num(lastValues[String(sig.tag)])
            : 0
  )
  setInterval(() => {
    if (status.link !== 'online' || runtime !== 'running') return
    const f = trace.tick()
    if (f) traceCbs.forEach((cb) => cb(f))
  }, 20)

  // ---------------------------------------------------------------- the link, like bridge.ts
  let runtime: SimRuntime = 'running'
  let lastPong = Date.now()
  let backoff: number = LINK.BACKOFF_MIN_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  const setStatus = (patch: Partial<RuntimeStatus>): void => {
    Object.assign(status, patch)
    statusCbs.forEach((cb) => cb({ ...status }))
  }
  const closed = (): void => {
    setStatus({ link: 'offline' })
    clearTimeout(retry)
    retry = setTimeout(connect, backoff)
    backoff = Math.min(backoff * 2, LINK.BACKOFF_MAX_MS)
  }
  function connect(): void {
    if (runtime === 'stopped') {
      setStatus({ lastError: 'connect ECONNREFUSED (simulated runtime stopped)' })
      closed()
      return
    }
    backoff = LINK.BACKOFF_MIN_MS
    lastPong = Date.now()
    setStatus({ link: 'online', lastError: undefined })
    emitEvent(machineEvt()) // like the mock runtime: the machine state on every new connection
    emitEvent({ ts: Date.now(), ...alarms.snapshot() }) // … and the whole alarm list
    emitEvent(hwEvt()) // step 38: the card (N04's tree) and the forces
    emitEvent(io.snapshot())
    emitEvent(motion.axesEvt()) // step 39: N05
    emitEvent(motion.pointsEvt())
    emitEvent(recipes.recipeEvt()) // step 40: N06
  }
  setInterval(() => {
    if (status.link === 'online' && runtime === 'running') lastPong = Date.now() // ping answered
  }, LINK.PING_MS)
  setInterval(() => {
    if (status.link === 'online' && Date.now() - lastPong > LINK.STALE_MS) {
      setStatus({ lastError: `no answer for ${LINK.STALE_MS / 1000} s (heartbeat lost)` })
      closed()
    }
  }, LINK.WATCHDOG_MS)
  const control: SimRuntimeControl = {
    set(r) {
      const was = runtime
      runtime = r
      if (r === 'stopped' && status.link === 'online') {
        trace.command('trace_stop', {}) // the process is gone: so is its trace
        setStatus({ lastError: undefined })
        closed() // the socket closes with the process
      }
      if (r === 'running' && was === 'hung' && status.link === 'online') lastPong = Date.now()
    },
    get: () => runtime,
    raise: (code) => {
      alarms.raise(code)
      if (code === 'E1202') machine.abort() // P1 → Abort, as in the mock runtime
    },
    clear: (code) => alarms.clear(code)
  }

  setInterval(() => {
    tick += 1
    if (status.link !== 'online' || runtime !== 'running') return // no frames from a stopped or hung runtime
    if (machine.running && runner) runner.tick(50)
    motion.tick(50) // step 39
    alarms.tick() // step 41: shelves end, the flood's conditions go
    const state: RuntimeState = {
      seq: ++seq,
      values: io.apply({
        ...Object.fromEntries([...recipes.values].map(([id, v]) => [String(id), v])), // step 40
        ...Object.fromEntries([...ioVals].map(([id, v]) => [String(id), v])),
        ...(runner ? Object.fromEntries([...runner.values].map(([id, v]) => [String(id), v])) : {})
      }),
      pc: runner ? Object.fromEntries(runner.pc.map((p, i) => [String(i), p])) : {}
    }
    lastValues = { ...lastValues, ...state.values }
    stateCbs.forEach((cb) => cb(state))
    if (tick % 20 === 0) {
      status.cycleMaxUs = 1000 + Math.round(Math.random() * 150)
      statusCbs.forEach((cb) => cb({ ...status }))
    }
  }, 50)

  const command = async (op: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
    if (status.link !== 'online') return { ok: false, err: 'OFFLINE', msg: 'runtime not connected' }
    const mr = motion.command(op, args, machine.status.mode, machine.status.state) // step 39 · N05
    if (mr) return mr
    const rr = recipes.command(op, args, machine.status.state) // step 40 · N06
    if (rr) return rr
    const tr = trace.command(op, args) // step 42 · N08
    if (tr) return tr
    switch (op) {
      case 'start':
      case 'hold':
      case 'stop':
      case 'reset':
        return machine.command(op as PackCommand)
      case 'mode': {
        const was = machine.status.mode
        const r = machine.setMode(args.mode as PackMode)
        if (r.ok && was === 'Maintenance' && args.mode !== 'Maintenance') io.unforceAll(args.user, current, 'leaving Maintenance') // step 38
        if (r.ok && was === 'Manual' && args.mode !== 'Manual') motion.haltManual() // step 39
        return r
      }
      case 'force':
        return io.force(args.tag, args.value, args.user, machine.status.mode, current(args.tag as number))
      case 'unforce':
        return io.unforce(args.tag, args.user, current(args.tag as number))
      case 'unforce_all':
        return io.unforceAll(args.user, current)
      case 'ack':
        return alarms.ack(args.code, args.user)
      case 'shelve': // step 41 · N07
        return alarms.shelve(args.code, args.minutes, args.user)
      case 'unshelve':
        return alarms.unshelve(args.code, args.user)
      case 'alarm_flood':
        return alarms.flood(args.count, true) // the browser simulator is a simulated card
      case 'download': {
        if (machine.status.state !== 'STOPPED')
          return { ok: false, err: 'STATE', msg: `download only in STOPPED (now ${machine.status.state})` }
        const v = verifyRt(args.rt)
        if (!v.ok) return v
        rt = args.rt as RtFile
        fresh()
        emitEvent(machineEvt()) // the new program CRC
        return { ok: true, crc: rt.crc }
      }
      case 'write': {
        const id = args.tag as number
        if (!Number.isInteger(id) || !ioTags[id]) return { ok: false, err: 'UNKNOWN_TAG', msg: `no tag ${String(args.tag)} in tags.json` }
        const v = args.value as IoValue
        if (isInputKind(ioTags[id]!.kind)) {
          // step 38: a simulated sensor (the SimCard's process image in spm_rt) — audited
          io.simulated(id, v, current(id) ?? (ioTags[id]!.kind === 'DI' ? false : 0), args.user)
          ioVals.set(id, v)
          runner?.values.delete(id) // the sensor now, not what a WAIT_DI last saw
        } else if (runner) runner.values.set(id, v)
        else ioVals.set(id, v)
        return { ok: true }
      }
      default:
        return { ok: false, err: 'UNKNOWN_OP', msg: `op '${op}' not supported by simulator` }
    }
  }

  const sub = <T>(set: Set<Cb<T>>, cb: Cb<T>, first?: T): (() => void) => {
    set.add(cb)
    if (first !== undefined) setTimeout(() => cb(first), 0)
    return () => set.delete(cb)
  }

  // step 43 · N09: the simulator's machine has a history (shared/production.ts simProduction), the same rules as main
  const IDEAL = 1800
  let dashboards: Dashboard = { schema: 'spm.dashboards/1', widgets: [] }
  const prod = (): { now: number; data: ReturnType<typeof simProduction>; windows: ReturnType<typeof windowsOf> } => {
    const now = Date.now()
    return { now, data: simProduction(now), windows: windowsOf(DEFAULT_SHIFTS, now) }
  }
  const api: StudioApi = {
    alarms: history,
    data: {
      info: async () => ({
        ok: true,
        windows: windowsOf(DEFAULT_SHIFTS, Date.now()),
        idealCycleMs: IDEAL,
        shifts: DEFAULT_SHIFTS,
        db: 'data/production.db (browser simulator)',
        record: ['AI_Sealer_Temp', 'AO_Dispense_Pressure', 'RP_SealTime']
      }),
      report: async (q) => {
        const p = prod()
        const win = p.windows.find((w) => w.key === q.window)
        return win
          ? { ok: true, report: buildReport(p.data, win, p.now, IDEAL, q.recipe ?? '') }
          : { ok: false, why: `no window "${q.window}"` }
      },
      widgets: async (q) => {
        const p = prod()
        const win = p.windows.find((w) => w.key === q.window)
        if (!win) return { ok: false, why: `no window "${q.window}"` }
        const bad = q.widgets.map(widgetProblem).find(Boolean)
        if (bad) return { ok: false, why: bad }
        return { ok: true, rows: q.widgets.map((w) => evalWidget(w, p.data, win, p.now, DEFAULT_SHIFTS)) }
      },
      dashboards: async () => structuredClone(dashboards),
      saveDashboards: async (d) => {
        const bad = d.widgets.map(widgetProblem).find(Boolean)
        if (bad) return { ok: false, errors: [bad] }
        const denied = auth.allow('dashboard:edit', 'save dashboards.json')
        if (denied) return { ok: false, errors: [denied] }
        dashboards = structuredClone(d)
        return { ok: true }
      },
      exportReport: async (q) => {
        const denied = auth.allow('data:export', 'export the shift report')
        if (denied) return { ok: false, errors: [denied] }
        auth.note('report_export', `${q.window} → report-${q.window}.xlsx`)
        return { ok: true, file: `(browser) projects/demo/report-${q.window}.xlsx` }
      }
    },
    saveCsv: async (name, text) => {
      // step 42: the browser has no save dialog of main — a download
      const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }))
      const a = document.createElement('a')
      a.href = url
      a.download = name
      a.click()
      URL.revokeObjectURL(url)
      return { ok: true, file: `(browser download) ${name}` }
    },
    appInfo: async () => ({
      name: 'spm-studio',
      version: '0.1.0',
      electron: 'browser preview',
      chrome: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ?? '—',
      node: '—',
      platform: 'web'
    }),
    auth: {
      state: () => auth.state(),
      setup: (n, p) => auth.setup(n, p),
      login: (n, p) => auth.login(n, p),
      logout: () => auth.logout(),
      sign: (n, p, a) => auth.sign(n, p, a),
      changePassword: (o, p) => auth.changePassword(o, p),
      users: () => auth.list(),
      saveUser: (c) => auth.saveUser(c),
      audit: async (q) => auditRows(studioLines, runtimeLines, q)
    },
    runtime: {
      // step 44: the same gate as main — the role may? the user's name is the session's
      command: async (op, args = {}) => {
        const g = auth.gate(op, args)
        if (!g.ok) return g
        const r = await command(op, g.args)
        auth.commandDone(op, g.args, r.ok)
        return r
      },
      onStatus: (cb) => sub(statusCbs, cb, { ...status }),
      onState: (cb) => sub(stateCbs, cb),
      onEvent: (cb) => {
        setTimeout(() => {
          cb({ ts: Date.now(), ...alarms.snapshot() })
          cb(hwEvt()) // step 38
          cb(io.snapshot())
          cb(motion.axesEvt()) // step 39
          cb(motion.pointsEvt())
          cb(recipes.recipeEvt()) // step 40
        }, 0)
        return sub(eventCbs, cb, machineEvt())
      },
      onTrace: (cb) => sub(traceCbs, cb) // step 42
    },
    ...makeSimProject(command, auth)
  }
  window.spm = api
  window.spmSim = control
}
