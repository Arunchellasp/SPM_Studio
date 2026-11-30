/**
 * Step 43 · N09 Data with the real runtime: spm_rt's production logger writes production.db while the demo flow runs;
 * the built studio's data worker (DuckDB) reads it.
 *   UI-43.4 parts in the shift: output, quality with an NG sensor, the recorded values, the operator — the same count as
 *           production.db itself
 *   UI-43.5 the roadmap's "done when": the shift report exported to Excel, read back
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import ExcelJS from 'exceljs'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, openProject } from './support/rt'

const PORT = 17667
type Reply = { ok: boolean; err?: string; msg?: string }
type Cmd = (op: string, args: Record<string, unknown>) => Promise<Reply>
const command = (op: string, args: Record<string, unknown>): Promise<Reply> =>
  page.evaluate(
    ([o, a]) =>
      (window as unknown as { spm: { runtime: { command: Cmd } } }).spm.runtime.command(o as string, a as Record<string, unknown>),
    [op, args] as const
  )
const btn = (name: string): Locator => page.locator('.header-commands button', { hasText: name })
const kpi = (id: string): Locator => page.getByTestId(`kpi-${id}`).locator('.n09-kpi-value')
const output = async (): Promise<number> => Number(((await kpi('output').textContent()) ?? '').replace(/\D/g, '') || '0')
/** N09 reads every 10 s; a change of the filter reads at once */
async function refresh(): Promise<void> {
  await page.getByLabel('Window').selectOption('today')
  await page.getByLabel('Window').selectOption('shift')
}

let dir = ''
let rt: Runtime
let app: ElectronApplication
let page: Page

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  expect(RT_BIN, 'spm_rt is not built (cmake -S runtime -B runtime/build && cmake --build runtime/build)').not.toBe('')
  dir = demoProject(PORT)
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      schema: 'spm.config/1',
      card: 'sim',
      cycle_us: 1000,
      spin_us: 200,
      ws_port: PORT,
      stats_s: 60,
      sim: { cylinder_ms: 200 },
      production: { part_flow: 'S1_Main', ng_tag: 'DI_S2_DoorClosed', record: ['AI_Sealer_Temp', 'RP_SealTime'], ideal_cycle_ms: 1800 }
    })
  )
  rt = new Runtime(dir, PORT)
  await rt.start()
  await expect.poll(() => rt.log).toContain('production log:')
  ;({ app, page } = await launchStudio(PORT))
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await openProject(app, page, dir)
  await page.locator('.rail-item', { hasText: 'Program' }).click()
  await page.locator('.seq-tree').getByRole('button', { name: 'Download' }).click()
  await expect.poll(() => rt.log).toContain('download: program')
  await btn('Reset').click()
  await expect(page.locator('.header .state-pill')).toHaveText('IDLE', { timeout: 5000 })
  await btn('Start').click()
  await expect(page.locator('.header .state-pill')).toHaveText('EXECUTE', { timeout: 5000 })
  await page.locator('.rail-item', { hasText: 'Data' }).click()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('UI-43.4 spm_rt logs every part: output, quality with the NG sensor, the recorded values, the operator — as production.db says', async () => {
  test.setTimeout(90_000)
  await expect(page.getByTestId('data-source')).toHaveText('from data/production.db')
  await expect.poll(async () => (await refresh(), output()), { timeout: 20_000 }).toBeGreaterThanOrEqual(3)
  await expect(kpi('quality')).toHaveText('100.0 %')
  await expect(kpi('availability')).toHaveText(/^\d+\.\d %$/)
  await expect(kpi('performance')).toHaveText(/^\d+\.\d %$/)
  const t = page.getByRole('table', { name: 'Part traceability' })
  await expect(t.getByRole('columnheader')).toHaveText([
    'Part',
    'Time',
    'Result',
    'Cycle',
    'Recipe',
    'AI_Sealer_Temp',
    'RP_SealTime',
    'Operator'
  ])
  await expect(t.getByRole('row').nth(1)).toContainText('A. Engineer') // who pressed Start
  // the NG sensor (here DI_S2_DoorClosed, config production.ng_tag) is on: the parts from now on are NG
  expect((await command('write', { tag: 10, value: true, user: 'A. Engineer' })).ok).toBe(true)
  const before = await output()
  await expect.poll(async () => (await refresh(), output()), { timeout: 20_000 }).toBeGreaterThanOrEqual(before + 2)
  await expect(kpi('quality')).not.toHaveText('100.0 %')
  await expect(t.getByRole('row').nth(1).getByRole('cell').nth(2)).toHaveText('NG')
  expect((await command('write', { tag: 10, value: false, user: 'A. Engineer' })).ok).toBe(true)
  // the screen and the file agree
  await refresh()
  const shown = await output()
  const ng = Number((await page.getByTestId('kpi-quality').locator('.n09-kpi-note').textContent())!.split(' ')[0])
  const db = new DatabaseSync(join(dir, 'data', 'production.db'), { readOnly: true })
  const row = db
    .prepare("SELECT count(*) AS n, count(*) FILTER (WHERE result = 'NG') AS ng, min(cycle_ms) AS lo, max(cycle_ms) AS hi FROM parts")
    .get() as {
    n: number
    ng: number
    lo: number
    hi: number
  }
  const states = (db.prepare('SELECT state FROM states ORDER BY id').all() as { state: string }[]).map((s) => s.state)
  db.close()
  console.log(`production.db: ${row.n} parts, ${row.ng} NG, cycle ${row.lo} … ${row.hi} ms · states ${states.join(' → ')}`)
  expect(Math.abs(row.n - shown)).toBeLessThanOrEqual(1) // a part may land between the read and the query
  expect(ng).toBeGreaterThanOrEqual(2)
  expect(states).toEqual(expect.arrayContaining(['STOPPED', 'IDLE', 'EXECUTE']))
})

