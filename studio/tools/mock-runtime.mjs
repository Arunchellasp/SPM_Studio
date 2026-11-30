#!/usr/bin/env node
/**
 * Mock runtime: stands in for the C runtime (spm_rt) until phase P2/P3.
 * Speaks the same WebSocket protocol on ws://127.0.0.1:7600:
 *   ping → pong · cmd → res · state diffs at 20 Hz · step / alarm events
 *   step 32: a PackML machine (src/shared/packml-sim.ts, loaded with jiti) —
 *   cmd start / hold / stop / reset / mode → evt { ev: 'machine', state, mode } on every change
 *   step 33: alarms (src/shared/alarm-sim.ts) — evt 'alarms' on connect, evt 'alarm' raise / ack / clear,
 *   cmd ack { code, user }. Demo: in EXECUTE, after 6 s W0310 (P3, clears itself 10 s later),
 *   after 12 s E1202 (P1) → the machine aborts; Reset (clear) after the abort clears E1202.
 *   step 34: cmd download { rt } (only in STOPPED; schema + CRC checked, src/shared/compile.ts) → res { ok, crc };
 *   the program runs in EXECUTE (src/shared/flow-sim.ts): evt { ev:'step', flow, pc } on every step change,
 *   state frames with pc per flow and the simulated values by tag id; evt 'machine' carries prog = its CRC.
 *   With a program loaded the alarm demo raises W0310 only (no E1202 abort), so the sequence can be watched.
 *   step 38: N04 I/O (src/shared/io-sim.ts, the rules and words of spm_rt) — cmd force / unforce / unforce_all
 *   (Maintenance only), cmd write on an input = a simulated sensor; evt hw + forces on connect, evt force / audit.
 *   The tags come from SPM_PROJECT_DIR (default projects/demo); the audit lines are printed.
 *   step 39: N05 Motion (src/shared/motion-sim.ts, the rules and words of spm_rt) — cmd jog / halt / home / power /
 *   axis_reset / move / move_point / teach; evt axes + points on connect, evt axes when an axis changes, evt teach /
 *   audit. Taught points live only as long as the mock runs (spm_rt writes points.json).
 *   step 40: N06 Recipes (src/shared/recipe-sim.ts) — cmd recipe_load; the RECIPE tags in the state frames; evt recipe
 *   on connect and after a load, evt audit. The loaded recipe lives as long as the mock runs (spm_rt: recipe_active.json).
 *   step 41: N07 Alarms — cmd shelve / unshelve / alarm_flood; evt alarm shelve / unshelve (shelves end by themselves).
 *   step 42: N08 Trace (src/shared/trace-sim.ts) — cmd trace_start / trace_stop; binary trace frames every 20 ms,
 *   one sample per simulated 1 ms cycle; the trace stops when the last studio goes (as spm_rt).
 *
 *   npm run mock-runtime          (on the PC: start-mock-runtime.cmd)
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { clearTimeout, setTimeout } from 'node:timers'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
import { WebSocketServer } from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(import.meta.url)
const { PackMachine } = await jiti.import(resolve(here, '../src/shared/packml-sim.ts'))
const { AlarmBook } = await jiti.import(resolve(here, '../src/shared/alarm-sim.ts'))
const { FlowRunner } = await jiti.import(resolve(here, '../src/shared/flow-sim.ts'))
const { verifyRt } = await jiti.import(resolve(here, '../src/shared/compile.ts'))
const { IoBook, isInputKind } = await jiti.import(resolve(here, '../src/shared/io-sim.ts'))
const { MotionBook } = await jiti.import(resolve(here, '../src/shared/motion-sim.ts'))
const { RecipeRuntime } = await jiti.import(resolve(here, '../src/shared/recipe-sim.ts'))
const { TraceSim } = await jiti.import(resolve(here, '../src/shared/trace-sim.ts'))

const PORT = Number(process.env.SPM_RUNTIME_PORT ?? 7600)
const wss = new WebSocketServer({ host: '127.0.0.1', port: PORT })

let seq = 0
/** step 34: the downloaded program and its simulated engine (null = nothing loaded) */
let rt = null
let runner = null
const onStep = (p) => {
  const s = rt.flows[p.flow].steps[p.pc]
  console.log(`step ${rt.flows[p.flow].name} pc ${p.pc} ${s.op} (${s.src})`)
  broadcast({ t: 'evt', ev: 'step', ts: Date.now(), flow: p.flow, pc: p.pc })
}
const fresh = () => (runner = rt ? new FlowRunner(rt, onStep) : null) // Reset: every flow back to its Start
const pcs = () => (runner ? Object.fromEntries(runner.pc.map((p, i) => [String(i), p])) : {})
// step 38: the project's tags (N04 forces need their kinds), simulated sensors, forces over the values
const projectDir = process.env.SPM_PROJECT_DIR ?? resolve(here, '../../projects/demo')
let ioTags = []
try {
  ioTags = JSON.parse(readFileSync(resolve(projectDir, 'tags.json'), 'utf8')).tags
} catch (e) {
  console.log(`no tags.json in ${projectDir} (${e.message}): forcing is refused`)
}
const ioVals = new Map()
const current = (id) => ioVals.get(id) ?? runner?.values.get(id)
const io = new IoBook(
  () => ioTags,
  (e) => {
    if (e.ev === 'audit') console.log(`audit ${e.action} ${e.tag} = ${e.value} (was ${e.was}) by ${e.user}${e.why ? ` (${e.why})` : ''}`)
    broadcast({ t: 'evt', ...e })
  }
)
const motion = new MotionBook(
  () => ioTags,
  (e) => {
    if (e.ev === 'audit') console.log(`audit teach ${e.tag} = ${JSON.stringify(e.value)} (was ${JSON.stringify(e.was)}) by ${e.user}`)
    broadcast({ t: 'evt', ...e })
  }
)
const recipes = new RecipeRuntime(
  () => ioTags,
  (e) => {
    if (e.ev === 'audit') console.log(`audit recipe_load ${e.tag} = ${JSON.stringify(e.value)} (was ${JSON.stringify(e.was)}) by ${e.user}`)
    broadcast({ t: 'evt', ...e })
  }
)
const hwEvt = () => ({ t: 'evt', ev: 'hw', ts: Date.now(), card: 'Mock runtime', sim: true })
const vals = () =>
  io.apply({
    ...Object.fromEntries([...recipes.values].map(([id, v]) => [String(id), v])), // step 40
    ...Object.fromEntries([...ioVals].map(([id, v]) => [String(id), v])),
    ...(runner ? Object.fromEntries([...runner.values].map(([id, v]) => [String(id), v])) : {})
  })

