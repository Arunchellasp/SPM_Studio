import { afterEach, describe, expect, it, vi } from 'vitest'
import demo from '../../../../../../projects/demo/tags.json'
import type { Tag } from '@shared/ipc'
import { changedAt, ioFrom, useLive } from '../../stores/live.store'
import { useFeedback } from '../../stores/feedback.store'
import { changeMode } from '../../shell/header.view'
import { onlineView } from '../sequence/online'
import { changedText, forceView, ioChannels, ioTree, parseAnalog, simulateView, stateText, type IoContext } from './io'

const tags = (demo as { tags: Tag[] }).tags
const id = (n: string): number => tags.findIndex((t) => t.name === n)
const X: IoContext = { link: 'online', role: 'Engineer', mode: 'Maintenance', hw: { card: 'SimCard', sim: true } }

afterEach(() => useLive.setState({ forces: {}, audit: [], hw: null, changed: {} }))

describe('N04 I/O (step 38): card tree and channels from the tags', () => {
  it('U-38.10 the tree: axes and one group per bus · slave · kind, with how many channels are bound', () => {
    const t = ioTree(tags)
    expect(t.axes.map((a) => a.name)).toEqual(['AX_S1_X', 'AX_S1_Z'])
    expect(t.groups.map((g) => [g.label, g.used])).toEqual([
      ['EtherCAT 3 · DI 0–15', 4],
      ['EtherCAT 4 · DO 0–15', 3],
      ['EtherCAT 5 · AI 0–15', 1],
      ['EtherCAT 6 · AO 0–15', 1]
    ])
  })

  it('U-38.11 16 channels per group: the bound tag, its live value, forced or real, spare ones empty', () => {
    const g = ioTree(tags).groups[0]!
    const vo = id('DI_S1_PartPresent')
    const rows = ioChannels(g, tags, { [String(vo)]: true }, { [vo]: { tag: vo, name: 'DI_S1_PartPresent', value: true, by: 'A', time: '08:00:00' } }, { [String(vo)]: 1 })
    expect(rows).toHaveLength(16)
    expect(rows[0]).toMatchObject({ label: 'DI0', id: vo, value: true, forced: { by: 'A' }, changed: 1 })
    expect(stateText(rows[0]!)).toBe('● ON')
    expect(rows[1]!.tag?.name).toBe('DI_S1_ClampOpen')
    expect(stateText(rows[1]!)).toBe('–') // no value from the runtime yet
    expect(rows[3]!.tag).toBeUndefined() // spare
    expect(rows[8]!.tag?.name).toBe('DI_S2_DoorClosed')
    const ai = ioChannels(ioTree(tags).groups[2]!, tags, { [String(id('AI_Sealer_Temp'))]: 182.345 }, {}, {})
    expect(stateText(ai[1]!)).toBe('182.3 degC')
  })

  it('U-38.12 Force: online · role · Maintenance; Simulate: inputs on a simulated card — each refusal says why', () => {
    const g = ioTree(tags)
    const di = ioChannels(g.groups[0]!, tags, {}, {}, {})[0]!
    const dout = ioChannels(g.groups[1]!, tags, {}, {}, {})[2]!
    expect(forceView(dout, X).enabled).toBe(true)
    expect(forceView(dout, { ...X, mode: 'Auto' })).toEqual({ enabled: false, why: 'Forcing only in Maintenance mode (now Auto)' })
    expect(forceView(dout, { ...X, role: 'Operator' })).toEqual({ enabled: false, why: 'Your role (Operator) may not force I/O' })
    expect(forceView(dout, { ...X, link: 'offline' }).why).toBe('Runtime OFFLINE — nothing can be forced')
    expect(forceView(ioChannels(g.groups[1]!, tags, {}, {}, {})[0]!, X).why).toBe('Spare channel — no tag bound')
    expect(simulateView(di, { ...X, mode: 'Auto' }).enabled).toBe(true) // any mode
    expect(simulateView(di, { ...X, hw: { card: 'GTS-800', sim: false } }).why).toBe("Only on a simulated card — GTS-800's inputs come from their sensors")
    expect(simulateView(dout, X).why).toBe('Only inputs can be simulated')
    expect(parseAnalog('3,5')).toEqual({ ok: true, value: 3.5 })
    expect(parseAnalog('x')).toEqual({ ok: false, why: "'x' is not a number" })
    expect(changedText(new Date(2026, 10, 30, 8, 1, 2, 30).getTime())).toBe('08:01:02.030')
  })

  it('U-38.13 the live store: evt hw / forces / force / audit, and the time each value changed', () => {
    let s = { forces: {}, audit: [] } as Parameters<typeof ioFrom>[1]
    expect(ioFrom({ ev: 'hw', ts: 1, card: 'SimCard', sim: true }, s)).toEqual({ hw: { card: 'SimCard', sim: true } })
    s = { ...s, ...ioFrom({ ev: 'forces', ts: 1, list: [{ tag: 11, name: 'DO_S1_ClampValve', value: true, by: 'A', time: 't' }] }, s) }
    expect(Object.keys(s.forces)).toEqual(['11'])
    s = { ...s, ...ioFrom({ ev: 'force', ts: 2, tag: 11, name: 'DO_S1_ClampValve', value: null, by: 'A', time: 't' }, s) }
    expect(s.forces).toEqual({})
    s = { ...s, ...ioFrom({ t: 'evt', ev: 'audit', ts: 3, time: 'x', user: 'A', action: 'force', tag: 'T', kind: 'DO', value: true, was: false }, s) }
    expect(s.audit).toEqual([{ time: 'x', user: 'A', action: 'force', tag: 'T', kind: 'DO', value: true, was: false }])
    const c = changedAt({ '1': true, '2': 5 }, { '1': false, '2': 5, '3': 1 }, { '2': 7 }, 99)
    expect(c).toEqual({ '1': 99, '2': 7, '3': 99 })
    const same = { '2': 7 }
    expect(changedAt({ '2': 5 }, { '2': 5 }, same, 99)).toBe(same) // nothing changed: the same object (no re-render)
  })

  it('U-38.14 leaving Maintenance with forces asks first (Cancel keeps the mode); forced values on N02 get ⓕ', async () => {
    const setMode = vi.fn()
    useLive.setState({ forces: { 11: { tag: 11, name: 'DO_S1_ClampValve', value: true, by: 'A', time: 't' } } })
    const p = changeMode('Maintenance', 'Auto', setMode)
    expect(useFeedback.getState().dialog?.title).toBe('Remove all forces?')
    expect(useFeedback.getState().dialog?.message).toMatch(/^1 I\/O channel is forced\./)
    useFeedback.getState().closeDialog(false)
    await p
    expect(setMode).not.toHaveBeenCalled()
    const q = changeMode('Maintenance', 'Auto', setMode)
    useFeedback.getState().closeDialog(true)
    await q
    expect(setMode).toHaveBeenCalledWith('Auto')
    useLive.setState({ forces: {} })
    await changeMode('Maintenance', 'Manual', setMode) // nothing forced: no question
    expect(setMode).toHaveBeenLastCalledWith('Manual')
    const rt = { schema: 'spm.rt/1', crc: 'AAAAAAAA', tags_crc: '0', flows: [{ name: 'F', id: 0, station: 'S1', autostart: false, steps: [] }] }
    const node = { id: 'n1', type: 'set_do', position: { x: 0, y: 0 }, data: { p: { tag: 'DO_S1_ClampValve' }, name: '', label: 'n1' } }
    const v = onlineView({
      link: 'online',
      prog: 'AAAAAAAA',
      rt: rt as never,
      flowName: 'F',
      pc: {},
      values: { [String(id('DO_S1_ClampValve'))]: true },
      tags,
      nodes: [node as never],
      links: 0,
      dirty: false,
      forced: new Set([id('DO_S1_ClampValve')])
    })
    expect(v.live.n1).toBe('DO_S1_ClampValve = TRUE ⓕ')
  })
})
