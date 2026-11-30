/**
 * N04 I/O (Improved design › N04 'Card tree, channel mapping and diagnostics (simulate / force per channel)').
 * Step 38: the logic of the screen, without React — testable on its own.
 *   tree     the card → its axes and its I/O groups (bus · slave · kind), from the tags' addresses
 *   channels the 16 channels of one group: the tag bound to each (or spare), its live value, forced or real
 *   views    may this button be pressed now, and if not, why (the tooltip) — link · role · mode / card
 * Channels are bound to tags (programs never use a channel), so a card swap is only a re-mapping.
 */
import type { LinkState, Tag } from '@shared/ipc'
import type { ForceEntry } from '@shared/io-sim'
import { isBoolKind, isInputKind } from '@shared/io-sim'
import { may, type Role } from '@shared/roles'
import type { HwInfo } from '../../stores/live.store'

export type IoKind = 'DI' | 'DO' | 'AI' | 'AO'
export const IO_KIND_LIST: readonly IoKind[] = ['DI', 'DO', 'AI', 'AO']
/** channels per slave on the SimCard and the HCB2-1616 style modules of the design (16 in, 16 out) */
export const CHANNELS = 16

export interface IoGroup {
  id: string // "ecat:3:DI"
  bus: string
  slave: number
  kind: IoKind
  /** channels shown: 0 … n-1 (16, or more if a tag uses a higher channel) */
  n: number
  used: number
  label: string // "EtherCAT 3 · DI 0–15"
}
export interface IoTree {
  axes: { name: string; slave: number; desc?: string }[]
  groups: IoGroup[]
}

const BUS: Record<string, string> = { ecat: 'EtherCAT', sim: 'Sim' }
export const busLabel = (b: string): string => BUS[b] ?? b
const isIo = (k: string): k is IoKind => (IO_KIND_LIST as readonly string[]).includes(k)

/** the card tree from the tags: every axis, and every (bus, slave, kind) that has an I/O tag */
export function ioTree(tags: readonly Tag[]): IoTree {
  const axes: IoTree['axes'] = []
  const groups = new Map<string, IoGroup>()
  for (const t of tags) {
    if (!t.addr) continue
    if (t.kind === 'AXIS') {
      axes.push({ name: t.name, slave: t.addr.slave, ...(t.desc ? { desc: t.desc } : {}) })
      continue
    }
    if (!isIo(t.kind)) continue
    const id = `${t.addr.bus}:${t.addr.slave}:${t.kind}`
    const g = groups.get(id) ?? { id, bus: t.addr.bus, slave: t.addr.slave, kind: t.kind, n: CHANNELS, used: 0, label: '' }
    g.used += 1
    g.n = Math.max(g.n, (t.addr.ch ?? 0) + 1)
    groups.set(id, g)
  }
  const list = [...groups.values()]
    .map((g) => ({ ...g, label: `${busLabel(g.bus)} ${g.slave} · ${g.kind} 0–${g.n - 1}` }))
    .sort((a, b) => a.bus.localeCompare(b.bus) || a.slave - b.slave || IO_KIND_LIST.indexOf(a.kind) - IO_KIND_LIST.indexOf(b.kind))
  axes.sort((a, b) => a.slave - b.slave)
  return { axes, groups: list }
}

export const isInputGroup = (g: IoGroup): boolean => isInputKind(g.kind)

export interface IoChannel {
  ch: number
  label: string // "DI0"
  kind: IoKind
  /** the tag bound to this channel, with its id (index in tags.json); none = spare */
  tag?: Tag
  id?: number
  value?: number | boolean | string
  forced?: ForceEntry
  /** studio time (ms) of the value's last change */
  changed?: number
}

/** the channels of one group, spare ones included */
export function ioChannels(
  g: IoGroup,
  tags: readonly Tag[],
  values: Record<string, unknown>,
  forces: Record<number, ForceEntry>,
  changed: Record<string, number>
): IoChannel[] {
  const byCh = new Map<number, number>()
  tags.forEach((t, i) => {
    if (t.kind === g.kind && t.addr && t.addr.bus === g.bus && t.addr.slave === g.slave) byCh.set(t.addr.ch ?? 0, i)
  })
  return Array.from({ length: g.n }, (_, ch) => {
    const id = byCh.get(ch)
    const row: IoChannel = { ch, label: `${g.kind}${ch}`, kind: g.kind }
    if (id === undefined) return row
    const v = values[String(id)]
    return {
      ...row,
      tag: tags[id],
      id,
      ...(v === undefined ? {} : { value: v as IoChannel['value'] }),
      ...(forces[id] ? { forced: forces[id] } : {}),
      ...(changed[String(id)] !== undefined ? { changed: changed[String(id)] } : {})
    }
  })
}

