/**
 * Runtime bridge: the one WebSocket link from the studio to the C runtime.
 * - reconnects with back-off
 * - request / response by id, with timeout
 * - merges state diffs, forwards them to windows at most ~30 times per second
 * - ping every second; link marked offline if no pong for 2.5 s (checked every 250 ms → OFFLINE within 3 s)
 * - while retrying, the link stays 'offline' (no flicker to 'connecting' on every try) — step 31
 * - keeps the last machine state and the alarm list, so a window that loads later gets them (getReplay) — step 33
 *   step 38: also the card (evt hw) and the forces (evt forces / force) — N04 of a window loaded after connecting
 *   step 39: also the axes (evt axes) and the points (evt points / teach) — N05
 *   step 40: also the active recipe (evt recipe) — N06
 * - step 42: binary frames are the trace (N08): handed on as they are, the screen decodes them (shared/trace.ts)
 * - every new connection starts clean (values, pc, replay) — it may be a different runtime — step 34
 */
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { parseFrame, type CmdMsg } from '@shared/protocol'
import { alarmFrom, applyAlarm, type AlarmEntry } from '@shared/alarms'
import { LINK, type CommandResult, type RuntimeEvent, type RuntimeState, type RuntimeStatus } from '@shared/ipc'

const REQUEST_TIMEOUT_MS = 2000
const PUBLISH_MS = 33

type Pending = { resolve: (r: CommandResult) => void; timer: NodeJS.Timeout }

export interface BridgeEvents {
  status: [RuntimeStatus]
  state: [RuntimeState]
  event: [RuntimeEvent]
  trace: [Uint8Array]
}

export class RuntimeBridge extends EventEmitter<BridgeEvents> {
  private ws: WebSocket | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private backoff: number = LINK.BACKOFF_MIN_MS
  private stopped = false
  private lastPong = 0
  private heartbeat?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private publishTimer?: NodeJS.Timeout
  private dirty = false
  private state: RuntimeState = { seq: 0, values: {}, pc: {} }
  private status: RuntimeStatus
  /** step 33: what a window needs that the runtime sends only on connect or on a change */
  private lastMachine?: RuntimeEvent
  private alarms: AlarmEntry[] | null = null
  private lastHw?: RuntimeEvent
  private forces: Map<number, Record<string, unknown>> | null = null
  private lastAxes?: RuntimeEvent
  private points: Map<number, Record<string, unknown>> | null = null
  private lastRecipe?: RuntimeEvent

  constructor(private readonly url: string) {
    super()
    this.status = { link: 'connecting', url }
  }

