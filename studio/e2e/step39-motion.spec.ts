/**
 * Step 39 · N05 Motion against the browser simulator (same rules and words as spm_rt):
 * the axes with their PLCopen state, jog only in Manual, hold-to-run, a step jog, home, teach a point and return to it.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'

const seg = (page: Page, name: string): Locator => page.getByRole('radiogroup', { name: 'Machine mode' }).getByRole('radio', { name, exact: true })
const jogMode = (page: Page, name: string): Locator => page.getByRole('radiogroup', { name: 'Jog mode' }).getByRole('radio', { name, exact: true })
const pos = (page: Page, axis: string): Locator => page.getByTestId(`pos-${axis}`)
const state = (page: Page, axis: string): Locator => page.getByTestId(`state-${axis}`)

async function openMotion(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms')
  await page.locator('.rail-item', { hasText: 'Motion' }).click()
  await page.getByRole('button', { name: 'Open project…' }).click()
  await expect(state(page, 'AX_S1_X')).toHaveText('Standstill')
}
async function manual(page: Page): Promise<void> {
  await seg(page, 'Manual').click()
  await expect(seg(page, 'Manual')).toHaveAttribute('aria-checked', 'true')
}

test('UI-39.1 the axes and points of the demo; jog only in Manual — the reason is on the button', async ({ page }) => {
  await openMotion(page)
  await expect(page.getByRole('table', { name: 'Axes' }).locator('tbody tr')).toHaveCount(2)
  await expect(pos(page, 'AX_S1_X')).toHaveText('0.000')
  await expect(page.getByRole('table', { name: 'Axes' })).toContainText('0 … 600')
  await expect(page.getByRole('table', { name: 'Points' }).locator('tbody tr')).toHaveCount(2)
  await expect(page.getByTestId('pt-P_S1_Pick-AX_S1_X')).toHaveText('120.000')
  await expect(page.getByTestId('delta-P_S1_Pick')).toHaveText('147.344') // √(120² + 85.5²)
  const plus = page.getByTestId('jog-plus')
  await expect(plus).toHaveText('X + ▶')
  await expect(plus).toBeDisabled()
  await expect(plus).toHaveAttribute('title', 'Jog only in Manual mode (now Auto)')
  await expect(page.getByTestId('jog-hint')).toHaveText('Jog only in Manual mode (now Auto)')
  await manual(page)
  await expect(plus).toBeEnabled()
  await expect(page.getByTestId('jog-minus')).toBeDisabled() // at soft_min 0: only the way back
  await expect(page.getByTestId('jog-minus')).toHaveAttribute('title', 'AX_S1_X is at its soft limit 0 — jog the other way')
  // the other axis
  await page.getByTestId('axis-AX_S1_Z').click()
  await expect(page.getByTestId('jog-plus')).toHaveText('Z + ▶')
  await expect(page.locator('.n05-jog')).toContainText('Jog · AX_S1_Z')
})

test('UI-39.2 hold-to-run: Continuous moves while the button is held and stops when it is let go', async ({ page }) => {
  await openMotion(page)
  await manual(page)
  await jogMode(page, 'Continuous').click()
  const plus = page.getByTestId('jog-plus')
  await plus.hover()
  await page.mouse.down()
  await expect(state(page, 'AX_S1_X')).toHaveText('ContinuousMotion')
  await page.waitForTimeout(800) // held for longer than the 300 ms deadman: the repeats keep it going
  await expect(state(page, 'AX_S1_X')).toHaveText('ContinuousMotion')
  await page.mouse.up()
  await expect(state(page, 'AX_S1_X')).toHaveText('Standstill')
  const p = Number(await pos(page, 'AX_S1_X').textContent())
  expect(p).toBeGreaterThan(5) // ≥ 0.8 s at 10 mm/s
  await page.waitForTimeout(500)
  await expect(pos(page, 'AX_S1_X')).toHaveText(p.toFixed(3)) // nothing after the release
})

test('UI-39.3 a step jog moves exactly the step; speed above vmax is refused before sending', async ({ page }) => {
  await openMotion(page)
  await manual(page)
  await jogMode(page, 'Step 1').click()
  await page.getByTestId('jog-plus').click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('1.000')
  await jogMode(page, 'Step 0.1').click()
  await page.getByTestId('jog-plus').click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('1.100')
  await page.getByLabel('Speed').fill('600')
  await expect(page.getByTestId('jog-plus')).toBeDisabled()
  await expect(page.locator('.n05-jog')).toContainText('More than 0 and at most 500 (vmax of AX_S1_X)')
})

test('UI-39.4 home, teach a point (Δ shown before saving, who / when, history) and move back to it', async ({ page }) => {
  await openMotion(page)
  await manual(page)
  const teach = page.getByRole('button', { name: 'Teach P_S1_Pick' })
  await expect(teach).toBeDisabled()
  await expect(teach).toHaveAttribute('title', 'AX_S1_X is not homed — home it first')
  for (const a of ['AX_S1_X', 'AX_S1_Z']) {
    await page.getByTestId(`axis-${a}`).click()
    await page.getByRole('button', { name: 'Home' }).click()
  }
  await expect(page.getByRole('table', { name: 'Axes' }).locator('tbody tr').nth(1)).toContainText('✓', { timeout: 8000 })
  await expect(pos(page, 'AX_S1_Z')).toHaveText('120.000')
  // X to 150.25 by Move to target, then teach
  await page.getByTestId('axis-AX_S1_X').click()
  await page.getByLabel('Speed').fill('200')
  await page.getByLabel('Target').fill('150.25')
  await page.getByRole('button', { name: 'Move to target' }).click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('150.250')
  await expect(teach).toBeEnabled()
  await teach.click()
  const dlg = page.getByRole('dialog', { name: 'Teach P_S1_Pick' })
  await expect(page.getByTestId('teach-delta-AX_S1_X')).toHaveText('+30.250')
  await expect(page.getByTestId('teach-delta-AX_S1_Z')).toHaveText('+34.500')
  await dlg.getByRole('button', { name: 'Teach' }).click()
  await expect(page.getByTestId('pt-P_S1_Pick-AX_S1_X')).toHaveText('150.250')
  await expect(page.getByTestId('pt-P_S1_Pick-AX_S1_Z')).toHaveText('120.000')
  await expect(page.getByRole('table', { name: 'Points' })).toContainText('A. Engineer ·')
  await expect(page.getByTestId('delta-P_S1_Pick')).toHaveText('0.000')
  // to the other point and back
  await page.getByRole('button', { name: 'Move to P_S1_Place' }).click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('480.000', { timeout: 15000 })
  await expect(pos(page, 'AX_S1_Z')).toHaveText('85.500')
  await page.getByRole('button', { name: 'Move to P_S1_Pick' }).click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('150.250', { timeout: 15000 })
  await expect(pos(page, 'AX_S1_Z')).toHaveText('120.000')
  await expect(page.getByTestId('delta-P_S1_Pick')).toHaveText('0.000')
  // the history keeps what was there before
  await page.getByRole('button', { name: 'History of P_S1_Pick' }).click()
  const h = page.getByRole('table', { name: 'History of P_S1_Pick' })
  await expect(h.locator('tbody tr')).toHaveCount(2)
  await expect(h.locator('tbody tr').nth(1)).toContainText('tags.json')
  await expect(h.locator('tbody tr').nth(1)).toContainText('120.000')
})
