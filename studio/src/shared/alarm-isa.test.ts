import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alarmState, applyAlarm, type AlarmEntry, type AlarmEvent } from './alarms'
import { AlarmBook, FLOOD_CLEAR_MS } from './alarm-sim'
import { MemoryAlarmHistory, alarmRecorder, query, rowText, topOf, type HistoryRow } from './alarm-history'
import { SqliteAlarmHistory } from '../main/history/alarm-history-db'

const T = new Date(2026, 10, 30, 13, 0, 0).getTime()
const raise = (code: string, priority: 1 | 2 | 3 | 4 = 1): AlarmEvent => ({
  ev: 'alarm',
  act: 'raise',
  code,
  text: `${code} text`,
  priority,
  time: '13:00:00'
})
const step = (l: AlarmEntry[], e: AlarmEvent, ts = T): AlarmEntry[] => applyAlarm(l, e, ts).alarms
const st = (l: AlarmEntry[], code: string): string => alarmState(l.find((a) => a.code === code))

describe('N07 Alarms (step 41): the ISA-18.2 state machine — one rule for spm_rt, the stand-ins and the screens', () => {
  it('U-41.6 normal → unack → acked → normal · unack → rtn_unack → normal · shelved, and back · first out · since', () => {
    let l: AlarmEntry[] = []
    expect(st(l, 'E1')).toBe('normal')
    l = step(l, raise('E1'))
    expect(st(l, 'E1')).toBe('unack')
    expect(l[0]).toMatchObject({ first_out: true, since: T })
    l = step(l, raise('W2', 3))
    expect(l[1]!.first_out).toBe(false) // E1 was active
    l = step(l, { ev: 'alarm', act: 'ack', code: 'E1', time: 't', by: 'A' })
    expect(st(l, 'E1')).toBe('acked')
    l = step(l, { ev: 'alarm', act: 'clear', code: 'E1', time: 't' })
    expect(st(l, 'E1')).toBe('normal')
    l = step(l, { ev: 'alarm', act: 'clear', code: 'W2', time: 't' })
    expect(st(l, 'W2')).toBe('rtn_unack')
    // shelve: out of sight; raised again while shelved: still shelved; time up while active: unack again
    let r = applyAlarm(l, {
      ev: 'alarm',
      act: 'shelve',
      code: 'W2',
      time: '13:01:00',
      by: 'A. Engineer',
      minutes: 60,
      until: T + 3_600_000
    })
    expect(r.line).toEqual({ time: '13:01:00', text: 'W2 shelved by A. Engineer for 60 min' })
    l = r.alarms
    expect(st(l, 'W2')).toBe('shelved')
    l = step(l, raise('W2', 3))
    expect(st(l, 'W2')).toBe('shelved')
    expect(l.find((a) => a.code === 'W2')!.active).toBe(true)
    r = applyAlarm(l, { ev: 'alarm', act: 'unshelve', code: 'W2', time: '14:01:00', by: 'expired' })
    expect(r.line).toEqual({ time: '14:01:00', text: 'W2 shelving ended' })
    expect(st(r.alarms, 'W2')).toBe('unack')
    // shelved and gone meanwhile: unshelve takes it out
    l = step(step(r.alarms, { ev: 'alarm', act: 'shelve', code: 'W2', time: 't', by: 'A', minutes: 15, until: T }), {
      ev: 'alarm',
      act: 'clear',
      code: 'W2',
      time: 't'
    })
    expect(st(l, 'W2')).toBe('shelved')
    l = step(l, { ev: 'alarm', act: 'unshelve', code: 'W2', time: 't', by: 'A' })
    expect(st(l, 'W2')).toBe('normal')
  })

  it('U-41.7 the stand-in runtime: shelve rules and words, ack refused while shelved, the shelf ends by itself, the flood test', () => {
    let now = T
    const sent: AlarmEvent[] = []
    const book = new AlarmBook(
      (e) => sent.push(e),
      [],
      () => new Date(now)
    )
    book.raise('W0310')
    expect(book.shelve('NOPE', 60, 'A')).toEqual({ ok: false, err: 'ALARM', msg: 'no alarm NOPE in the list' })
    expect(book.shelve('W0310', 0, 'A')).toEqual({ ok: false, err: 'VALUE', msg: 'shelve for 1 … 480 whole minutes (8 h at most)' })
    expect(book.shelve('W0310', '1h', 'A')).toEqual({ ok: false, err: 'VALUE', msg: 'minutes must be a number' })
    expect(book.unshelve('W0310', 'A')).toEqual({ ok: false, err: 'ALARM', msg: 'W0310 is not shelved' })
    expect(book.shelve('W0310', 1, 'A. Engineer')).toEqual({ ok: true })
    expect(sent.at(-1)).toEqual({
      ev: 'alarm',
      act: 'shelve',
      code: 'W0310',
      time: '13:00:00',
      by: 'A. Engineer',
      minutes: 1,
      until: T + 60_000
    })
    expect(book.shelve('W0310', 1, 'B')).toEqual({ ok: false, err: 'ALARM', msg: 'W0310 is shelved already (by A. Engineer)' })
    expect(book.ack('W0310', 'A')).toEqual({ ok: false, err: 'ALARM', msg: 'W0310 is shelved — unshelve it first' })
    now += 59_999
    book.tick()
    expect(alarmState(book.list[0])).toBe('shelved')
    now += 1
    book.tick()
    expect(alarmState(book.list[0])).toBe('unack')
    expect(sent.at(-1)).toMatchObject({ act: 'unshelve', code: 'W0310', by: 'expired' })
    // flood
    expect(book.flood(5, false)).toEqual({ ok: false, err: 'SIM_ONLY', msg: 'the alarm flood test runs on the SimCard only' })
    expect(book.flood(61, true)).toEqual({ ok: false, err: 'VALUE', msg: 'a flood of 1 … 60 alarms' })
    expect(book.flood(25, true)).toEqual({ ok: true })
    expect(book.list).toHaveLength(26)
    expect(book.list.find((a) => a.code === 'F0001')).toMatchObject({
      text: 'Flood test alarm 1 of the SimCard (station 1)',
      priority: 1,
      first_out: false
    })
    expect(book.list.find((a) => a.code === 'F0004')!.priority).toBe(4)
    now += FLOOD_CLEAR_MS
    book.tick()
    expect(alarmState(book.list.find((a) => a.code === 'F0025'))).toBe('rtn_unack')
  })

  it('U-41.8 the history: rows from the events (text kept from the raise), what each says, newest first, Top 10', () => {
    const h = new MemoryAlarmHistory(() => T + 3 * 60_000)
    const rec = alarmRecorder((r) => h.add(r))
    rec({ ev: 'alarms', ts: T - 1, list: [{ code: 'W0310', text: 'Glue low', priority: 3, time: '12:00:00', acked: true }] })
    rec({ ev: 'alarm', ts: T, act: 'raise', code: 'E1202', text: 'Plasma lost', priority: 1, time: '13:00:00' })
    rec({ ev: 'alarm', ts: T + 60_000, act: 'clear', code: 'E1202', time: '13:01:00' })
    rec({ ev: 'alarm', ts: T + 70_000, act: 'raise', code: 'E1202', text: 'Plasma lost', priority: 1, time: '13:01:10' })
    rec({ ev: 'alarm', ts: T + 80_000, act: 'ack', code: 'E1202', time: '13:01:20', by: 'A. Engineer' })
    rec({ ev: 'alarm', ts: T + 90_000, act: 'shelve', code: 'W0310', time: '13:01:30', by: 'A. Engineer', minutes: 60, until: T })
    rec({ ev: 'alarm', ts: T + 95_000, act: 'unshelve', code: 'W0310', time: '13:01:35', by: 'expired' })
    rec({ ev: 'machine', ts: T, state: 'IDLE' })
    return Promise.all([h.list({}), h.list({ code: 'W0310' }), h.top(7)]).then(([all, w, top]) => {
      expect(all).toHaveLength(6)
      expect(all.map(rowText)).toEqual([
        'Shelving ended (time up)',
        'Shelved by A. Engineer for 60 min',
        'Acknowledged by A. Engineer',
        'Raised',
        'Cleared (condition gone)',
        'Raised'
      ])
      expect(all[1]).toMatchObject({ code: 'W0310', text: 'Glue low', priority: 3 }) // known from the list on connect
      expect(w.map((r) => r.act)).toEqual(['unshelve', 'shelve'])
      // E1202: raised twice; active 60 s + still active since T+70 s (now T+180 s) = 170 s
      expect(top).toEqual([{ code: 'E1202', text: 'Plasma lost', priority: 1, raises: 2, activeMs: 170_000 }])
    })
  })
})

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})
describe('alarm history in SQLite (main, node:sqlite)', () => {
  it('U-41.9 rows are kept in the file across opens; list and Top 10 answer as the memory store', async () => {
    dir = mkdtempSync(join(tmpdir(), 'spm-alarms-'))
    const file = join(dir, 'history', 'alarms.sqlite')
    const rows: Omit<HistoryRow, 'id'>[] = [
      { ts: T, time: '13:00:00', act: 'raise', code: 'E1202', text: 'Plasma lost', priority: 1, by: '', info: '' },
      { ts: T + 60_000, time: '13:01:00', act: 'clear', code: 'E1202', text: 'Plasma lost', priority: 1, by: '', info: '' },
      { ts: T + 61_000, time: '13:01:01', act: 'raise', code: 'W0310', text: 'Glue low', priority: 3, by: '', info: '' },
      { ts: T - 8 * 86_400_000, time: '13:00:00', act: 'raise', code: 'OLD1', text: 'Last week', priority: 2, by: '', info: '' }
    ]
    const a = new SqliteAlarmHistory(file, () => T + 120_000)
    rows.forEach((r) => a.add(r))
    a.close()
    const b = new SqliteAlarmHistory(file, () => T + 120_000)
    const list = await b.list({ limit: 2 })
    expect(list.map((r) => [r.id, r.code, r.act])).toEqual([
      [4, 'OLD1', 'raise'],
      [3, 'W0310', 'raise']
    ])
    expect((await b.list({ code: 'E1202' })).map((r) => r.act)).toEqual(['clear', 'raise'])
    const top = await b.top(7)
    expect(top).toEqual(
      topOf(
        query(
          rows.map((r, i) => ({ ...r, id: i + 1 })),
          {}
        ).reverse(),
        T + 120_000 - 7 * 86_400_000,
        T + 120_000
      )
    )
    expect(top.map((t) => [t.code, t.raises, t.activeMs])).toEqual([
      ['E1202', 1, 60_000], // same raises: the longer active first
      ['W0310', 1, 59_000]
    ])
    b.close()
  })
})
