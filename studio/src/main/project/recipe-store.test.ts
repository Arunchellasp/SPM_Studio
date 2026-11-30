// Step 40 — recipes/<id>.json: read with the project, save with schema + values checked, .bak kept (temp folder, no Electron).
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecipeFile } from '@shared/recipes'
import { BACKUP_SUFFIX, openProject, RECIPES_DIR, saveRecipe, TAGS_FILE } from './store'

const DEMO = resolve(__dirname, '../../../../projects/demo')
let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'spm-recipe-'))
  await copyFile(join(DEMO, TAGS_FILE), join(dir, TAGS_FILE))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('project store · recipes (step 40)', () => {
  it('U-40.14 the demo’s recipes open with the project; a bad file is left out and named; a project without recipes is fine', async () => {
    let r = await openProject(dir)
    expect(r.ok && r.project.recipes).toEqual([])
    await mkdir(join(dir, RECIPES_DIR))
    for (const f of ['A-12.json', 'B-04.json', 'DRY.json']) await copyFile(join(DEMO, RECIPES_DIR, f), join(dir, RECIPES_DIR, f))
    await writeFile(
      join(dir, RECIPES_DIR, 'X.json'),
      '{"schema":"spm.recipe/1","id":"Y","title":"x","versions":[{"version":1,"status":"draft","values":{},"note":"","by":"","at":""}]}'
    )
    await writeFile(join(dir, RECIPES_DIR, 'Z.json'), '{"schema":"spm.recipe/2"}')
    r = await openProject(dir)
    if (!r.ok) throw new Error(r.errors.join())
    expect(r.project.recipes!.map((x) => x.id)).toEqual(['A-12', 'B-04', 'DRY'])
    expect(r.project.recipeErrors).toHaveLength(2)
    expect(r.project.recipeErrors![0]).toBe('recipes/X.json: the id is Y — the file must be Y.json')
    expect(r.project.recipeErrors![1]).toMatch(/^recipes\/Z\.json › /)
  })

  it('U-40.15 save: schema and the values against tags.json first; recipes/ is made; the old file kept as .bak', async () => {
    const a12 = JSON.parse(await readFile(join(DEMO, RECIPES_DIR, 'A-12.json'), 'utf8')) as RecipeFile
    const bad = { ...a12, versions: [{ ...a12.versions[0]!, values: { RP_SealTime: 4000 } }] }
    expect(await saveRecipe(dir, bad)).toEqual({ ok: false, errors: ['v1: RP_SealTime = 4000 is above its max 3000'] })
    const res = await saveRecipe(dir, a12)
    expect(res).toEqual({ ok: true, changed: true, file: join(dir, RECIPES_DIR, 'A-12.json') })
    expect(await readFile(join(dir, RECIPES_DIR, 'A-12.json'), 'utf8')).toBe(await readFile(join(DEMO, RECIPES_DIR, 'A-12.json'), 'utf8')) // same format as the demo
    expect((await saveRecipe(dir, a12)).ok && (await saveRecipe(dir, a12))).toMatchObject({ changed: false })
    const next = { ...a12, versions: a12.versions.map((v) => (v.version === 2 ? { ...v, values: { RP_SealTime: 1600 } } : v)) }
    expect(await saveRecipe(dir, next)).toMatchObject({ ok: true, changed: true })
    expect((await readdir(join(dir, RECIPES_DIR))).sort()).toEqual(['A-12.json', 'A-12.json' + BACKUP_SUFFIX])
    expect(await saveRecipe(dir, { ...a12, schema: 'x' } as unknown as RecipeFile)).toMatchObject({ ok: false })
  })
})
