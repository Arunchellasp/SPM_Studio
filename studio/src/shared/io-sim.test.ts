import { describe, expect, it } from 'vitest'
import demo from '../../../projects/demo/tags.json'
import { forceRefusal, IoBook, stampOf, type IoEvent, type IoTag } from './io-sim'
import { may } from './roles'

const tags = (demo as { tags: IoTag[] }).tags
const id = (n: string): number => tags.findIndex((t) => t.name === n)
const at = new Date(2026, 10, 30, 8, 41, 7, 123)
const book = (): { b: IoBook; sent: IoEvent[] } => {
  const sent: IoEvent[] = []
  return {
    b: new IoBook(
      () => tags,
      (e) => sent.push(e),
      () => at
    ),
    sent
  }
}

describe('stand-in runtime: N04 forces (step 38) — the rules and words of spm_rt', () => {
  it("U-38.7 refusals are the C runtime's: unknown tag, not I/O, not Maintenance, wrong value type", () => {
    expect(forceRefusal(999, undefined, true, 'Maintenance')).toEqual({ ok: false, err: 'UNKNOWN_TAG', msg: 'no tag 999 in tags.json' })
    expect(forceRefusal(id('AX_S1_X'), tags[id('AX_S1_X')], 5, 'Maintenance')?.msg).toBe(
      'AX_S1_X is a AXIS — only DI, DO, AI and AO tags can be forced'
    )
    expect(forceRefusal(id('R_PartCount'), tags[id('R_PartCount')], 5, 'Maintenance')?.err).toBe('NOT_IO')
    expect(forceRefusal(id('DO_S1_ClampValve'), tags[id('DO_S1_ClampValve')], true, 'Auto')).toEqual({
      ok: false,
      err: 'MODE',
      msg: 'forcing only in Maintenance mode (now Auto)'
    })
    expect(forceRefusal(id('DO_S1_ClampValve'), tags[id('DO_S1_ClampValve')], 1, 'Maintenance')?.msg).toBe(
      'DO_S1_ClampValve is BOOL: force it to true or false'
    )
    expect(forceRefusal(id('AI_Sealer_Temp'), tags[id('AI_Sealer_Temp')], true, 'Maintenance')?.msg).toBe(
      'AI_Sealer_Temp is a number: force it to a number'
    )
    expect(forceRefusal(id('AI_Sealer_Temp'), tags[id('AI_Sealer_Temp')], 21.5, 'Maintenance')).toBeNull()
    expect(may('Operator', 'force')).toBe(false)
    expect(may('Technician', 'force')).toBe(false) // step 44: design N10 'Force I/O' — Engineer, Admin
    expect(may('Engineer', 'force')).toBe(true)
    expect(may('Viewer', 'simulate')).toBe(false)
  })

  it('U-38.8 force → evt force + audit line (who, value, was); the values show it; Release returns; leaving Maintenance ends all', () => {
    const { b, sent } = book()
    const vo = id('DO_S1_ClampValve')
    expect(b.force(vo, true, 'A. Engineer', 'Maintenance', false)).toEqual({ ok: true })
    expect(sent[0]).toEqual({
      ev: 'force',
      ts: at.getTime(),
      tag: vo,
      name: 'DO_S1_ClampValve',
      value: true,
      by: 'A. Engineer',
      time: '08:41:07'
    })
    expect(sent[1]).toEqual({
      ev: 'audit',
      ts: at.getTime(),
      time: '2026-11-30 08:41:07.123',
      user: 'A. Engineer',
      action: 'force',
      tag: 'DO_S1_ClampValve',
      kind: 'DO',
      value: true,
      was: false
    })
    expect(b.apply({ [String(vo)]: false, '1': 3 })).toEqual({ [String(vo)]: true, '1': 3 })
    expect(b.snapshot()).toMatchObject({ ev: 'forces', list: [{ tag: vo, value: true, by: 'A. Engineer' }] })
    expect(b.unforce(vo, 'A. Engineer', false)).toEqual({ ok: true })
    expect(sent[2]).toMatchObject({ ev: 'force', tag: vo, value: null })
    expect(sent[3]).toMatchObject({ ev: 'audit', action: 'unforce', value: false, was: true })
    expect(b.unforce(vo, 'A. Engineer', false)).toEqual({ ok: false, err: 'NOT_FORCED', msg: 'DO_S1_ClampValve is not forced' })
    b.force(vo, true, 'A. Engineer', 'Maintenance', false)
    b.force(id('DI_S1_PartPresent'), true, 'A. Engineer', 'Maintenance', false)
    sent.length = 0
    b.unforceAll('A. Engineer', () => false, 'leaving Maintenance')
    expect(b.forces.size).toBe(0)
    expect(sent.filter((e) => e.ev === 'audit').map((e) => [e.tag, e.why])).toEqual([
      ['DO_S1_ClampValve', 'leaving Maintenance'],
      ['DI_S1_PartPresent', 'leaving Maintenance']
    ])
  })

  it('U-38.9 a simulated sensor is audited (not a force); the stamp is local date + time with ms', () => {
    const { b, sent } = book()
    b.simulated(id('DI_S2_DoorClosed'), true, false, 'A. Engineer')
    expect(sent).toEqual([
      expect.objectContaining({ ev: 'audit', action: 'simulate', tag: 'DI_S2_DoorClosed', kind: 'DI', value: true, was: false })
    ])
    expect(b.forces.size).toBe(0)
    expect(stampOf(new Date(2026, 0, 2, 3, 4, 5, 6))).toBe('2026-01-02 03:04:05.006')
  })
})
