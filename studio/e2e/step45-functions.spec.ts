/** Step 45 · functions from C plugins: SealCycle in the palette, a Call node with its arguments, checked, built and downloaded. */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { stableBox } from './support/stable-box'

const fns = (page: Page): Locator => page.getByRole('list', { name: 'Functions' })
const node = (page: Page, id: string): Locator => page.locator(`.react-flow__node[data-id="${id}"]`)
const panel = (page: Page): Locator => page.locator('.seq-props')
const status = (page: Page): Locator => page.getByTestId('seq-status')
const download = (page: Page): Locator => page.locator('.seq-tree').getByRole('button', { name: 'Download' })
const options = (page: Page, label: string): Promise<string[]> =>
  page.getByTestId(`list-${label}`).evaluate((d) => [...(d as HTMLDataListElement).options].map((o) => o.value))
async function field(page: Page, label: string, value: string): Promise<void> {
  const f = panel(page).getByLabel(label, { exact: true })
  await f.fill(value)
  await f.press('Enter')
}
async function link(page: Page, from: string, to: string): Promise<void> {
  const a = await stableBox(node(page, from).locator('.react-flow__handle.source'))
  const b = await stableBox(node(page, to))
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + 8, { steps: 10 })
  await page.mouse.up()
}
async function program(page: Page, withProject = true): Promise<void> {
  await page.goto('/')
  if (withProject) {
    await page.locator('.rail-item', { hasText: 'Tags' }).click()
    await page.getByRole('button', { name: 'Open project…' }).click()
    await expect(page.getByTestId('project-name')).toHaveText('demo')
  }
  await page.locator('.rail-item', { hasText: 'Program' }).click()
}

test('UI-45.1 the project’s functions are in the palette: SealCycle with its arguments in the tooltip; none without a project', async ({
  page
}) => {
  await program(page, false)
  await expect(page.getByText('Functions', { exact: true })).toHaveCount(0)
  await program(page)
  await expect(fns(page).getByRole('button')).toHaveText(['SealCycle'])
  await expect(fns(page).getByRole('button', { name: 'SealCycle' })).toHaveAttribute(
    'title',
    /^CALL SealCycle\(AI:temp, RECIPE\|REG\|K:seal_ms, DO:heater, K\|REG\|RECIPE:min_temp\) — Heat seal one part/
  )
})

test('UI-45.2 a Call node: open arguments dashed; each argument offers only the tags it takes; SealCycle runs in the sequence', async ({
  page
}) => {
  await program(page)
  await fns(page).getByRole('button', { name: 'SealCycle' }).click() // n1
  await expect(node(page, 'n1')).toContainText('SealCycle')
  await expect(node(page, 'n1').locator('.seq-shape-call')).toHaveClass(/seq-open/)
  await expect(panel(page)).toContainText('Function · CALL · done when the function says done · seal')
  await expect(page.getByTestId('prop-summary')).toHaveText('CALL SealCycle(temp?, seal_ms?, heater?, min_temp?)')
  expect(await options(page, 'temp (AI)')).toEqual(['AI_Sealer_Temp'])
  expect(await options(page, 'heater (DO)')).toEqual(['DO_S1_ClampValve', 'DO_S1_Vacuum', 'DO_S2_HeaterOn'])
  // a wrong one is refused in words, the node keeps its old value
  await field(page, 'heater (DO)', 'DI_S1_PartPresent')
  await expect(panel(page)).toContainText('DI_S1_PartPresent is a DI — heater takes DO')
  await field(page, 'temp (AI)', 'AI_Sealer_Temp')
  await field(page, 'seal_ms (REG, RECIPE or a number)', '1500')
  await field(page, 'heater (DO)', 'DO_S2_HeaterOn')
  await field(page, 'min_temp (REG, RECIPE or a number)', '180')
  await expect(page.getByTestId('prop-summary')).toHaveText('CALL SealCycle(AI_Sealer_Temp, 1500, DO_S2_HeaterOn, 180)')
  await expect(node(page, 'n1').locator('.seq-shape-call')).not.toHaveClass(/seq-open/)

  await page.locator('.react-flow__controls-fitview').click()
  await link(page, 'start', 'n1')
  await link(page, 'n1', 'end')
  await expect(page.getByTestId('seq-problems')).toHaveText('✓ no problems')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await download(page).click()
  await expect(page.getByRole('status').filter({ hasText: /Downloaded to the runtime · 1 flow · CRC [0-9A-F]{8}/ })).toBeVisible()
  await page.locator('.header-commands button', { hasText: 'Reset' }).click()
  await page.locator('.header-commands button', { hasText: 'Start' }).click()
  await expect(node(page, 'n1').getByTestId('live-step')).toBeVisible()
  await expect(status(page)).toHaveText('Online · n1')
})
