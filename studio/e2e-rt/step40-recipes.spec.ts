/**
 * Step 40 · N06 Recipes with the real runtime: the built studio against the built spm_rt on the SimCard.
 *   UI-40.4 spm_rt refuses a recipe with its words (a value above max, not a RECIPE tag); RP_SealTime starts at its default
 *   UI-40.5 the roadmap's "done when": Load a released recipe from the screen — spm_rt's value changes, the audit line and
 *           recipe_active.json are written, and after a restart spm_rt still runs that recipe
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, openProject } from './support/rt'

const PORT = 17664
type Cmd = (op: string, args: Record<string, unknown>) => Promise<{ ok: boolean; err?: string; msg?: string }>
const command = (page: Page, op: string, args: Record<string, unknown>): Promise<{ ok: boolean; err?: string; msg?: string }> =>
  page.evaluate(
    ([o, a]) =>
      (window as unknown as { spm: { runtime: { command: Cmd } } }).spm.runtime.command(o as string, a as Record<string, unknown>),
    [op, args] as const
  )

let dir = ''
let rt: Runtime
let app: ElectronApplication
let page: Page

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  expect(RT_BIN, 'spm_rt is not built (cmake -S runtime -B runtime/build && cmake --build runtime/build)').not.toBe('')
  dir = demoProject(PORT)
  rt = new Runtime(dir, PORT)
  await rt.start()
  ;({ app, page } = await launchStudio(PORT))
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await openProject(app, page, dir)
  await page.locator('.rail-item', { hasText: 'Recipes' }).click()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test("UI-40.4 spm_rt's default and its refusals, in its own words", async () => {
  await expect(page.getByTestId('now-RP_SealTime')).toHaveText('1200')
  await expect(page.getByTestId('active-recipe')).toHaveText('Machine runs the tags.json defaults')
  expect(await command(page, 'recipe_load', { recipe: 'A-12', version: 9, values: { RP_SealTime: 4000 } })).toEqual({
    ok: false,
    err: 'LIMIT',
    msg: 'RP_SealTime = 4000 is above its max 3000'
  })
  expect(await command(page, 'recipe_load', { recipe: 'A-12', version: 9, values: { R_PartCount: 1 } })).toEqual({
    ok: false,
    err: 'NOT_RECIPE',
    msg: 'R_PartCount is a REG — a recipe holds RECIPE tags only'
  })
  expect(rt.log).toContain('recipe A-12 v9 refused: LIMIT')
})

test('UI-40.5 Load B-04 v1: spm_rt runs with 900, audit + recipe_active.json; after a restart still B-04 v1', async () => {
  await page.getByTestId('item-B-04-v1').click()
  await page.getByRole('button', { name: 'Load to machine' }).click()
  await page.getByRole('dialog', { name: 'Load B-04 v1' }).getByRole('button', { name: 'Load' }).click()
  await expect(page.getByTestId('now-RP_SealTime')).toHaveText('900')
  await expect(page.getByTestId('active-recipe')).toContainText('Machine runs B-04 v1 · loaded by A. Engineer')
  await expect.poll(() => existsSync(join(dir, 'recipe_active.json'))).toBe(true)
  expect(JSON.parse(readFileSync(join(dir, 'recipe_active.json'), 'utf8'))).toMatchObject({
    recipe: 'B-04',
    version: 1,
    by: 'A. Engineer',
    values: { RP_SealTime: 900 }
  })
  const audit = readFileSync(join(dir, 'logs/audit.log'), 'utf8').trim().split('\n')
  expect(JSON.parse(audit.at(-1)!)).toMatchObject({
    action: 'recipe_load',
    tag: 'B-04 v1',
    value: { RP_SealTime: 900 },
    was: { RP_SealTime: 1200 }
  })
  await rt.kill()
  await expect(page.getByTestId('runtime-link')).not.toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await rt.start()
  expect(rt.log).toContain('recipe B-04 v1 from')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 15_000 })
  await expect(page.getByTestId('now-RP_SealTime')).toHaveText('900')
  await expect(page.getByTestId('active-recipe')).toContainText('Machine runs B-04 v1')
})
