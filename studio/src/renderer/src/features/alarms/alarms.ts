/**
 * Alarm logic (step 14): pure functions shared by the banner, the N01 list and N07.
 * Step 41: ISA-18.2 states (shared/alarms.ts alarmState), shelving, first out, duration, the flood count.
 */
import type { Alarm } from '../../model/machine'
import type { LinkState } from '@shared/ipc'
import { alarmState, SHELVE_MAX_MIN } from '@shared/alarms'
import { FLOOD_COUNT, FLOOD_WINDOW_MS } from '@shared/alarm-history'
import { may, type Role } from '@shared/roles'

/** most important first: priority 1 before 2 …; same priority → newest first (ISA-18.2 display order) */
export function sortAlarms(alarms: readonly Alarm[]): Alarm[] {
  return [...alarms].sort((a, b) => a.priority - b.priority || b.time.localeCompare(a.time))
}

/** step 41: what the banner, N01 and N07 › Active show — a shelved alarm is out of sight until its time is up */
export const shownAlarms = (alarms: readonly Alarm[]): Alarm[] => alarms.filter((a) => !a.shelved)
export const shelvedAlarms = (alarms: readonly Alarm[]): Alarm[] => alarms.filter((a) => !!a.shelved)

/** the alarm the banner shows: the first after sorting, not shelved (undefined when there is none) */
export function topAlarm(alarms: readonly Alarm[]): Alarm | undefined {
  return sortAlarms(shownAlarms(alarms))[0]
}

/** text of the State column; step 33: 'Cleared · unacked' = gone, but nobody acknowledged it yet; step 41: shelved */
export function alarmStateText(a: Alarm): string {
  switch (alarmState(a)) {
    case 'shelved':
      return 'Shelved'
    case 'rtn_unack':
      return 'Cleared · unacked'
    case 'acked':
      return 'Active · acked'
    default:
      return 'Active · unacked'
  }
}

/** step 41: how long it is active — 'hh:mm:ss' from its raise (since) to now */
export function durationText(since: number | undefined, now: number): string {
  if (since === undefined) return '—'
  const s = Math.max(0, Math.floor((now - since) / 1000))
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':')
}
/** step 41: 'until 13:37 (59 min left)' */
export function shelfText(a: Alarm, now: number): string {
  if (!a.shelved) return ''
  const d = new Date(a.shelved.until)
  const left = Math.max(0, Math.ceil((a.shelved.until - now) / 60_000))
  return `by ${a.shelved.by} until ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} (${left} min left)`
}
/** step 41 · ISA-18.2 alarm flood: more than 10 alarms raised in the last 10 minutes */
export function floodCount(alarms: readonly Alarm[], now: number): number {
  return alarms.filter((a) => a.since !== undefined && now - a.since <= FLOOD_WINDOW_MS).length
}
export const isFlood = (alarms: readonly Alarm[], now: number): boolean => floodCount(alarms, now) > FLOOD_COUNT

/** step 41: shelving choices (always time-limited) */
export const SHELVE_CHOICES = [
  { minutes: 15, label: '15 min' },
  { minutes: 60, label: '1 h' },
  { minutes: SHELVE_MAX_MIN, label: '8 h' }
] as const
export function shelveView(a: Alarm | undefined, link: LinkState, role: Role): { enabled: boolean; why: string } {
  if (!a) return { enabled: false, why: 'Choose an alarm' }
  if (a.shelved) return { enabled: false, why: `${a.code} is shelved already (by ${a.shelved.by})` }
  if (link !== 'online') return { enabled: false, why: 'Runtime OFFLINE' }
  if (!may(role, 'alarm:shelve')) return { enabled: false, why: `Your role (${role}) may not shelve alarms` }
  return { enabled: true, why: `Hide ${a.code} for a while — it comes back by itself` }
}
export function unshelveView(a: Alarm, link: LinkState, role: Role): { enabled: boolean; why: string } {
  if (link !== 'online') return { enabled: false, why: 'Runtime OFFLINE' }
  if (!may(role, 'alarm:shelve')) return { enabled: false, why: `Your role (${role}) may not unshelve alarms` }
  return { enabled: true, why: `Show ${a.code} again now` }
}

/** hh:mm:ss of a Date (machine local time) — since step 33 in shared/alarms.ts (the runtime stand-ins use it too) */
export { clockText } from '@shared/alarms'

/** step 33: may this alarm be acknowledged now, and if not, why (the button's tooltip) */
export function ackView(a: Alarm, link: LinkState, role: Role): { enabled: boolean; why: string } {
  if (a.shelved) return { enabled: false, why: `${a.code} is shelved — unshelve it first` }
  if (a.acked) return { enabled: false, why: `${a.code} is already acknowledged` }
  if (link !== 'online') return { enabled: false, why: 'Runtime OFFLINE — acknowledge when it is back' }
  if (!may(role, 'ack')) return { enabled: false, why: `Your role (${role}) may not acknowledge alarms` }
  return { enabled: true, why: `Acknowledge ${a.code}` }
}
