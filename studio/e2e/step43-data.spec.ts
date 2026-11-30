/**
 * Step 43 · N09 Data against the browser simulator (its machine has a day of history: shared/production.ts
 * simProduction; the same rules as the data worker): the design's screen, the recipe filter, the dashboard builder,
 * Export report.
 */
import { expect, test, type Page } from '@playwright/test'

async function openData(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms')
  await page.locator('.rail-item', { hasText: 'Data' }).click()
  await expect(page.getByTestId('kpi-oee')).toBeVisible()
}
const kpi = (page: Page, id: string) => page.getByTestId(`kpi-${id}`).locator('.n09-kpi-value')

test('UI-43.1 the design’s N09: filter once, the six KPIs, output per hour vs target, losses, part traceability with the recorded values', async ({
  page
}) => {
  await openData(page)
  await expect(page.getByLabel('Window')).toHaveValue('shift')
  await expect(page.getByLabel('Window').locator('option')).toHaveText([
    /^Shift [ABC] · (today|yesterday) \d\d:00 – \d\d:00$/,
    /^Shift [ABC] · /,
    'Today',
    'Yesterday',
    'Last 7 days'
  ])
  for (const id of ['oee', 'availability', 'performance', 'quality']) await expect(kpi(page, id)).toHaveText(/^\d+\.\d %$/)
  await expect(kpi(page, 'output')).toHaveText(/^[\d ]+ pcs$/)
  await expect(kpi(page, 'cycle')).toHaveText(/^1\.9\d s$|^2\.0\d s$/)
  await expect(page.getByRole('img', { name: 'Output per hour vs target' })).toHaveAttribute('data-points', /^[1-9]\d*$/)
  await expect(page.getByRole('img', { name: 'Losses in minutes' })).toHaveAttribute('data-points', /^[1-9]\d*$/)
  const t = page.getByRole('table', { name: 'Part traceability' })
  await expect(t.getByRole('columnheader')).toHaveText([
    'Part',
    'Time',
    'Result',
    'Cycle',
    'Recipe',
    'AI_Sealer_Temp',
    'AO_Dispense_Pressure',
    'RP_SealTime',
    'Operator'
  ])
  await expect(t.getByRole('row').nth(1)).toContainText(/OK|NG/)
  // a day: more parts than a shift; one recipe: fewer than all
  const n = async (): Promise<number> => Number((await kpi(page, 'output').textContent())!.replace(/\D/g, ''))
  const shift = await n()
  await page.getByLabel('Window').selectOption('week')
  await expect.poll(n).toBeGreaterThan(shift)
  const all = await n()
  await page.getByLabel('Recipe').selectOption('A-12 v2')
  await expect.poll(n).toBeLessThan(all)
  await expect(t.getByRole('row').nth(1).getByRole('cell').nth(4)).toHaveText('A-12 v2')
})

test('UI-43.2 the dashboard builder: source · function · column · group · chart, a live preview, saved; removed again', async ({
  page
}) => {
  await openData(page)
  await page.getByLabel('Window').selectOption('week') // the filter is the dashboard's too
  await page.getByRole('tab', { name: 'Dashboard' }).click()
  await expect(page.getByText('No widgets yet.')).toBeVisible()
  await page.getByRole('button', { name: '+ Add widget' }).click()
  const b = page.getByRole('group', { name: 'Widget builder' })
  await b.getByLabel('Title').fill('Time per state')
  await b.getByLabel('Source').selectOption('states')
  await expect(b.getByLabel('Group by')).toHaveValue('state') // a new source: its first group
  await b.getByLabel('Function').selectOption('sum')
  await expect(b.getByLabel('Column')).toHaveValue('minutes')
  await b.getByRole('radio', { name: 'Pie' }).click()
  await expect(page.getByTestId('builder-line')).toHaveText('Sum time (min) by state')
  await expect(page.getByTestId('preview').getByRole('img')).toHaveAttribute('data-points', /^[1-9]\d*$/)
  await b.getByLabel('Title').fill('')
  await expect(page.getByTestId('builder-line')).toHaveText('Give the widget a title')
  await expect(page.getByRole('button', { name: 'Save widget' })).toBeDisabled()
  await b.getByLabel('Title').fill('Time per state')
  await page.getByRole('button', { name: 'Save widget' }).click()
  await expect(page.getByText('1 widget · dashboards.json of the project')).toBeVisible()
  // a second one: alarms by code, as a table
  await page.getByRole('button', { name: '+ Add widget' }).click()
  await b.getByLabel('Title').fill('Alarms by code')
  await b.getByLabel('Source').selectOption('alarms')
  await b.getByRole('radio', { name: 'Table' }).click()
  await page.getByRole('button', { name: 'Save widget' }).click()
  await expect(page.getByTestId('widget-1').getByRole('table')).toContainText('E1202')
  // back on another tab and again: the dashboard is the saved one
  await page.getByRole('tab', { name: 'Shift report' }).click()
  await page.getByRole('tab', { name: 'Dashboard' }).click()
  await expect(page.getByText('2 widgets · dashboards.json of the project')).toBeVisible()
  await expect(page.getByTestId('widget-0').getByRole('img', { name: 'Time per state' })).toBeVisible()
  await page.getByRole('button', { name: 'Remove Time per state' }).click()
  await expect(page.getByText('1 widget · dashboards.json of the project')).toBeVisible()
  await expect(page.getByTestId('widget-0').getByRole('table', { name: 'Alarms by code' })).toBeVisible()
})

test('UI-43.3 Export report: the shift report as an Excel file', async ({ page }) => {
  await openData(page)
  await page.getByRole('button', { name: 'Export report' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Report exported to (browser) projects/demo/report-shift.xlsx' })).toBeVisible()
})
