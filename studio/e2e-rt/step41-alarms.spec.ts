/**
 * Step 41 · N07 Alarms with the real runtime: the built studio against the built spm_rt on the SimCard.
 *   UI-41.5 spm_rt's shelve / unshelve / flood words; a flood of 5 on N07; Ack refused while shelved
 *   UI-41.6 the roadmap's "done when" with spm_rt's own clock: a 1-minute shelf ends by itself, the flood clears after 60 s,
 *           and every step is in the studio's SQLite history (userData/history/alarms.sqlite)
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio } from './support/rt'

const PORT = 17665
type Reply = { ok: boolean; err?: string; msg?: string }
type Cmd = (op: string, args: Record<string, unknown>) => Promise<Reply>
const command = (page: Page, op: string, args: Record<string, unknown>): Promise<Reply> =>
  page.evaluate(
    ([o, a]) =>
      (window as unknown as { spm: { runtime: { command: Cmd } } }).spm.runtime.command(o as string, a as Record<string, unknown>),
    [op, args] as const
  )
const state = (code: string) => page.getByTestId(`state-${code}`)

let dir = ''
let rt: Runtime
let app: ElectronApplication
let page: Page
let t0 = 0

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  expect(RT_BIN, 'spm_rt is not built (cmake -S runtime -B runtime/build && cmake --build runtime/build)').not.toBe('')
  dir = demoProject(PORT)
  rt = new Runtime(dir, PORT)
  await rt.start()
  ;({ app, page } = await launchStudio(PORT))
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await page.locator('.rail-item', { hasText: 'Alarms' }).click()
  t0 = Date.now()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test("UI-41.5 spm_rt's alarm words: shelve, unshelve, flood; a flood of 5 on N07; Ack refused while shelved", async () => {
  expect(await command(page, 'shelve', { code: 'F0001', minutes: 1, user: 'A. Engineer' })).toEqual({
    ok: false,
    err: 'ALARM',
    msg: 'no alarm F0001 in the list'
  })
  expect(await command(page, 'alarm_flood', { count: 61, user: 'A. Engineer' })).toEqual({
    ok: false,
    err: 'VALUE',
    msg: 'a flood of 1 … 60 alarms'
  })
  expect(await command(page, 'alarm_flood', { count: 5, user: 'A. Engineer' })).toEqual({ ok: true })
  await expect(page.getByRole('tab', { name: 'Active (5)' })).toBeVisible()
  await expect(state('F0001')).toHaveText('Active · unacked')
  await expect(page.getByRole('table', { name: 'Active alarms', exact: true }).getByRole('row').filter({ hasText: 'F0001' })).toContainText(
    '✓'
  ) // first out
  expect(await command(page, 'shelve', { code: 'F0002', minutes: 0, user: 'A. Engineer' })).toEqual({
    ok: false,
    err: 'VALUE',
    msg: 'shelve for 1 … 480 whole minutes (8 h at most)'
  })
  // from the screen: F0002 for 15 min, then Unshelve; F0003 for 1 min (by command: the screen offers 15 min at least)
  await page.getByTestId('alarm-F0002').click()
  await page.getByLabel('Shelve for').selectOption('15')
  await page.getByRole('button', { name: /^Shelve 15 min/ }).click()
  await expect(page.getByRole('tab', { name: 'Shelved (1)' })).toBeVisible()
  expect(await command(page, 'ack', { code: 'F0002', user: 'B. Tech' })).toEqual({
    ok: false,
    err: 'ALARM',
    msg: 'F0002 is shelved — unshelve it first'
  })
  expect(await command(page, 'shelve', { code: 'F0002', minutes: 5, user: 'B. Tech' })).toEqual({
    ok: false,
    err: 'ALARM',
    msg: 'F0002 is shelved already (by A. Engineer)'
  })
  await page.getByRole('tab', { name: 'Shelved (1)' }).click()
  await page.getByRole('button', { name: 'Unshelve F0002' }).click()
  await expect(page.getByRole('tab', { name: 'Shelved (0)' })).toBeVisible()
  expect(await command(page, 'unshelve', { code: 'F0002', user: 'A. Engineer' })).toEqual({
    ok: false,
    err: 'ALARM',
    msg: 'F0002 is not shelved'
  })
  expect(await command(page, 'shelve', { code: 'F0003', minutes: 1, user: 'A. Engineer' })).toEqual({ ok: true })
  await expect(page.getByRole('tab', { name: 'Shelved (1)' })).toBeVisible()
  await expect(page.getByTestId('shelf-F0003')).toHaveText(/^by A\. Engineer until \d\d:\d\d \((0|1) min left\)$/)
})

test('UI-41.6 spm_rt ends the 1-minute shelf by itself, clears the flood after 60 s; the SQLite history has it all', async () => {
  test.setTimeout(120_000)
  await page.getByRole('tab', { name: /^Active/ }).click()
  await expect(state('F0001')).toHaveText('Cleared · unacked', { timeout: 75_000 }) // flood cleared
  await expect(page.getByRole('tab', { name: 'Shelved (0)' })).toBeVisible({ timeout: 15_000 }) // shelf time up
  await expect(state('F0003')).toHaveCount(0) // shelved and gone meanwhile: out of the list
  await expect(page.getByRole('tab', { name: 'Active (4)' })).toBeVisible()
  const userData = await app.evaluate(({ app: a }) => a.getPath('userData'))
  const db = new DatabaseSync(join(userData, 'history', 'alarms.sqlite'), { readOnly: true })
  const rows = db.prepare('SELECT act, code, by, info FROM alarm_events WHERE ts >= ? ORDER BY id').all(t0) as {
    act: string
    code: string
    by: string
    info: string
  }[]
  db.close()
  const of = (code: string): string[] => rows.filter((r) => r.code === code).map((r) => [r.act, r.by, r.info].filter(Boolean).join(' '))
  expect(of('F0002')).toEqual(['raise', 'shelve A. Engineer for 15 min', 'unshelve A. Engineer', 'clear'])
  expect(of('F0003')).toEqual(['raise', 'shelve A. Engineer for 1 min', 'clear', 'unshelve time up'])
  expect(rows.filter((r) => r.act === 'raise')).toHaveLength(5)
  // the history tab reads the same file
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByLabel('Code').selectOption('F0003')
  await expect(page.getByRole('table', { name: 'Alarm history' }).getByRole('row').nth(1)).toContainText('Shelving ended (time up)')
  expect(rt.log).toMatch(/alarm flood test: 5 alarms raised by A\. Engineer/)
})