  start(): void {
    this.stopped = false
    this.connect()
    this.heartbeat = setInterval(() => this.ping(), LINK.PING_MS)
    this.watchdog = setInterval(() => this.watch(), LINK.WATCHDOG_MS)
    this.publishTimer = setInterval(() => this.flush(), PUBLISH_MS)
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.heartbeat)
    clearInterval(this.watchdog)
    clearInterval(this.publishTimer)
    this.ws?.close()
    this.failPending('bridge stopped')
  }

  getStatus(): RuntimeStatus {
    return this.status
  }

  getState(): RuntimeState {
    return this.state
  }

  command(op: string, args: Record<string, unknown> = {}): Promise<CommandResult> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, err: 'OFFLINE', msg: 'runtime not connected' })
    }
    const id = this.nextId++
    const msg: CmdMsg = { ...args, t: 'cmd', id, op }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ ok: false, err: 'TIMEOUT', msg: `no reply to '${op}' within ${REQUEST_TIMEOUT_MS} ms` })
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve, timer })
      this.ws!.send(JSON.stringify(msg))
    })
  }

  // ------------------------------------------------------------------ internals
  private connect(): void {
    if (this.stopped) return
    if (this.status.link !== 'offline') this.setStatus({ link: 'connecting' }) // first try only
    const ws = new WebSocket(this.url)
    this.ws = ws

    ws.on('open', () => {
      this.backoff = LINK.BACKOFF_MIN_MS
      this.lastPong = Date.now()
      // step 34 (found on the PC): a new connection may be a new runtime — forget the old values, pc and
      // replay copies; the runtime sends what it has now (state frame, machine, alarms) right after connecting
      this.state = { seq: 0, values: {}, pc: {} }
      this.lastMachine = undefined
      this.alarms = null
      this.lastHw = undefined
      this.forces = null
      this.lastAxes = undefined
      this.points = null
      this.lastRecipe = undefined
      this.dirty = true
      this.setStatus({ link: 'online', lastError: undefined })
      ws.send(JSON.stringify({ t: 'ping' }))
    })
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        // step 42: one trace frame (a Buffer, or its parts) — no parsing here, main only passes it on
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        this.emit('trace', new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
        return
      }
      this.onFrame(data.toString())
    })
    ws.on('error', (e) => this.setStatus({ lastError: e.message }))
    ws.on('close', () => {
      this.ws = null
      this.failPending('link closed')
      this.setStatus({ link: 'offline' })
      if (!this.stopped) {
        setTimeout(() => this.connect(), this.backoff)
        this.backoff = Math.min(this.backoff * 2, LINK.BACKOFF_MAX_MS)
      }
    })
  }

  private onFrame(text: string): void {
    const { msg, error } = parseFrame(text)
    if (!msg) {
      this.setStatus({ lastError: `bad frame: ${error}` })
      return
    }
    switch (msg.t) {
      case 'res': {
        const p = this.pending.get(msg.id)
        if (p) {
          clearTimeout(p.timer)
          this.pending.delete(msg.id)
          const { t: _t, id: _id, ...rest } = msg
          p.resolve(rest as CommandResult)
        }
        break
      }
      case 'state':
        this.state = {
          seq: msg.seq,
          values: { ...this.state.values, ...msg.v },
          pc: { ...this.state.pc, ...msg.pc }
        }
        this.dirty = true
        break
      case 'evt':
        this.remember(msg as RuntimeEvent)
        this.emit('event', msg as RuntimeEvent)
        break
      case 'pong':
        this.lastPong = Date.now()
        this.setStatus({ runtimeVersion: msg.version, cycleUs: msg.cycle_us, cycleMaxUs: msg.cycle_max_us })
        break
    }
  }

  /** the events a newly loaded window needs to show the machine as it is now (sent on did-finish-load) */
  getReplay(): RuntimeEvent[] {
    const out: RuntimeEvent[] = []
    if (this.lastMachine) out.push(this.lastMachine)
    if (this.alarms) out.push({ ev: 'alarms', ts: this.alarmTs, list: this.alarms })
    if (this.lastHw) out.push(this.lastHw)
    if (this.forces) out.push({ ev: 'forces', ts: this.alarmTs, list: [...this.forces.values()] })
    if (this.lastAxes) out.push(this.lastAxes)
    if (this.points) out.push({ ev: 'points', ts: this.alarmTs, list: [...this.points.values()] })
    if (this.lastRecipe) out.push(this.lastRecipe)
    return out
  }

  private alarmTs = 0
  private remember(e: RuntimeEvent): void {
    if (e.ev === 'machine') this.lastMachine = e
    if (e.ev === 'hw') this.lastHw = e // step 38
    if (e.ev === 'axes') this.lastAxes = e // step 39
    if (e.ev === 'recipe') this.lastRecipe = e // step 40
    if (e.ev === 'points' && Array.isArray(e.list))
      this.points = new Map((e.list as Record<string, unknown>[]).map((p) => [Number(p.tag), p]))
    if (e.ev === 'teach' && e.point && typeof e.point === 'object') {
      const p = e.point as Record<string, unknown>
      this.points ??= new Map()
      this.points.set(Number(p.tag), p)
    }
    if (e.ev === 'forces' && Array.isArray(e.list))
      this.forces = new Map((e.list as Record<string, unknown>[]).map((f) => [Number(f.tag), f]))
    if (e.ev === 'force' && Number.isInteger(e.tag)) {
      this.forces ??= new Map()
      const { t: _t, ev: _ev, ts: _ts, ...f } = e
      if (e.value === null || e.value === undefined) this.forces.delete(e.tag as number)
      else this.forces.set(e.tag as number, f)
    }
    const a = alarmFrom(e)
    if (a) {
      this.alarms = applyAlarm(this.alarms ?? [], a, typeof e.ts === 'number' ? e.ts : Date.now()).alarms // the same rule as the screens
      this.alarmTs = e.ts
    }
  }

  private ping(): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: 'ping' }))
  }

  /** a runtime that hangs keeps the socket open but stops answering: drop the link, reconnect */
  private watch(): void {
    if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.lastPong > LINK.STALE_MS) {
      this.setStatus({ lastError: `no answer for ${LINK.STALE_MS / 1000} s (heartbeat lost)` })
      this.ws.terminate()
    }
  }

  private flush(): void {
    if (!this.dirty) return
    this.dirty = false
    this.emit('state', this.state)
  }

  private failPending(reason: string): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, err: 'OFFLINE', msg: reason })
      this.pending.delete(id)
    }
  }

  private setStatus(patch: Partial<RuntimeStatus>): void {
    this.status = { ...this.status, ...patch }
    this.emit('status', this.status)
  }
}
