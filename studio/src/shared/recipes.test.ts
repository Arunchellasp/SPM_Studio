import { describe, expect, it } from 'vitest'
import demo from '../../../projects/demo/tags.json'
import a12 from '../../../projects/demo/recipes/A-12.json'
import { RecipeRuntime, type RecipeEvent } from './recipe-sim'
import {
  approve,
  changedNames,
  compareRows,
  defaultPair,
  defaultsOf,
  formatRecipeFile,
  newRecipe,
  reject,
  releasedOf,
  requestApproval,
  saveDraft,
  valueRefusal,
  type RecipeFile,
  type RecipeTag
} from './recipes'

const tags = (demo as { tags: RecipeTag[] }).tags
const A12 = a12 as RecipeFile
const at = '2026-11-30 12:30:00.000'
const ok = (r: ReturnType<typeof saveDraft>): RecipeFile => {
  if (!r.ok) throw new Error(r.why)
  return r.recipe
}

describe('recipes (step 40): the life of a version — draft, approval with four eyes, released', () => {
  it('U-40.6 the values against tags.json, in spm_rt’s words and order', () => {
    expect(valueRefusal(tags, { RP_Nope: 1 })).toEqual({ err: 'UNKNOWN_TAG', msg: 'no tag RP_Nope in tags.json' })
    expect(valueRefusal(tags, { R_PartCount: 1 })).toEqual({
      err: 'NOT_RECIPE',
      msg: 'R_PartCount is a REG — a recipe holds RECIPE tags only'
    })
    expect(valueRefusal(tags, { RP_SealTime: true })).toEqual({ err: 'VALUE', msg: 'RP_SealTime is a number' })
    expect(valueRefusal(tags, { RP_SealTime: 1200.5 })).toEqual({ err: 'VALUE', msg: 'RP_SealTime is INT: a whole number' })
    expect(valueRefusal(tags, { RP_SealTime: 499 })).toEqual({ err: 'LIMIT', msg: 'RP_SealTime = 499 is below its min 500' })
    expect(valueRefusal(tags, { RP_SealTime: 3001 })).toEqual({ err: 'LIMIT', msg: 'RP_SealTime = 3001 is above its max 3000' })
    expect(valueRefusal(tags, { RP_SealTime: 3000 })).toBeNull()
    expect(defaultsOf(tags)).toEqual({ RP_SealTime: 1200 })
  })

  it('U-40.7 Save draft: a note is required; the one draft takes the change; with no draft a new version is made', () => {
    expect(saveDraft(A12, tags, { RP_SealTime: 1600 }, '  ', 'A. Engineer', at)).toEqual({ ok: false, why: 'A change note is required' })
    expect(saveDraft(A12, tags, { RP_SealTime: 4000 }, 'x', 'A. Engineer', at)).toEqual({
      ok: false,
      why: 'RP_SealTime = 4000 is above its max 3000'
    })
    const r = ok(saveDraft(A12, tags, { RP_SealTime: 1600 }, 'Longer seal', 'C. Tech', at))
    expect(r.versions).toHaveLength(2) // the existing draft v2 changed, no v3
    expect(r.versions[1]).toEqual({ version: 2, status: 'draft', values: { RP_SealTime: 1600 }, note: 'Longer seal', by: 'C. Tech', at })
    expect(r.versions[0]).toBe(A12.versions[0]) // v1 untouched
    // pending: no new draft until it is decided
    const p = ok(requestApproval(r, tags, 2))
    expect(p.versions[1]!.status).toBe('pending')
    expect(saveDraft(p, tags, { RP_SealTime: 1700 }, 'again', 'C. Tech', at)).toEqual({
      ok: false,
      why: 'v2 is waiting for approval — approve or reject it first'
    })
    // released and no draft: a change is v3
    const rel = ok(approve(p, 2, 'B. Lead', 'Admin', at))
    const v3 = ok(saveDraft(rel, tags, { RP_SealTime: 1800 }, 'Next', 'A. Engineer', at))
    expect(v3.versions.map((v) => [v.version, v.status])).toEqual([
      [1, 'released'],
      [2, 'released'],
      [3, 'draft']
    ])
  })

  it('U-40.8 approval rules: something changed, four eyes, role Admin (step 44, design N10), reject with why; released versions are final', () => {
    const same = ok(saveDraft(A12, tags, { RP_SealTime: 1200 }, 'No change', 'A. Engineer', at))
    expect(requestApproval(same, tags, 2)).toEqual({ ok: false, why: 'Nothing changed against v1' })
    expect(requestApproval(A12, tags, 1)).toEqual({ ok: false, why: 'v1 is not a draft' })
    const p = ok(requestApproval(A12, tags, 2))
    expect(approve(p, 2, 'a. engineer ', 'Admin', at)).toEqual({
      ok: false,
      why: 'Four eyes: A. Engineer wrote v2 and may not approve it'
    })
    expect(approve(p, 2, 'B. Lead', 'Technician', at)).toEqual({ ok: false, why: 'Your role (Technician) may not approve recipes' })
    expect(approve(p, 2, 'B. Lead', 'Engineer', at)).toEqual({ ok: false, why: 'Your role (Engineer) may not approve recipes' })
    expect(approve(p, 2, '', 'Admin', at)).toEqual({ ok: false, why: 'Enter the name of the person who approves' })
    expect(approve(A12, 2, 'B. Lead', 'Admin', at)).toEqual({ ok: false, why: 'v2 is not waiting for approval' })
    const back = ok(reject(p, 2, 'B. Lead', 'Admin', 'Test on 10 parts first', at))
    expect(back.versions[1]!.status).toBe('draft')
    expect(back.versions[1]!.rejected).toEqual({ by: 'B. Lead', at, why: 'Test on 10 parts first' })
    expect(reject(p, 2, 'B. Lead', 'Admin', ' ', at)).toEqual({ ok: false, why: 'Say why it is rejected' })
    const rel = ok(approve(p, 2, 'B. Lead', 'Admin', at))
    expect(rel.versions[1]).toMatchObject({ status: 'released', approved_by: 'B. Lead', approved_at: at })
    expect(releasedOf(rel)!.version).toBe(2)
    expect(
      requestApproval(ok(requestApproval(ok(saveDraft(back, tags, { RP_SealTime: 1500 }, 'ok', 'A. Engineer', at)), tags, 2)), tags, 2).ok
    ).toBe(false)
  })

  it('U-40.9 compare (jsondiffpatch): changed rows, limits, who; the default pair; new recipe; the file format', () => {
    expect(changedNames({ RP_A: 1, RP_B: 2 }, { RP_A: 1, RP_B: 3, RP_C: 4 })).toEqual(['RP_B', 'RP_C'])
    expect(changedNames({ RP_A: 1 }, { RP_A: 1 })).toEqual([])
    const rows = compareRows(tags, A12.versions[0], { ...A12.versions[1]!, values: { RP_SealTime: 3500 } })
    expect(rows).toEqual([
      { name: 'RP_SealTime', unit: 'ms', a: 1200, b: 3500, min: 500, max: 3000, changed: true, by: 'A. Engineer', bad: true }
    ])
    expect(compareRows(tags, A12.versions[0], A12.versions[0])[0]).toMatchObject({ changed: false, by: '', bad: false })
    expect(defaultPair(A12, null)).toEqual([1, 2])
    expect(defaultPair(A12, { recipe: 'A-12', version: 1 })).toEqual([1, 2])
    expect(newRecipe('C-1', 'Clip', tags, [A12], 'A. Engineer', at)).toEqual({
      ok: true,
      recipe: {
        schema: 'spm.recipe/1',
        id: 'C-1',
        title: 'Clip',
        versions: [{ version: 1, status: 'draft', values: { RP_SealTime: 1200 }, note: 'New recipe', by: 'A. Engineer', at }]
      }
    })
    expect(newRecipe('a-12', 'x', tags, [A12], 'A', at)).toEqual({ ok: false, why: 'A recipe a-12 exists already' })
    expect(newRecipe('bad name', 'x', tags, [], 'A', at)).toEqual({ ok: false, why: 'The name is 1 … 15 letters, digits, - _ or .' })
    const text = formatRecipeFile({ ...A12, versions: [...A12.versions].reverse() }, '\r\n')
    expect(text.startsWith('{\r\n  "schema": "spm.recipe/1",\r\n  "id": "A-12",')).toBe(true)
    expect(JSON.parse(text).versions.map((v: { version: number }) => v.version)).toEqual([1, 2]) // oldest first
  })
})

