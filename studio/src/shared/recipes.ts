/**
 * Step 40 · N06 Recipes (Improved design › N06 'Versioned parameter sets with compare and approval').
 *
 *   projects/<p>/recipes/<id>.json   one file per recipe, every version inside (Git-friendly: a change is a diff)
 *     { schema: 'spm.recipe/1', id: 'A-12', title: 'Trim dispensing',
 *       versions: [{ version, status: draft | pending | released, values: { RP_SealTime: 1200 }, note, by, at,
 *                    approved_by?, approved_at?, rejected?: { by, at, why } }] }
 *
 * The life of a version:  draft ──Request approval──► pending ──Approve (another person, Engineer)──► released
 *                                 ◄──────Reject (why)──────┘                        │ Load (machine not running)
 *                                                                                   ▼  the runtime: values → tags
 * A released version never changes; a change is a new draft (version + 1). One draft and one pending at most.
 * Every check here is the same for the screen, main and the stand-in runtimes; the runtime checks the values again
 * (spm_rt comm.c recipe_parse — the words of valueRefusal are its words).
 */
import { diff } from 'jsondiffpatch'
import type { Role } from './roles'
import { may } from './roles'

export type RecipeStatus = 'draft' | 'pending' | 'released'
export type RecipeValue = number | boolean
export interface RecipeVersion {
  version: number
  status: RecipeStatus
  values: Record<string, RecipeValue>
  note: string
  by: string
  at: string
  approved_by?: string
  approved_at?: string
  rejected?: { by: string; at: string; why: string }
}
export interface RecipeFile {
  schema: 'spm.recipe/1'
  id: string
  title: string
  versions: RecipeVersion[]
}
/** what a recipe needs of a tag (tags.json) */
export interface RecipeTag {
  name: string
  kind: string
  dtype?: string
  unit?: string
  min?: number
  max?: number
  default?: unknown
  desc?: string
}
export type Result = { ok: true; recipe: RecipeFile } | { ok: false; why: string }

export const RECIPE_ID = /^[A-Za-z0-9_.-]{1,15}$/
export const RECIPE_MAX_VALUES = 64

/** printf %g (6 significant digits) — the C runtime's numbers in its messages */
function g(v: number): string {
  if (v === 0) return '0'
  const e = Math.floor(Math.log10(Math.abs(v)))
  if (e < -4 || e >= 6) {
    const [m, x] = v.toExponential(5).split('e')
    const mm = m!.includes('.') ? m!.replace(/0+$/, '').replace(/\.$/, '') : m!
    return `${mm}e${Number(x) < 0 ? '-' : '+'}${String(Math.abs(Number(x))).padStart(2, '0')}`
  }
  return String(Number(v.toPrecision(6)))
}

/** the RECIPE tags of the project: the parameters a recipe can hold */
export const recipeTags = <T extends RecipeTag>(tags: readonly T[]): T[] => tags.filter((t) => t.kind === 'RECIPE')

/**
 * The values against tags.json — the checks and words of spm_rt's recipe_parse, in its order:
 * UNKNOWN_TAG · NOT_RECIPE · VALUE (BOOL / number / whole number / STRING) · LIMIT (min / max).
 */
export function valueRefusal(tags: readonly RecipeTag[], values: Record<string, unknown>): { err: string; msg: string } | null {
  const names = Object.keys(values)
  if (names.length > RECIPE_MAX_VALUES) return { err: 'VALUE', msg: `a recipe holds at most ${RECIPE_MAX_VALUES} values` }
  for (const name of names) {
    const t = tags.find((x) => x.name === name)
    if (!t) return { err: 'UNKNOWN_TAG', msg: `no tag ${name} in tags.json` }
    if (t.kind !== 'RECIPE') return { err: 'NOT_RECIPE', msg: `${name} is a ${t.kind} — a recipe holds RECIPE tags only` }
    const v = values[name]
    if (t.dtype === 'BOOL') {
      if (typeof v !== 'boolean') return { err: 'VALUE', msg: `${name} is BOOL: true or false` }
      continue
    }
    if (t.dtype === 'INT' || t.dtype === 'DINT' || t.dtype === 'REAL') {
      if (typeof v !== 'number' || !Number.isFinite(v)) return { err: 'VALUE', msg: `${name} is a number` }
      if (t.dtype !== 'REAL' && !Number.isInteger(v)) return { err: 'VALUE', msg: `${name} is ${t.dtype}: a whole number` }
      if (t.min !== undefined && v < t.min) return { err: 'LIMIT', msg: `${name} = ${g(v)} is below its min ${g(t.min)}` }
      if (t.max !== undefined && v > t.max) return { err: 'LIMIT', msg: `${name} = ${g(v)} is above its max ${g(t.max)}` }
      continue
    }
    return { err: 'VALUE', msg: `${name} is ${t.dtype === 'STRING' ? 'STRING' : 'a structure'} — not supported in a recipe yet` }
  }
  return null
}