/** the State cell: ● ON / ○ off for BOOL, the value and unit for analog, – when not known or spare */
export function stateText(c: IoChannel): string {
  if (!c.tag || c.value === undefined) return '–'
  if (isBoolKind(c.kind)) return c.value === true || c.value === 1 ? '● ON' : '○ off'
  const n = typeof c.value === 'number' ? c.value : Number(c.value)
  const shown = Number.isFinite(n) ? (Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(2)) : String(c.value)
  return c.tag.unit ? `${shown} ${c.tag.unit}` : shown
}
export const isOn = (c: IoChannel): boolean => isBoolKind(c.kind) && (c.value === true || c.value === 1)

export interface ActionView {
  enabled: boolean
  why: string
}
export interface IoContext {
  link: LinkState
  role: Role
  mode: string
  hw: HwInfo | null
}

/** Force (and Release): online · role · Maintenance only (the runtime refuses it otherwise, with the same words) */
export function forceView(c: IoChannel, x: IoContext): ActionView {
  if (!c.tag) return { enabled: false, why: 'Spare channel — no tag bound' }
  if (x.link !== 'online') return { enabled: false, why: 'Runtime OFFLINE — nothing can be forced' }
  if (!may(x.role, 'force')) return { enabled: false, why: `Your role (${x.role}) may not force I/O` }
  if (c.forced) return { enabled: true, why: `Forced by ${c.forced.by} at ${c.forced.time} — Release returns it to the ${isInputKind(c.kind) ? 'card' : 'program'}` }
  if (x.mode !== 'Maintenance') return { enabled: false, why: `Forcing only in Maintenance mode (now ${x.mode})` }
  return { enabled: true, why: `Force ${c.tag.name}: ${isInputKind(c.kind) ? 'the program sees this value, not the sensor' : 'the card outputs this value, whatever the program writes'}` }
}

/** Simulate an input: only on a simulated card (a real input comes from its sensor), any mode */
export function simulateView(c: IoChannel, x: IoContext): ActionView {
  if (!c.tag) return { enabled: false, why: 'Spare channel — no tag bound' }
  if (!isInputKind(c.kind)) return { enabled: false, why: 'Only inputs can be simulated' }
  if (x.link !== 'online') return { enabled: false, why: 'Runtime OFFLINE' }
  if (!may(x.role, 'simulate')) return { enabled: false, why: `Your role (${x.role}) may not simulate inputs` }
  if (!x.hw?.sim) return { enabled: false, why: `Only on a simulated card — ${x.hw?.card ?? 'this card'}'s inputs come from their sensors` }
  return { enabled: true, why: `Simulate the sensor of ${c.tag.name} (as if it switched)` }
}

/** the value a BOOL Simulate button sends: the opposite of what the channel shows now */
export const toggled = (c: IoChannel): boolean => !isOn(c)

/** a typed number for an analog force / simulate: the number, or the reason it is not one */
export function parseAnalog(text: string): { ok: true; value: number } | { ok: false; why: string } {
  const t = text.trim().replace(',', '.')
  const v = Number(t)
  return t !== '' && Number.isFinite(v) ? { ok: true, value: v } : { ok: false, why: `'${text}' is not a number` }
}

/** 'Last change' as the design shows it: hh:mm:ss.mmm */
export function changedText(ms: number | undefined): string {
  if (ms === undefined) return '–'
  const d = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/** the value of an audit line / force as text */
export const valueText = (v: unknown): string =>
  v === true
    ? 'TRUE'
    : v === false
      ? 'FALSE'
      : v === undefined || v === null
        ? '–'
        : typeof v === 'object' // step 39: a teach — the point's values by axis
          ? Object.entries(v as Record<string, unknown>)
              .map(([k, x]) => `${k} ${String(x)}`)
              .join(' · ')
          : String(v)
