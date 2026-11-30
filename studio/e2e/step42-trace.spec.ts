/**
 * Step 42 · N08 Trace against the browser simulator (the same trace_start words and the same binary frames as spm_rt):
 * the signals of the project, every cycle (1 kHz) without a gap, a trigger on an input with the pre-trigger, Stop and
 * Export CSV, and what is refused.
 */
import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'

type Cmd = (op: string, a: object) => Promise<{ ok: boolean; err?: string; msg?: string; gen?: number }>
const command = (page: Page, op: string, args: object): ReturnType<Cmd> =>
  page.evaluate(([o, a]) => (window as unknown as { spm: { runtime: { command: Cmd } } }).spm.runtime.command(o as string, a as object), [
    op,
    args
  ] as const)
const pick = (page: Page, name: string): ReturnType<Page['getByRole']> =>
  page.getByRole('list', { name: 'Signals to trace' }).getByRole('checkbox', { name: name, exact: true })

async function openTrace(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms')
  await page.locator('.rail-item', { hasText: 'Trace' }).click()
  await page.getByRole('button', { name: 'Open project…' }).click()
  await expect(page.getByRole('list', { name: 'Signals to trace' })).toBeVisible()
}
/** only these signals */
async function only(page: Page, names: string[]): Promise<void> {
  const boxes = page.getByRole('list', { name: 'Signals to trace' }).getByRole('checkbox')
  for (const b of await boxes.all()) if (await b.isChecked()) await b.uncheck()
  for (const n of names) await pick(page, n).check()
}
async function csvOf(page: Page): Promise<string[]> {
  const dl = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  return readFileSync(await (await dl).path(), 'utf8')
    .trim()
    .split('\n')
}

test('UI-42.1 what can be traced: tags with one value, axis positions with their unit, the cycle time; a first pick; at most 8', async ({
  page
}) => {
  await openTrace(page)
  const list = page.getByRole('list', { name: 'Signals to trace' })
  await expect(list).toContainText('AX_S1_X positionmm')
  await expect(list).toContainText('Cycle time (µs)')
  await expect(list).not.toContainText('T_S1_ClampDwell') // a TIMER has no single value
  await expect(list).not.toContainText('P_S1_Pick')
  await expect(list.getByRole('checkbox', { checked: true })).toHaveCount(4) // an output, two inputs, an axis
  await expect(page.getByLabel('Trigger', { exact: true })).toHaveValue(/^t\d+$/) // the first BOOL, rising
  await expect(page.getByRole('radio', { name: '↑ Rising' })).toBeChecked()
  for (const n of ['AI_Sealer_Temp', 'DO_S1_Vacuum', 'R_PartCount', 'Cycle time (µs)']) await pick(page, n).check()
  await expect(list.getByRole('checkbox', { checked: true })).toHaveCount(8)
  await expect(pick(page, 'DI_S2_DoorClosed')).toBeDisabled() // the 9th
})