/** what the runtime starts with: every RECIPE tag at its tags.json default */
export const defaultsOf = (tags: readonly RecipeTag[]): Record<string, RecipeValue> =>
  Object.fromEntries(
    recipeTags(tags).flatMap((t) => (typeof t.default === 'number' || typeof t.default === 'boolean' ? [[t.name, t.default]] : []))
  )

export const byVersion = (r: RecipeFile, v: number): RecipeVersion | undefined => r.versions.find((x) => x.version === v)
export const latestOf = (r: RecipeFile): RecipeVersion | undefined =>
  r.versions.reduce<RecipeVersion | undefined>((a, x) => (!a || x.version > a.version ? x : a), undefined)
export const draftOf = (r: RecipeFile): RecipeVersion | undefined => r.versions.find((x) => x.status === 'draft')
export const pendingOf = (r: RecipeFile): RecipeVersion | undefined => r.versions.find((x) => x.status === 'pending')
/** the newest released version — what Load offers first */
export const releasedOf = (r: RecipeFile): RecipeVersion | undefined =>
  r.versions
    .filter((x) => x.status === 'released')
    .reduce<RecipeVersion | undefined>((a, x) => (!a || x.version > a.version ? x : a), undefined)
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
const replace = (r: RecipeFile, v: RecipeVersion): RecipeFile => ({
  ...r,
  versions: r.versions.map((x) => (x.version === v.version ? v : x))
})

/** a new recipe: v1 draft with the tags.json defaults */
export function newRecipe(
  id: string,
  title: string,
  tags: readonly RecipeTag[],
  existing: readonly RecipeFile[],
  user: string,
  at: string
): Result {
  if (!RECIPE_ID.test(id)) return { ok: false, why: 'The name is 1 … 15 letters, digits, - _ or .' }
  if (existing.some((r) => same(r.id, id))) return { ok: false, why: `A recipe ${id} exists already` }
  if (!title.trim()) return { ok: false, why: 'A title is required' }
  const values = defaultsOf(tags)
  if (!Object.keys(values).length) return { ok: false, why: 'The project has no RECIPE tags with a default (tags.json)' }
  return {
    ok: true,
    recipe: {
      schema: 'spm.recipe/1',
      id,
      title: title.trim(),
      versions: [{ version: 1, status: 'draft', values, note: 'New recipe', by: user, at }]
    }
  }
}

/**
 * Save draft: the draft takes the values and the note (one draft at a time); with no draft, a new one is made
 * (version = newest + 1). Refused while a version waits for approval, without a note, or with a value tags.json refuses.
 */
export function saveDraft(
  r: RecipeFile,
  tags: readonly RecipeTag[],
  values: Record<string, RecipeValue>,
  note: string,
  user: string,
  at: string
): Result {
  const p = pendingOf(r)
  if (p) return { ok: false, why: `v${p.version} is waiting for approval — approve or reject it first` }
  if (!note.trim()) return { ok: false, why: 'A change note is required' }
  const bad = valueRefusal(tags, values)
  if (bad) return { ok: false, why: bad.msg }
  const d = draftOf(r)
  if (d) return { ok: true, recipe: replace(r, { ...d, values: { ...values }, note: note.trim(), by: user, at }) }
  const v = (latestOf(r)?.version ?? 0) + 1
  return {
    ok: true,
    recipe: { ...r, versions: [...r.versions, { version: v, status: 'draft', values: { ...values }, note: note.trim(), by: user, at }] }
  }
}

/** Request approval: the draft becomes pending — it must differ from the newest released version */
export function requestApproval(r: RecipeFile, tags: readonly RecipeTag[], version: number): Result {
  const v = byVersion(r, version)
  if (!v || v.status !== 'draft') return { ok: false, why: `v${version} is not a draft` }
  if (!v.note.trim()) return { ok: false, why: 'A change note is required' }
  const bad = valueRefusal(tags, v.values)
  if (bad) return { ok: false, why: bad.msg }
  const rel = releasedOf(r)
  if (rel && !changedNames(rel.values, v.values).length) return { ok: false, why: `Nothing changed against v${rel.version}` }
  return { ok: true, recipe: replace(r, { ...v, status: 'pending', rejected: undefined }) }
}

