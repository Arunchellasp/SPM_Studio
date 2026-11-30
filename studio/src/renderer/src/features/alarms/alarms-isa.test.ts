import { describe, expect, it } from 'vitest'
import type { Alarm } from '../../model/machine'
import { splitStation, helpOf } from '@shared/alarm-help'
import {
  ackView,
  alarmStateText,
  durationText,
  floodCount,
  isFlood,
  shelfText,
  shelveView,
  shownAlarms,
  topAlarm,
  unshelveView
} from './alarms'

const T = new Date(2026, 10, 30, 13, 0, 0).getTime()
const a = (o: Partial<Alarm>): Alarm => ({ code: 'E1', text: 't', priority: 1, time: '13:00:00', acked: false, active: true, ...o })

describe('N07 (step 41): what the screens show of an alarm', () => {
  it('U-41.10 shelved alarms leave the banner, N01 and Active; state texts; duration; the shelf; the flood count', () => {
    const shelf = a({ code: 'E0', shelved: { by: 'A. Engineer', until: T + 59 * 60_000 } })
    const list = [shelf, a({ code: 'W3', priority: 3 })]
    expect(shownAlarms(list).map((x) => x.code)).toEqual(['W3'])
    expect(topAlarm(list)!.code).toBe('W3') // a P1 shelved: the banner shows the next
    expect(alarmStateText(shelf)).toBe('Shelved')
    expect(alarmStateText(a({ active: false }))).toBe('Cleared · unacked')
    expect(alarmStateText(a({ acked: true }))).toBe('Active · acked')
    expect(durationText(T - 15_000, T)).toBe('00:00:15')
    expect(durationText(T - 3_725_000, T)).toBe('01:02:05')
    expect(durationText(undefined, T)).toBe('—')
    expect(shelfText(shelf, T)).toBe('by A. Engineer until 13:59 (59 min left)')
    const flood = Array.from({ length: 11 }, (_, i) => a({ code: `F${i}`, since: T - i * 1000 }))
    expect(floodCount([...flood, a({ code: 'old', since: T - 11 * 60_000 })], T)).toBe(11)
    expect(isFlood(flood, T)).toBe(true) // ISA-18.2: more than 10 in 10 minutes
    expect(isFlood(flood.slice(1), T)).toBe(false)
  })

  it('U-41.11 who may shelve and acknowledge, and why not', () => {
    const shelf = a({ shelved: { by: 'A. Engineer', until: T } })
    expect(ackView(shelf, 'online', 'Engineer')).toEqual({ enabled: false, why: 'E1 is shelved — unshelve it first' })
    expect(shelveView(a({}), 'online', 'Engineer').enabled).toBe(true)
    expect(shelveView(a({}), 'online', 'Operator')).toEqual({ enabled: false, why: 'Your role (Operator) may not shelve alarms' })
    expect(shelveView(shelf, 'online', 'Engineer').why).toBe('E1 is shelved already (by A. Engineer)')
    expect(shelveView(a({}), 'offline', 'Engineer').why).toBe('Runtime OFFLINE')
    expect(unshelveView(shelf, 'online', 'Technician').enabled).toBe(true)
    expect(splitStation('Plasma ready signal lost during cleaning (station 2)')).toEqual({
      message: 'Plasma ready signal lost during cleaning',
      station: 'Station 2'
    })
    expect(splitStation('No part')).toEqual({ message: 'No part', station: '' })
    expect(helpOf('E1202')!.action).toBe('Check generator power and gas; press Reset, then Start')
    expect(helpOf('F0007')!.action).toMatch(/after 60 s/)
    expect(helpOf('X1')).toBeUndefined()
  })
})