test('UI-43.5 the roadmap’s “done when”: the shift report exported to Excel and read back', async () => {
  await btn('Stop').click()
  await expect(page.locator('.header .state-pill')).toHaveText('STOPPED', { timeout: 5000 })
  await page.waitForTimeout(1500) // spm_rt commits once a second: the part that ended with the Stop lands in the next commit
  const db = new DatabaseSync(join(dir, 'data', 'production.db'), { readOnly: true })
  const inDb = (db.prepare('SELECT count(*) AS n FROM parts').get() as { n: number }).n
  db.close()
  await refresh()
  await expect.poll(output, { timeout: 5000 }).toBe(inDb) // the screen reads anew after the filter change
  const shown = await output()
  const file = join(dir, `report-${Date.now()}.xlsx`)
  await app.evaluate(({ dialog }, f) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: f })
  }, file)
  await page.getByRole('button', { name: 'Export report' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Report exported to' }).first()).toBeVisible()
  expect(existsSync(file)).toBe(true)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(file)
  expect(wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'Output per hour', 'Losses', 'Parts', 'Alarms'])
  const sum = Object.fromEntries(
    wb
      .getWorksheet('Summary')!
      .getSheetValues()
      .filter(Boolean)
      .map((r) => [String((r as unknown[])[1]), (r as unknown[])[2]])
  )
  expect(sum['Shift report']).toMatch(/^spm-rt-flow-\w+ · Shift [ABC] · /)
  expect(sum['Output (pcs)']).toBe(shown)
  expect(sum['NG (pcs)']).toBeGreaterThanOrEqual(2)
  expect(String(sum['OEE'])).toMatch(/^\d+\.\d %$/)
  expect(sum['Exported']).toMatch(/ by A\. Engineer$/)
  const parts = wb.getWorksheet('Parts')!
  expect((parts.getRow(1).values as unknown[]).slice(1)).toEqual([
    'Part',
    'Time',
    'Result',
    'Cycle (s)',
    'Recipe',
    'Operator',
    'AI_Sealer_Temp',
    'RP_SealTime'
  ])
  expect(parts.rowCount - 1).toBe(shown)
  const hours = wb.getWorksheet('Output per hour')!
  let total = 0
  hours.eachRow((r, i) => {
    if (i > 1) total += Number(r.getCell(2).value)
  })
  expect(total).toBe(shown)
})
