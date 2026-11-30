/**
 * Step 42 · N08 Trace with the real runtime: the built studio against the built spm_rt on the SimCard.
 *   UI-42.5 the roadmap's "done when" with spm_rt: a 1 kHz signal (the cycle time itself) shown without dropping a frame;
 *           spm_rt's refusals in its words
 *   UI-42.6 the demo flow running: trigger on the clamp valve, pre-trigger, every step in the scope and the step table
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, openProject } from './support/rt'

const PORT = 17666
type Reply = { ok: boolean; err?: string; msg?: string; gen?: number }
type Cmd = (op: string, args: Record<string, unknown>) => Promise<Reply>
const command = (op: string, args: Record<string, unknown>): Promise<Reply> =>
  page.evaluate(
    ([o, a]) =>
      (window as unknown as { spm: { runtime: { command: Cmd } } }).spm.runtime.command(o as string, a as Record<string, unknown>),
    [op, args] as const
  )
const btn = (name: string): Locator => page.locator('.header-commands button', { hasText: name })
const pick = (name: string): Locator => page.getByRole('list', { name: 'Signals to trace' }).getByRole('checkbox', { name, exact: true })
async function only(names: string[]): Promise<void> {
  for (const b of await page.getByRole('list', { name: 'Signals to trace' }).getByRole('checkbox').all())
    if (await b.isChecked()) await b.uncheck()
  for (const n of names) await pick(n).check()
}
/** Export CSV with the save dialog answered in main (as openProject does for the folder dialog) */
async function csv(): Promise<number[][]> {
  const file = join(dir, `trace-${Date.now()}.csv`)
  await app.evaluate(({ dialog }, f) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: f })
  }, file)
  await page.getByRole('button', { name: 'Export CSV' }).click()
  await expect.poll(() => existsSync(file)).toBe(true)
  await expect(page.getByRole('status').filter({ hasText: 'Exported' }).first()).toBeVisible()
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .slice(1)
    .map((r) => r.split(',').map(Number))
}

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
  await page.locator('.rail-item', { hasText: 'Program' }).click()
  await page.locator('.seq-tree').getByRole('button', { name: 'Download' }).click()
  await expect.poll(() => rt.log).toContain('download: program 20D80EEF, 1 flow, 9 steps')
  await page.locator('.rail-item', { hasText: 'Trace' }).click()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test("UI-42.5 spm_rt's 1 kHz without a gap: 5 s = 5,000 samples, every cycle in the CSV; its refusals in its own words", async () => {
  expect(await command('trace_start', { tags: [19], user: 'A' })).toEqual({
    ok: false,
    err: 'NOT_SIGNAL',
    msg: 'T_S1_ClampDwell is a TIMER structure — it has no single value to trace'
  })
  expect(await command('trace_start', { steps: [1], user: 'A' })).toEqual({
    ok: false,
    err: 'VALUE',
    msg: 'no flow 1 in the program (it has 1: 0 … 0)'
  })
  expect(await command('trace_start', { tags: [1, 2, 3, 4, 5, 6, 7, 8, 9], user: 'A' })).toEqual({
    ok: false,
    err: 'VALUE',
    msg: 'trace 1 … 8 signals (asked for 9)'
  })
  await only(['Cycle time (µs)', 'DI_S1_PartPresent'])
  await page.getByLabel('Trigger', { exact: true }).selectOption('')
  await page.getByLabel('Record length').fill('5')
  await page.getByRole('button', { name: '● Record' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText('Done', { timeout: 15_000 })
  // 5 s of spm_rt's time: one sample per cycle it ran (a PC's 1 ms is not exactly 1 ms) and no seq missing
  const rate = (await page.getByTestId('trace-rate').textContent())!
  expect(rate).toMatch(/^[\d,]+ samples · \d+ \/ s · no gaps$/)
  const n = Number(rate.split(' ')[0]!.replace(',', ''))
  expect(n).toBeGreaterThan(4900)
  expect(n).toBeLessThan(5050)
  await expect(page.getByTestId('scope')).toHaveAttribute('data-points', String(n)) // every one drawn
  await expect.poll(() => rt.log).toMatch(/trace \d+ started: 2 signals by A\. Engineer/)
  await expect.poll(() => rt.log).toMatch(/trace \d+ stopped after/) // done → trace_stop
  const rows = await csv()
  expect(rows).toHaveLength(n)
  const cyc = rows.map((r) => r[1]!)
  const sum = cyc.reduce((a, b) => a + b, 0)
  const span = (rows[n - 1]![0]! - rows[0]![0]!) * 1e6
  expect(Math.abs(sum - cyc[0]! - span)).toBeLessThan(50) // the cycle times add up to the time recorded: no cycle left out
  const sorted = [...cyc].sort((a, b) => a - b)
  console.log(`spm_rt cycle time over 5 s: median ${sorted[n >> 1]} µs, 99 % ${sorted[Math.floor(n * 0.99)]} µs, max ${sorted[n - 1]} µs`)
  expect(sorted[n >> 1]).toBeGreaterThan(900)
  expect(sorted[n >> 1]).toBeLessThan(1100)
})

test('UI-42.6 the demo flow running: trigger on the clamp valve ↑, 0.5 s before; every step in the scope and the step table', async () => {
  await btn('Reset').click()
  await expect(page.locator('.header .state-pill')).toHaveText('IDLE', { timeout: 5000 })
  await only(['S1_Main.Step', 'DO_S1_ClampValve', 'DI_S1_ClampClosed', 'AX_S1_X position'])
  await page.getByLabel('Trigger', { exact: true }).selectOption({ label: 'DO_S1_ClampValve' })
  await page.getByLabel('Pre-trigger').fill('0.5')
  await page.getByLabel('Record length').fill('5')
  await page.getByRole('button', { name: '● Record' }).click()
  await expect(page.getByTestId('trace-status')).toHaveText('Armed — waiting for DO_S1_ClampValve ↑ rising')
  await btn('Start').click()
  await expect(page.getByTestId('trace-status')).toHaveText('Done', { timeout: 15_000 })
  await btn('Stop').click()
  await expect(page.getByTestId('trigger-at')).toHaveText(/^trigger \d\d:\d\d:\d\d\.\d{3}$/)
  await expect(page.getByTestId('trace-rate')).toHaveText(/^[\d,]+ samples · \d+ \/ s · no gaps$/)
  const steps = page.getByRole('table', { name: 'Steps of S1_Main.Step' })
  await expect(steps).toContainText('s3 pick (Move)')
  await expect(steps.getByRole('row').nth(1)).toContainText('(Move)') // the moves take most of the cycle: the bottleneck
  const rows = await csv()
  expect(rows[0]![0]).toBeCloseTo(-0.5, 2)
  expect(rows.filter((r) => r[0]! < 0).every((r) => r[2] === 0)).toBe(true) // valve off before the trigger
  expect(rows.find((r) => r[0]! >= 0)![2]).toBe(1) // on from the trigger
  const closed = rows.find((r) => r[0]! >= 0 && r[3] === 1)!
  console.log(`clamp closed ${Math.round(closed[0]! * 1000)} ms after the valve (SimCard: 200 ms)`)
  expect(closed[0]!).toBeGreaterThan(0.19)
  expect(closed[0]!).toBeLessThan(0.22)
})
