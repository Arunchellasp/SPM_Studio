import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { AddressInfo } from 'node:net'
import { RuntimeBridge } from './bridge'
import type { RuntimeState, RuntimeStatus } from '@shared/ipc'
import { decodeTraceFrame, encodeTraceFrame } from '@shared/trace'

let server: WebSocketServer | null = null
let bridge: RuntimeBridge | null = null

afterEach(() => {
  bridge?.stop()
  server?.close()
  bridge = null
  server = null
})

/** Fake runtime: answers ping and commands, sends one state frame on connect.
 *  port: listen on this one (restart test) · hung: keeps the socket open but never answers a ping */
function fakeRuntime(port = 0, hung = { on: false }): Promise<string> {
  return new Promise((resolve) => {
    server = new WebSocketServer({ host: '127.0.0.1', port }, () => resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`))
    server.on('connection', (ws: WebSocket) => {
      ws.send(JSON.stringify({ t: 'state', seq: 1, v: { '12': 1, '3': 10.5 }, pc: { '0': 2 } }))
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString())
        if (m.t === 'ping' && !hung.on) ws.send(JSON.stringify({ t: 'pong', version: 'test', cycle_us: 1000 }))
        if (m.t === 'cmd') ws.send(JSON.stringify({ t: 'res', id: m.id, ok: m.op === 'start', echo: m.flow }))
      })
    })
  })
}

const waitFor = <T>(fn: (resolve: (v: T) => void) => void, ms = 2000): Promise<T> =>
  Promise.race([new Promise<T>(fn), new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])

describe('RuntimeBridge', () => {
  it('connects, receives state and runtime version', async () => {
    bridge = new RuntimeBridge(await fakeRuntime())
    const online = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.runtimeVersion && res(s)))
    const state = waitFor<RuntimeState>((res) => bridge!.on('state', res))
    bridge.start()
    expect((await online).link).toBe('online')
    expect((await state).values['3']).toBe(10.5)
  })

  it('matches command replies by id', async () => {
    bridge = new RuntimeBridge(await fakeRuntime())
    const online = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'online' && res(s)))
    bridge.start()
    await online
    const [a, b] = await Promise.all([bridge.command('start', { flow: 'S1_Main' }), bridge.command('stop')])
    expect(a).toMatchObject({ ok: true, echo: 'S1_Main' })
    expect(b.ok).toBe(false)
  })

  it('reports offline when no runtime is listening', async () => {
    bridge = new RuntimeBridge('ws://127.0.0.1:1')
    const off = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'offline' && res(s)))
    bridge.start()
    expect((await off).link).toBe('offline')
    expect((await bridge.command('start')).err).toBe('OFFLINE')
  })

  it('U-31.1 runtime stopped → offline at once; started again → online again (reconnect)', async () => {
    const url = await fakeRuntime()
    const port = Number(url.split(':').pop())
    bridge = new RuntimeBridge(url)
    const seen: string[] = []
    bridge.on('status', (s) => seen[seen.length - 1] !== s.link && seen.push(s.link))
    const online = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'online' && res(s)))
    bridge.start()
    await online
    const t0 = Date.now()
    const off = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'offline' && res(s)))
    for (const c of server!.clients) c.terminate() // the process is killed: its sockets close
    await new Promise<void>((r) => server!.close(() => r()))
    await off
    expect(Date.now() - t0).toBeLessThan(3000)
    // retrying while nothing listens: stays 'offline', no flicker to 'connecting'
    await new Promise((r) => setTimeout(r, 1700))
    expect(bridge.getStatus().link).toBe('offline')
    const back = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'online' && res(s)), 6000)
    await fakeRuntime(port)
    await back
    expect(seen).toEqual(['connecting', 'online', 'offline', 'online'])
  }, 10000)

  it('U-31.2 runtime hangs (socket open, no pong) → offline within 3 s, with the reason', async () => {
    const hung = { on: false }
    bridge = new RuntimeBridge(await fakeRuntime(0, hung))
    const online = waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'online' && res(s)))
    bridge.start()
    await online
    hung.on = true
    const t0 = Date.now()
    const off = await waitFor<RuntimeStatus>((res) => bridge!.on('status', (s) => s.link === 'offline' && res(s)), 5000)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(off.lastError).toBe('no answer for 2.5 s (heartbeat lost)')
  }, 10000)

  it('U-33.9 the bridge keeps the machine state and the alarm list for a window that loads later (reload, second window)', async () => {
    server = null
    const url = await new Promise<string>((resolve) => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () =>
        resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`)
      )
      server.on('connection', (ws: WebSocket) => {
        const evt = (e: object): void => ws.send(JSON.stringify({ t: 'evt', ts: 1, ...e }))
        evt({ ev: 'machine', state: 'EXECUTE', mode: 'Auto' })
        evt({ ev: 'alarms', list: [] })
        evt({ ev: 'alarm', act: 'raise', code: 'W0310', text: 'Glue level low', priority: 3, time: '13:00:00' })
        evt({ ev: 'machine', state: 'ABORTED', mode: 'Auto' })
        ws.on('message', (raw) => JSON.parse(raw.toString()).t === 'ping' && ws.send(JSON.stringify({ t: 'pong' })))
      })
    })
    bridge = new RuntimeBridge(url)
    const fourth = waitFor<void>((res) => {
      let n = 0
      bridge!.on('event', () => ++n === 4 && res())
    })
    bridge.start()
    await fourth
    expect(bridge.getReplay()).toEqual([
      { t: 'evt', ts: 1, ev: 'machine', state: 'ABORTED', mode: 'Auto' },
      {
        ev: 'alarms',
        ts: 1,
        list: [
          { code: 'W0310', text: 'Glue level low', priority: 3, time: '13:00:00', acked: false, active: true, first_out: true, since: 1 }
        ]
      } // step 41: + first_out, since
    ])
  })

  it('U-38.15 the bridge also keeps the card and the forces for a window that loads later (step 38)', async () => {
    server = null
    const url = await new Promise<string>((resolve) => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () =>
        resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`)
      )
      server.on('connection', (ws: WebSocket) => {
        const evt = (e: object): void => ws.send(JSON.stringify({ t: 'evt', ts: 1, ...e }))
        evt({ ev: 'hw', card: 'SimCard', sim: true })
        evt({ ev: 'forces', list: [{ tag: 4, name: 'DO_A', value: true, by: 'A', time: '08:00:00' }] })
        evt({ ev: 'force', tag: 11, name: 'DO_B', value: false, by: 'A', time: '08:00:01' })
        evt({ ev: 'force', tag: 4, name: 'DO_A', value: null, by: 'A', time: '08:00:02' })
        ws.on('message', (raw) => JSON.parse(raw.toString()).t === 'ping' && ws.send(JSON.stringify({ t: 'pong' })))
      })
    })
    bridge = new RuntimeBridge(url)
    const fourth = waitFor<void>((res) => {
      let n = 0
      bridge!.on('event', () => ++n === 4 && res())
    })
    bridge.start()
    await fourth
    expect(bridge.getReplay()).toEqual([
      { t: 'evt', ts: 1, ev: 'hw', card: 'SimCard', sim: true },
      { ev: 'forces', ts: 0, list: [{ tag: 11, name: 'DO_B', value: false, by: 'A', time: '08:00:01' }] }
    ])
  })

  it('U-39.18 the bridge also keeps the axes and the points for a window that loads later (step 39)', async () => {
    server = null
    const url = await new Promise<string>((resolve) => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () =>
        resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`)
      )
      server.on('connection', (ws: WebSocket) => {
        const evt = (e: object): void => ws.send(JSON.stringify({ t: 'evt', ts: 1, ...e }))
        evt({ ev: 'axes', list: [{ tag: 3, name: 'AX_S1_X', state: 'Standstill', pos: 0 }] })
        evt({
          ev: 'points',
          list: [
            { tag: 20, name: 'P_A', values: { AX_S1_X: 1 }, by: null },
            { tag: 21, name: 'P_B', values: { AX_S1_X: 2 }, by: null }
          ]
        })
        evt({ ev: 'axes', list: [{ tag: 3, name: 'AX_S1_X', state: 'ContinuousMotion', pos: 4.5 }] })
        evt({ ev: 'teach', point: { tag: 21, name: 'P_B', values: { AX_S1_X: 4.5 }, by: 'A' } })
        ws.on('message', (raw) => JSON.parse(raw.toString()).t === 'ping' && ws.send(JSON.stringify({ t: 'pong' })))
      })
    })
    bridge = new RuntimeBridge(url)
    const fourth = waitFor<void>((res) => {
      let n = 0
      bridge!.on('event', () => ++n === 4 && res())
    })
    bridge.start()
    await fourth
    expect(bridge.getReplay()).toEqual([
      { t: 'evt', ts: 1, ev: 'axes', list: [{ tag: 3, name: 'AX_S1_X', state: 'ContinuousMotion', pos: 4.5 }] },
      {
        ev: 'points',
        ts: 0,
        list: [
          { tag: 20, name: 'P_A', values: { AX_S1_X: 1 }, by: null },
          { tag: 21, name: 'P_B', values: { AX_S1_X: 4.5 }, by: 'A' }
        ]
      }
    ])
  })

  it('U-40.16 the bridge also keeps the active recipe for a window that loads later (step 40)', async () => {
    server = null
    const url = await new Promise<string>((resolve) => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () =>
        resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`)
      )
      server.on('connection', (ws: WebSocket) => {
        ws.send(JSON.stringify({ t: 'evt', ev: 'recipe', ts: 1, active: null }))
        ws.send(JSON.stringify({ t: 'evt', ev: 'recipe', ts: 2, active: { recipe: 'B-04', version: 1, by: 'A', at: 'x' } }))
        ws.on('message', (raw) => JSON.parse(raw.toString()).t === 'ping' && ws.send(JSON.stringify({ t: 'pong' })))
      })
    })
    bridge = new RuntimeBridge(url)
    const second = waitFor<void>((res) => {
      let n = 0
      bridge!.on('event', () => ++n === 2 && res())
    })
    bridge.start()
    await second
    expect(bridge.getReplay()).toEqual([{ t: 'evt', ev: 'recipe', ts: 2, active: { recipe: 'B-04', version: 1, by: 'A', at: 'x' } }])
  })

  it('U-34.6 a new connection starts clean: values and pc of the previous runtime are not kept (found on the PC)', async () => {
    const serve = (port: number, first: object): Promise<string> =>
      new Promise((resolve) => {
        server = new WebSocketServer({ host: '127.0.0.1', port }, () =>
          resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`)
        )
        server.on('connection', (ws: WebSocket) => {
          ws.send(JSON.stringify({ t: 'state', seq: 1, ...first }))
          ws.on('message', (raw) => JSON.parse(raw.toString()).t === 'ping' && ws.send(JSON.stringify({ t: 'pong' })))
        })
      })
    const url = await serve(0, { v: { '9': true, '12': false }, pc: { '0': 2 } })
    const port = Number(url.split(':').pop())
    bridge = new RuntimeBridge(url)
    const first = waitFor<void>((res) => bridge!.on('state', (st) => st.values['9'] === true && res()))
    bridge.start()
    await first
    for (const c of server!.clients) c.terminate()
    await new Promise<void>((r) => server!.close(() => r()))
    // the runtime restarts: nothing loaded yet, so it sends no values and no pc
    const second = waitFor<void>((res) => bridge!.on('status', (st) => st.link === 'online' && res()), 6000)
    await serve(port, { v: {}, pc: {} })
    await second
    await new Promise((r) => setTimeout(r, 200))
    expect([bridge.getState().values, bridge.getState().pc]).toEqual([{}, {}]) // exact: toMatchObject({}) would match anything
    expect(bridge.getReplay()).toEqual([])
  }, 10000)
})

describe('RuntimeBridge · step 42', () => {
  it('U-42.12 a binary frame is the trace: handed on as bytes, untouched; text frames still work beside it', async () => {
    const bytes = encodeTraceFrame(3, 1, 0, [
      { seq: 0, t: 1000, v: [1] },
      { seq: 1, t: 2000, v: [0] }
    ])
    const url = await new Promise<string>((resolve) => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () =>
        resolve(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}`)
      )
      server.on('connection', (ws: WebSocket) => {
        ws.send(bytes, { binary: true })
        ws.send(JSON.stringify({ t: 'state', seq: 1, v: { '9': true }, pc: {} }))
      })
    })
    bridge = new RuntimeBridge(url)
    const got = waitFor<Uint8Array>((res) => bridge!.on('trace', res))
    const state = waitFor<RuntimeState>((res) => bridge!.on('state', res))
    bridge.start()
    const f = await got
    expect([...f]).toEqual([...bytes])
    const d = decodeTraceFrame(f)
    expect('frame' in d && [d.frame.gen, [...d.frame.seq], [...d.frame.v[0]!]]).toEqual([3, [0, 1], [1, 0]])
    expect((await state).values['9']).toBe(true)
  })
})
