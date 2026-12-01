/**
 * N06 Recipes (Improved design › N06 'Versioned parameter sets with compare and approval').
 * Step 40: the logic of the screen without React — the list, which button is on and why, the editor's values.
 * The rules of a version's life are shared/recipes.ts; the runtime checks the values again on load.
 */
import type { LinkState } from '@shared/ipc'
import type { MachineStatus } from '@shared/packml'
import { RECIPE_LOAD_STATES, type ActiveRecipe } from '@shared/recipe-sim'
import { latestOf, statusText, type RecipeFile, type RecipeTag, type RecipeValue, type RecipeVersion } from '@shared/recipes'
import { may, type Role } from '@shared/roles'

export interface RecipeContext {
  link: LinkState
  role: Role
  machine: MachineStatus | null
  active: ActiveRecipe | null
}
export interface View {
  enabled: boolean
  why?: string
}
const on: View = { enabled: true }
const off = (why: string): View => ({ enabled: false, why })

export interface ListRow {
  key: string
  id: string
  title: string
  version: number
  status: string
}
/** the list of the design: one row per version — 'A-12 Trim dispensing · v7 · active' */
export function listRows(recipes: readonly RecipeFile[], active: ActiveRecipe | null): ListRow[] {
  return [...recipes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .flatMap((r) =>
      [...r.versions]
        .sort((a, b) => a.version - b.version)
        .map((v) => ({ key: `${r.id}@${v.version}`, id: r.id, title: r.title, version: v.version, status: statusText(r, v, active) }))
    )
}

/** Save draft / Request approval / New draft: the role may edit; a pending version blocks a new draft */
export function editView(r: RecipeFile, x: RecipeContext): View {
  if (!may(x.role, 'recipe:edit')) return off(`Your role (${x.role}) may not change recipes`)
  const p = r.versions.find((v) => v.status === 'pending')
  if (p) return off(`v${p.version} is waiting for approval — approve or reject it first`)
  return on
}
export function approveView(v: RecipeVersion | undefined, x: RecipeContext): View {
  if (!v || v.status !== 'pending') return off('Only a version waiting for approval')
  // step 44: the approver signs with name + password (an Admin, not the author) — whoever is logged in opens the dialog
  if (!may(x.role, 'recipe:approve') && !may(x.role, 'recipe:edit')) return off(`Your role (${x.role}) may not handle recipe approvals`)
  return on
}
/** Load to machine: a released version, the runtime online, a role that may, the program not running */
export function loadView(r: RecipeFile, v: RecipeVersion | undefined, x: RecipeContext): View {
  if (!v) return off('Choose a version')
  if (v.status !== 'released')
    return off(`Only a released version can be loaded (v${v.version} is ${v.status === 'pending' ? 'waiting for approval' : 'a draft'})`)
  if (x.link !== 'online') return off('Runtime OFFLINE')
  if (!may(x.role, 'recipe:load')) return off(`Your role (${x.role}) may not load recipes`)
  const state = x.machine?.state ?? 'STOPPED'
  if (!(RECIPE_LOAD_STATES as readonly string[]).includes(state))
    return off(`A recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now ${state})`)
  if (x.active && x.active.recipe === r.id && x.active.version === v.version)
    return { enabled: true, why: `${r.id} v${v.version} is loaded already — load it again` }
  return on
}

/** a typed cell → the value for its tag (decimal comma accepted); why when it is not a value of that type */
export function parseValue(text: string, t: RecipeTag | undefined): { ok: true; value: RecipeValue } | { ok: false; why: string } {
  const s = text.trim()
  if (t?.dtype === 'BOOL') {
    if (/^(true|1|on)$/i.test(s)) return { ok: true, value: true }
    if (/^(false|0|off)$/i.test(s)) return { ok: true, value: false }
    return { ok: false, why: 'true or false' }
  }
  const v = Number(s.replace(',', '.'))
  if (!s || !Number.isFinite(v)) return { ok: false, why: 'Enter a number' }
  return { ok: true, value: v }
}
export const valueText = (v: RecipeValue | undefined): string =>
  v === undefined ? '—' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v)

/** the next draft made from a version: its values, version = newest + 1, no note yet (the screen asks for one) */
export function draftFrom(r: RecipeFile, v: RecipeVersion, user: string, at: string): RecipeVersion {
  return { version: (latestOf(r)?.version ?? 0) + 1, status: 'draft', values: { ...v.values }, note: '', by: user, at }
}

/** the heading of the compare card: 'Compare v1 (active) ↔ v2 (draft)' */
export function compareTitle(
  r: RecipeFile,
  a: RecipeVersion | undefined,
  b: RecipeVersion | undefined,
  active: ActiveRecipe | null
): string {
  const one = (v: RecipeVersion | undefined): string => (v ? `v${v.version} (${statusText(r, v, active)})` : '—')
  return `${r.id} · Compare ${one(a)} ↔ ${one(b)}`
}