// step 42: the trace samples what the last state frame had
let lastVals = {}
const num = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'number' ? v : 0)
const trace = new TraceSim(
  () => ioTags,
  () => (rt ? rt.flows.length : 0),
  (sig) =>
    sig.kind === 'step'
      ? (runner?.pc[sig.flow] ?? 0)
      : sig.kind === 'axis'
        ? (motion.axis(sig.tag)?.pos ?? 0)
        : num(lastVals[String(sig.tag)])
)
setInterval(() => {
  const f = trace.tick()
  if (f) wss.clients.forEach((ws) => ws.readyState === 1 && ws.send(f, { binary: true }))
}, 20)

const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg))
const broadcast = (msg) => wss.clients.forEach((ws) => send(ws, msg))
const machineEvt = (s) => ({ t: 'evt', ev: 'machine', ts: Date.now(), state: s.state, mode: s.mode, prog: rt ? rt.crc : null })
const alarms = new AlarmBook((e) => {
  console.log(`alarm ${e.act} ${e.code}${e.by ? ` by ${e.by}` : ''}`)
  broadcast({ t: 'evt', ts: Date.now(), ...e })
})
let demo = [] // timers of the alarm demo, running only while EXECUTE
const machine = new PackMachine((s) => {
  console.log(`machine ${s.state} · ${s.mode}`)
  broadcast(machineEvt(s))
  demo.forEach(clearTimeout)
  demo = []
  if (s.state === 'EXECUTE') {
    demo.push(
      setTimeout(() => {
        if (alarms.has('W0310')) return
        alarms.raise('W0310')
        setTimeout(() => alarms.clear('W0310'), 10000) // glue refilled
      }, 6000),
      setTimeout(() => {
        if (rt) return // step 34: with a program loaded, let it run (no abort)
        alarms.raise('E1202')
        machine.abort() // P1 → Abort (design: E-stop, P1 alarm → Aborting)
      }, 12000)
    )
  }
  if (s.state === 'RESETTING') fresh()
  if (s.state === 'ABORTING') io.unforceAll('runtime', current, 'abort') // step 38
  if (s.state === 'ABORTING') motion.abort() // step 39
  if (s.state === 'STARTING') motion.haltManual()
  if (s.state === 'STOPPED') alarms.clear('E1202') // cleared by Reset after the abort
})
const reply = (ws, id, r) => send(ws, { t: 'res', id, ...r })