test('UI-42.2 the roadmap’s “done when”: a 1 kHz signal shown without dropping frames — 3 s = 3,000 samples, every one drawn, CSV row by row', async ({
  page
}) => {
  await openTrace(page)
  await only(page, ['Cycle time (µs)', 'DI_S1_PartPresent'])
  await page.getByLabel('Trigger', { exact: true }).selectOption('')
  await page.getByLabel('Record length').fill('3')
  await page.getByRole('button', { name: '● Record' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText(/Recording/)
  await expect(page.getByTestId('trace-status')).toHaveText('Done', { timeout: 8000 })
  // 3 s by the runtime's clock: with the cycle's jitter the window holds 3,000 cycles, give or take the one at an edge
  const rate = (await page.getByTestId('trace-rate').textContent())!
  expect(rate).toMatch(/^(2,999|3,000|3,001) samples · 1000 \/ s · no gaps$/)
  const n = Number(rate.split(' ')[0]!.replace(',', ''))
  await expect(page.getByTestId('scope')).toHaveAttribute('data-points', String(n)) // every cycle on the screen
  await expect(page.getByTestId('lane-0')).toBeVisible()
  await expect(page.getByTestId('lane-1')).toBeVisible()
  const rows = await csvOf(page)
  expect(rows[0]).toBe('t_s,Cycle time (µs),DI_S1_PartPresent')
  expect(rows).toHaveLength(n + 1)
  const t = rows.slice(1).map((r) => Number(r.split(',')[0]))
  const steps = t.slice(1).map((x, i) => x - t[i]!)
  expect(Math.min(...steps)).toBeGreaterThan(0.00097) // 1 ms apart (± the cycle's jitter), nothing missing
  expect(Math.max(...steps)).toBeLessThan(0.00103)
  const cyc = rows.slice(1).map((r) => Number(r.split(',')[1]))
  expect(Math.min(...cyc)).toBeGreaterThanOrEqual(990)
  expect(Math.max(...cyc)).toBeLessThanOrEqual(1010)
})

test('UI-42.3 trigger on an input: armed, the sensor comes while another screen is open, the pre-trigger is there, the form is kept', async ({
  page
}) => {
  await openTrace(page)
  await only(page, ['DI_S1_PartPresent', 'Cycle time (µs)'])
  await page.getByLabel('Trigger', { exact: true }).selectOption({ label: 'DI_S1_PartPresent' })
  await page.getByLabel('Pre-trigger').fill('0.5')
  await page.getByLabel('Record length').fill('2')
  await page.getByRole('button', { name: '● Record' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText('Armed — waiting for DI_S1_PartPresent ↑ rising')
  await page.waitForTimeout(1200)
  await expect(page.getByTestId('trace-status')).toHaveText(/^Armed/) // nothing happened yet
  // the part arrives while another screen is open (as on the PC: Simulate in N04); the recording and the form wait
  await page.locator('.rail-item', { hasText: 'Operate' }).click()
  const id = 9 // DI_S1_PartPresent is tag 9 of the demo
  expect((await command(page, 'write', { tag: id, value: true, user: 'A. Engineer' })).ok).toBe(true)
  await page.waitForTimeout(2500)
  await page.locator('.rail-item', { hasText: 'Trace' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText('Done', { timeout: 6000 })
  await expect(pick(page, 'DI_S1_PartPresent')).toBeChecked() // the form as it was, not the first pick again
  await expect(pick(page, 'DO_S1_ClampValve')).not.toBeChecked()
  await expect(page.getByLabel('Trigger', { exact: true })).toHaveValue('t9')
  await expect(page.getByLabel('Record length')).toHaveValue('2')
  await expect(page.getByTestId('trigger-at')).toHaveText(/^trigger \d\d:\d\d:\d\d\.\d{3}$/)
  // 2 s by the runtime's clock: the cycles jitter (± 10 µs here), so the edges of the window may hold one cycle more or less
  await expect(page.getByTestId('trace-rate')).toHaveText(/^(1,999|2,000|2,001) samples · \d+ \/ s · no gaps$/)
  const rows = (await csvOf(page)).slice(1).map((r) => r.split(',').map(Number))
  expect(rows[0]![0]).toBeCloseTo(-0.5, 2) // the pre-trigger: 0.5 s before
  expect(rows.filter((r) => r[0]! < 0).every((r) => r[1] === 0)).toBe(true) // FALSE before the trigger
  expect(rows.find((r) => r[0]! >= 0)![1]).toBe(1) // TRUE from the trigger on
})

test('UI-42.4 Stop keeps what was recorded; Record off with the reason; spm_rt’s refusals in its words', async ({ page }) => {
  await openTrace(page)
  await only(page, ['Cycle time (µs)'])
  await page.getByLabel('Trigger', { exact: true }).selectOption('')
  await page.getByLabel('Record length').fill('30')
  await page.getByRole('button', { name: '● Record' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText(/Recording/)
  await page.waitForTimeout(1000)
  await page.getByRole('button', { name: '■ Stop' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText('Done')
  await expect(page.getByRole('button', { name: 'Export CSV' })).toBeEnabled()
  await expect(page.getByTestId('trace-rate')).toHaveText(/^[\d,]+ samples · \d+ \/ s · no gaps$/)
  await page.getByLabel('Record length').fill('0')
  await expect(page.getByRole('button', { name: '● Record' })).toBeDisabled()
  await expect(page.getByTestId('record-why')).toHaveText('Record length 0.1 … 120 s')
  await only(page, [])
  await expect(page.getByTestId('record-why')).toHaveText('Pick at least one signal')
  expect(await command(page, 'trace_start', { tags: [19], user: 'A' })).toEqual({
    ok: false,
    err: 'NOT_SIGNAL',
    msg: 'T_S1_ClampDwell is a TIMER structure — it has no single value to trace'
  })
  expect(await command(page, 'trace_start', { steps: [0], user: 'A' })).toEqual({
    ok: false,
    err: 'VALUE',
    msg: 'no program in the runtime — no steps to trace'
  })
  expect(await command(page, 'trace_start', { tags: [1, 2, 3, 4, 5, 6, 7, 8, 9], user: 'A' })).toEqual({
    ok: false,
    err: 'VALUE',
    msg: 'trace 1 … 8 signals (asked for 9)'
  })
})