describe('stand-in runtime: recipe_load (step 40) — the rules and words of spm_rt', () => {
  it('U-40.10 refusals in spm_rt’s order; a load writes the values, evt recipe + audit (value, was); only when not running', () => {
    const sent: RecipeEvent[] = []
    const rt = new RecipeRuntime(
      () => tags,
      (e) => sent.push(e),
      () => new Date(2026, 10, 30, 12, 30, 0, 0)
    )
    const sp = tags.findIndex((t) => t.name === 'RP_SealTime')
    expect(rt.values.get(sp)).toBe(1200) // the default
    expect(rt.command('start', {}, 'STOPPED')).toBeNull()
    expect(rt.command('recipe_load', { recipe: 'A 12/x', version: 1, values: { RP_SealTime: 1 } }, 'STOPPED')).toEqual({
      ok: false,
      err: 'VALUE',
      msg: 'recipe must be a name of 1 … 15 letters, digits, - _ or .'
    })
    expect(rt.command('recipe_load', { recipe: 'A-12', version: 0, values: { RP_SealTime: 1 } }, 'STOPPED')?.msg).toBe(
      'version must be a whole number from 1'
    )
    expect(rt.command('recipe_load', { recipe: 'A-12', version: 1, values: {} }, 'STOPPED')?.msg).toBe(
      'values must be an object {tag: value} with at least one value'
    )
    expect(rt.command('recipe_load', { recipe: 'A-12', version: 1, values: { RP_SealTime: 4000 } }, 'STOPPED')).toEqual({
      ok: false,
      err: 'LIMIT',
      msg: 'RP_SealTime = 4000 is above its max 3000'
    })
    expect(rt.command('recipe_load', { recipe: 'A-12', version: 1, values: { RP_SealTime: 1500 } }, 'EXECUTE')).toEqual({
      ok: false,
      err: 'STATE',
      msg: 'a recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now EXECUTE)'
    })
    expect(rt.command('recipe_load', { recipe: 'A-12', version: 2, values: { RP_SealTime: 1500 }, user: 'A. Engineer' }, 'IDLE')).toEqual({
      ok: true
    })
    expect(rt.values.get(sp)).toBe(1500)
    expect(sent).toEqual([
      {
        ev: 'recipe',
        ts: new Date(2026, 10, 30, 12, 30).getTime(),
        active: { recipe: 'A-12', version: 2, by: 'A. Engineer', at: '2026-11-30 12:30:00.000' }
      },
      {
        ev: 'audit',
        ts: new Date(2026, 10, 30, 12, 30).getTime(),
        time: '2026-11-30 12:30:00.000',
        user: 'A. Engineer',
        action: 'recipe_load',
        tag: 'A-12 v2',
        kind: 'RECIPE',
        value: { RP_SealTime: 1500 },
        was: { RP_SealTime: 1200 }
      }
    ])
  })
})