/**
 * Approve: four eyes — the approver is another person than the author, and may approve (role Engineer).
 * The approver's name is typed until phase J brings the login.
 */
export function approve(r: RecipeFile, version: number, approver: string, role: Role, at: string): Result {
  const v = byVersion(r, version)
  if (!v || v.status !== 'pending') return { ok: false, why: `v${version} is not waiting for approval` }
  if (!may(role, 'recipe:approve')) return { ok: false, why: `Your role (${role}) may not approve recipes` }
  if (!approver.trim()) return { ok: false, why: 'Enter the name of the person who approves' }
  if (same(approver, v.by)) return { ok: false, why: `Four eyes: ${v.by} wrote v${version} and may not approve it` }
  return { ok: true, recipe: replace(r, { ...v, status: 'released', approved_by: approver.trim(), approved_at: at }) }
}

/** Reject: back to draft with why (the author changes it and asks again) */
export function reject(r: RecipeFile, version: number, user: string, role: Role, why: string, at: string): Result {
  const v = byVersion(r, version)
  if (!v || v.status !== 'pending') return { ok: false, why: `v${version} is not waiting for approval` }
  if (!may(role, 'recipe:approve')) return { ok: false, why: `Your role (${role}) may not reject recipes` }
  if (!why.trim()) return { ok: false, why: 'Say why it is rejected' }
  return { ok: true, recipe: replace(r, { ...v, status: 'draft', rejected: { by: user, at, why: why.trim() } }) }
}

/** the names whose value differs between two value sets (jsondiffpatch: added, changed and removed keys) */
export function changedNames(a: Record<string, RecipeValue>, b: Record<string, RecipeValue>): string[] {
  const d = diff(a, b) as Record<string, unknown> | undefined
  return d ? Object.keys(d).sort() : []
}

export interface CompareRow {
  name: string
  unit: string
  a: RecipeValue | undefined
  b: RecipeValue | undefined
  min: number | undefined
  max: number | undefined
  changed: boolean
  /** who wrote the newer side, when the value changed */
  by: string
  /** the newer value is outside the limits of tags.json (it cannot be released) */
  bad: boolean
}
/** the compare table of the design: every RECIPE tag, the two versions side by side, changed rows marked */
export function compareRows(tags: readonly RecipeTag[], a: RecipeVersion | undefined, b: RecipeVersion | undefined): CompareRow[] {
  const changed = new Set(changedNames(a?.values ?? {}, b?.values ?? {}))
  const names = [...new Set([...recipeTags(tags).map((t) => t.name), ...Object.keys(a?.values ?? {}), ...Object.keys(b?.values ?? {})])]
  return names.map((name) => {
    const t = tags.find((x) => x.name === name)
    const bv = b?.values[name]
    return {
      name,
      unit: t?.unit ?? '',
      a: a?.values[name],
      b: bv,
      min: t?.min,
      max: t?.max,
      changed: changed.has(name),
      by: changed.has(name) ? (b?.by ?? '') : '',
      bad: bv !== undefined && valueRefusal(tags, { [name]: bv }) !== null
    }
  })
}

/** the two versions the screen compares first: the active (loaded) one or the newest released ↔ the draft / pending / newest */
export function defaultPair(r: RecipeFile, active: { recipe: string; version: number } | null): [number | undefined, number | undefined] {
  const act = active && active.recipe === r.id ? byVersion(r, active.version) : undefined
  const base = act ?? releasedOf(r)
  const work = draftOf(r) ?? pendingOf(r) ?? latestOf(r)
  if (base && work && base.version !== work.version) return [base.version, work.version]
  const older = r.versions.filter((v) => v.version < (work?.version ?? 0)).sort((x, y) => y.version - x.version)[0]
  return [older?.version, work?.version]
}

/** a list entry of the design: 'A-12 Trim dispensing  v7 · active' */
export function statusText(r: RecipeFile, v: RecipeVersion, active: { recipe: string; version: number } | null): string {
  return active && active.recipe === r.id && active.version === v.version
    ? 'active'
    : v.status === 'pending'
      ? 'waiting for approval'
      : v.status
}

/** the file as written: 2-space JSON, versions oldest first, the given line ends */
export function formatRecipeFile(r: RecipeFile, eol: '\n' | '\r\n' = '\n'): string {
  const out: RecipeFile = {
    schema: 'spm.recipe/1',
    id: r.id,
    title: r.title,
    versions: [...r.versions].sort((a, b) => a.version - b.version)
  }
  return JSON.stringify(out, null, 2).replace(/\n/g, eol) + eol
}
