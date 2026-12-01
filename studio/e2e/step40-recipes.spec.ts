/**
 * Step 40 · N06 Recipes against the browser simulator (same rules and words as spm_rt):
 * the list of the demo's recipes, compare with changed rows, a draft → approval (four eyes) → released → load,
 * and load refused while the program runs.
 */
import { SIM_PASSWORDS } from '../src/renderer/src/dev/sim-passwords'
import { expect, test, type Locator, type Page } from '@playwright/test'

const item = (page: Page, id: string, v: number): Locator => page.getByTestId(`item-${id}-v${v}`)
const compare = (page: Page): Locator => page.getByRole('table', { name: 'Compare' })
const now = (page: Page, tag: string): Locator => page.getByTestId(`now-${tag}`)

async function openRecipes(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms')
  await page.locator('.rail-item', { hasText: 'Recipes' }).click()
  await page.getByRole('button', { name: 'Open project…' }).click()
  await expect(item(page, 'A-12', 1)).toBeVisible()
}

test('UI-40.1 the demo recipes, one row per version; compare v1 ↔ v2 marks the changed row; what the machine runs now', async ({
  page
}) => {
  await openRecipes(page)
  await expect(page.getByRole('list', { name: 'Recipe versions' }).locator('li')).toHaveText([
    'A-12 Trim dispensingv1 · released',
    'A-12 Trim dispensingv2 · draft',
    'B-04 Bracketv1 · released',
    'DRY Dry runv1 · released'
  ])
  await expect(item(page, 'A-12', 2)).toHaveAttribute('aria-pressed', 'true') // the work version first
  await expect(page.locator('.n06-compare .card-title')).toHaveText('A-12 · Compare v1 (released) ↔ v2 (draft)')
  const row = compare(page).locator('tbody tr').first()
  await expect(row).toContainText('RP_SealTime')
  await expect(row).toContainText('1200')
  await expect(row).toContainText('A. Engineer') // changed by
  await expect(row).toHaveClass(/warn/)
  await expect(now(page, 'RP_SealTime')).toHaveText('1200') // the tags.json default
  await expect(page.getByTestId('active-recipe')).toHaveText('Machine runs the tags.json defaults')
  await item(page, 'B-04', 1).click()
  await expect(page.locator('.n06-compare .card-title')).toHaveText('B-04 · Compare — ↔ v1 (released)')
  await expect(page.getByRole('button', { name: 'Load to machine' })).toBeEnabled()
})

test('UI-40.2 a change: draft value + note, Request approval, four eyes refuses the author, another person approves', async ({ page }) => {
  await openRecipes(page)
  const cell = page.getByLabel('RP_SealTime in v2')
  await cell.fill('4000')
  await expect(compare(page).locator('tbody tr').first()).toHaveClass(/fault/) // above max 3000
  await page.getByLabel('Change note (required)').fill('')
  await expect(page.getByRole('button', { name: 'Save draft' })).toBeDisabled()
  await page.getByLabel('Change note (required)').fill('Longer seal for the new nozzle, checked on 3 parts')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page.locator('.toast').filter({ hasText: 'RP_SealTime = 4000 is above its max 3000' })).toBeVisible()
  await cell.fill('1600')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page.locator('.toast').filter({ hasText: 'A-12 draft saved' })).toBeVisible()
  await page.getByRole('button', { name: 'Request approval' }).click()
  await expect(item(page, 'A-12', 2)).toContainText('v2 · waiting for approval')
  await expect(page.getByLabel('RP_SealTime in v2')).toHaveCount(0) // waiting: not editable
  await page.getByRole('button', { name: 'Approve…' }).click()
  const dlg = page.getByRole('dialog', { name: 'Approve A-12 v2' })
  // step 44: the approver signs with name + password; the author may not, an Engineer may not (Admin only)
  await dlg.getByLabel('Approved by').fill('A. Engineer')
  await dlg.getByLabel('Approver’s password').fill(SIM_PASSWORDS['A. Engineer']!)
  await dlg.getByRole('button', { name: 'Approve' }).click()
  await expect(dlg).toContainText('Four eyes: A. Engineer wrote v2 and may not approve it')
  await dlg.getByLabel('Approved by').fill('B. Lead')
  await dlg.getByLabel('Approver’s password').fill('not-the-password')
  await dlg.getByRole('button', { name: 'Approve' }).click()
  await expect(dlg).toContainText('Wrong name or password')
  await dlg.getByLabel('Approver’s password').fill(SIM_PASSWORDS['B. Lead']!)
  await dlg.getByRole('button', { name: 'Approve' }).click()
  await expect(item(page, 'A-12', 2)).toContainText('v2 · released')
  await expect(page.getByTestId('version-meta')).toContainText('approved by B. Lead')
})

test('UI-40.3 load a released recipe: the values change in the runtime, audited; refused while the program runs', async ({ page }) => {
  await openRecipes(page)
  await item(page, 'B-04', 1).click()
  await page.getByRole('button', { name: 'Load to machine' }).click()
  const dlg = page.getByRole('dialog', { name: 'Load B-04 v1' })
  await expect(dlg.locator('tbody tr')).toHaveText(['RP_SealTime1200900'])
  await dlg.getByRole('button', { name: 'Load' }).click()
  await expect(now(page, 'RP_SealTime')).toHaveText('900')
  await expect(page.getByTestId('active-recipe')).toContainText('Machine runs B-04 v1 · loaded by A. Engineer')
  await expect(item(page, 'B-04', 1)).toContainText('v1 · active')
  // the audit (N04 Diagnostics) has it
  await page.locator('.rail-item', { hasText: 'I/O' }).click()
  await page
    .getByRole('tablist', { name: 'I/O views' })
    .getByRole('tab', { name: /Diagnostics/ })
    .click()
  await expect(page.getByRole('table', { name: 'Audit' }).locator('tbody tr').first()).toContainText('recipe_load')
  await expect(page.getByRole('table', { name: 'Audit' }).locator('tbody tr').first()).toContainText('B-04 v1')
  // Start: the program runs — Load is off, with the runtime's reason
  await page.locator('.rail-item', { hasText: 'Recipes' }).click()
  const pill = page.locator('.header .state-pill')
  await page.getByRole('button', { name: 'Reset' }).click()
  await expect(pill).toHaveText('IDLE')
  await page.getByRole('button', { name: 'Start' }).click()
  await expect(pill).toHaveText('EXECUTE')
  await item(page, 'DRY', 1).click()
  await expect(page.getByRole('button', { name: 'Load to machine' })).toBeDisabled()
  await expect(page.getByTestId('recipe-hint')).toHaveText(
    'A recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now EXECUTE)'
  )
})