wss.on('connection', (ws) => {
  console.log('studio connected')
  send(ws, { t: 'state', seq: ++seq, v: vals(), pc: pcs() })
  send(ws, machineEvt(machine.status))
  send(ws, { t: 'evt', ts: Date.now(), ...alarms.snapshot() })
  send(ws, hwEvt()) // step 38
  send(ws, { t: 'evt', ...io.snapshot() })
  send(ws, { t: 'evt', ...motion.axesEvt() }) // step 39
  send(ws, { t: 'evt', ...motion.pointsEvt() })
  send(ws, { t: 'evt', ...recipes.recipeEvt() }) // step 40

  ws.on('close', () => {
    if (!wss.clients.size) trace.command('trace_stop', {}) // step 42: nobody to send it to
  })
  ws.on('message', (raw) => {
    let m
    try {
      m = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (m.t === 'ping')
      return send(ws, { t: 'pong', version: '0.0.0-mock', cycle_us: 1000, cycle_max_us: 1000 + Math.round(Math.random() * 150) })
    if (m.t !== 'cmd') return
    const mr = motion.command(m.op, m, machine.status.mode, machine.status.state) // step 39 · N05
    if (mr) return reply(ws, m.id, mr)
    const rr = recipes.command(m.op, m, machine.status.state) // step 40 · N06
    if (rr) return reply(ws, m.id, rr)
    const tr = trace.command(m.op, m) // step 42 · N08
    if (tr) {
      if (m.op === 'trace_start' && tr.ok) console.log(`trace ${tr.gen} started by ${m.user ?? 'unknown user'}`)
      return reply(ws, m.id, tr)
    }
    switch (m.op) {
      case 'start':
      case 'hold':
      case 'stop':
      case 'reset':
        reply(ws, m.id, machine.command(m.op))
        break
      case 'mode': {
        const was = machine.status.mode
        const r = machine.setMode(m.mode)
        if (r.ok && was === 'Maintenance' && m.mode !== 'Maintenance') io.unforceAll(m.user, current, 'leaving Maintenance') // step 38
        if (r.ok && was === 'Manual' && m.mode !== 'Manual') motion.haltManual() // step 39
        reply(ws, m.id, r)
        break
      }
      case 'force':
        reply(ws, m.id, io.force(m.tag, m.value, m.user, machine.status.mode, current(m.tag)))
        break
      case 'unforce':
        reply(ws, m.id, io.unforce(m.tag, m.user, current(m.tag)))
        break
      case 'unforce_all':
        reply(ws, m.id, io.unforceAll(m.user, current))
        break
      case 'ack':
        reply(ws, m.id, alarms.ack(m.code, m.user))
        break
      case 'shelve': // step 41 · N07
        reply(ws, m.id, alarms.shelve(m.code, m.minutes, m.user))
        break
      case 'unshelve':
        reply(ws, m.id, alarms.unshelve(m.code, m.user))
        break
      case 'alarm_flood':
        reply(ws, m.id, alarms.flood(m.count, true)) // the mock stands in for the SimCard
        break
      case 'download': {
        if (machine.status.state !== 'STOPPED')
          return reply(ws, m.id, { ok: false, err: 'STATE', msg: `download only in STOPPED (now ${machine.status.state})` })
        const v = verifyRt(m.rt)
        if (!v.ok) return reply(ws, m.id, v)
        rt = m.rt
        fresh()
        console.log(`program ${rt.crc} loaded: ${rt.flows.length} flows, ${rt.flows.reduce((n, f) => n + f.steps.length, 0)} steps`)
        reply(ws, m.id, { ok: true, crc: rt.crc })
        broadcast(machineEvt(machine.status)) // everyone sees the new program CRC
        break
      }
      case 'write': {
        // a simulated value by tag id; step 38: on an input = a simulated sensor (audited)
        const t = ioTags[m.tag]
        if (!Number.isInteger(m.tag) || (!t && !runner)) return reply(ws, m.id, { ok: false, err: 'UNKNOWN_TAG', msg: `no tag ${m.tag} in tags.json` })
        if (t && isInputKind(t.kind)) {
          io.simulated(m.tag, m.value, current(m.tag) ?? (t.kind === 'DI' ? false : 0), m.user)
          ioVals.set(m.tag, m.value)
          runner?.values.delete(m.tag)
        } else if (runner) runner.values.set(m.tag, m.value)
        else ioVals.set(m.tag, m.value)
        reply(ws, m.id, { ok: true })
        break
      }
      default:
        send(ws, { t: 'res', id: m.id, ok: false, err: 'UNKNOWN_OP', msg: `op '${m.op}' not supported by mock` })
    }
  })
})

// 20 Hz: the flow engine runs while EXECUTE; every cycle a state frame (pc per flow, values by tag id)
setInterval(() => {
  if (machine.running && runner) runner.tick(50)
  motion.tick(50) // step 39
  alarms.tick() // step 41
  const v = vals()
  lastVals = { ...lastVals, ...v }
  broadcast({ t: 'state', seq: ++seq, v, pc: pcs() })
}, 50)

console.log(`mock runtime listening on ws://127.0.0.1:${PORT}`)
