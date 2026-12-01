/**
 * Step 44 · N10 Admin with the real pair: the built studio (users.json with argon2id hashes, the session in main) and
 * the built spm_rt.
 *   UI-44.4 the roadmap's "done when": an Operator cannot write tags — main refuses before spm_rt sees it (the value in
 *           spm_rt does not change, its audit.log has nothing), the studio's audit.log has the refusal; an Engineer's
 *           write goes through, spm_rt audits it with the session's name (not the one a screen sends); N10 shows both
 *   UI-44.5 the first start: no users → 'Create the first Admin' (no default password); users.json holds an argon2id hash;
 *           after a restart the Admin logs in, a wrong password is refused, five lock the name
 */
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, loginAs, openProject, studioData } from './support/rt'

const PORT = 17668
const PART_PRESENT = 9 // DI_S1_PartPresent's id in the demo's tags.json
const lines = (file: string): Record<string, unknown>[] => {
  try {
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  } catch {
    return []
  }
}
type Spm = { spm: { runtime: { command(op: string, a: object): Promise<Record<string, unknown>> } } }
const write = (page: Page, tag: number, value: boolean): Promise<Record<string, unknown>> =>
  page.evaluate(([t, v]) => (window as unknown as Spm).spm.runtime.command('write', { tag: t, value: v, user: 'Someone Else' }), [
    tag,
    value
  ] as const)

let dir = ''
let rt: Runtime
let app: ElectronApplication | undefined
let page: Page
let data = ''

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  expect(RT_BIN, 'spm_rt is not built').not.toBe('')
  dir = demoProject(PORT)
  rt = new Runtime(dir, PORT)
  await rt.start()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('UI-44.4 an Operator cannot write tags: main refuses, spm_rt never sees it; an Engineer’s write is spm_rt-audited under the session’s name', async () => {
  ;({ app, page, data } = await launchStudio(PORT, { as: 'O. Operator' }))
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await expect(page.getByTestId('header-user')).toHaveAttribute('title', 'O. Operator · Operator — click to log out')
  await openProject(app, page, dir)
  await page.locator('.rail-item', { hasText: 'I/O' }).click()
  await expect(page.getByRole('button', { name: 'Simulate DI_S1_PartPresent' })).toBeDisabled()
  const led = page.getByTestId('led-DI0')
  await expect(led).toHaveText('○ off')
  // around the screen, straight at the API: refused in main
  expect(await write(page, PART_PRESENT, true)).toEqual({ ok: false, err: 'DENIED', msg: 'O. Operator (Operator) may not write tags' })
  await page.waitForTimeout(500)
  await expect(led).toHaveText('○ off') // spm_rt's value did not change
  expect(rt.log).not.toContain('simulate DI_S1_PartPresent')
  expect(lines(join(dir, 'logs/audit.log'))).toEqual([])
  expect(lines(join(data, 'audit.log')).map((l) => [l.user, l.action, l.detail])).toContainEqual([
    'O. Operator',
    'denied',
    'write tag 9 — Operator may not write tags'
  ])
  // the Engineer: the same write goes through; spm_rt audits it with the session's name
  await loginAs(page, 'A. Engineer')
  expect(await write(page, PART_PRESENT, true)).toMatchObject({ ok: true })
  await expect(led).toHaveText('● ON')
  await expect.poll(() => lines(join(dir, 'logs/audit.log')).length).toBe(1)
  expect(lines(join(dir, 'logs/audit.log'))[0]).toMatchObject({
    user: 'A. Engineer',
    action: 'simulate',
    tag: 'DI_S1_PartPresent',
    value: true
  })
  expect(rt.log).toContain('simulate DI_S1_PartPresent = TRUE by A. Engineer')
  // N10: who did what — both logs in one view
  await page.locator('.rail-item', { hasText: 'Admin' }).click()
  const audit = page.getByRole('table', { name: 'Audit trail' })
  await expect(audit.locator('tbody tr').first()).toContainText('DI_S1_PartPresent := TRUE (was FALSE)')
  await expect(audit.locator('tbody tr').first()).toContainText('spm_rt')
  await expect(audit.locator('tbody tr', { hasText: 'write tag 9' })).toContainText('O. Operator')
  await expect(audit.locator('tbody tr', { hasText: 'Logout' }).first()).toContainText('O. Operator')
  const studio = lines(join(data, 'audit.log')).map((l) => [l.user, l.action])
  expect(studio).toEqual([
    ['O. Operator', 'login'],
    ['O. Operator', 'denied'],
    ['O. Operator', 'logout'],
    ['A. Engineer', 'login']
  ])
  await app.close()
  app = undefined
})

test('UI-44.5 the first start: create the first Admin (no default password), argon2id in users.json; a restart, a wrong password, the lock', async () => {
  data = await studioData(false)
  ;({ app, page } = await launchStudio(PORT, { data, as: null }))
  const dlg = page.getByRole('dialog', { name: 'Create the first Admin' })
  await expect(dlg).toBeVisible() // opens by itself: there is nobody to log in as
  await dlg.getByLabel('Name').fill('B. Lead')
  await dlg.getByLabel('Password', { exact: true }).fill('first-admin-test')
  await dlg.getByLabel('Password again').fill('first-admin-tesT')
  await dlg.getByRole('button', { name: 'Create and log in' }).click()
  await expect(dlg).toContainText('The two passwords differ')
  await dlg.getByLabel('Password again').fill('first-admin-test')
  await dlg.getByRole('button', { name: 'Create and log in' }).click()
  await expect(page.getByTestId('header-user')).toHaveAttribute('title', 'B. Lead · Admin — click to log out')
  const text = readFileSync(join(data, 'users.json'), 'utf8')
  expect(text).toMatch(/"hash": "\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
  expect(text).not.toContain('first-admin-test')
  await app.close()
  // a restart: nobody logged in; the Admin logs in
  ;({ app, page } = await launchStudio(PORT, { data, as: null }))
  await expect(page.getByTestId('header-user')).toHaveText('Log in')
  await expect(page.getByRole('dialog')).toHaveCount(0) // users exist: no setup
  await page.getByTestId('header-user').click()
  const login = page.getByRole('dialog', { name: 'Log in' })
  await login.getByLabel('Name').fill('B. Lead')
  for (let i = 1; i <= 5; i++) {
    await login.getByLabel('Password').fill(`wrong-${i}-pass`)
    await login.getByRole('button', { name: 'Log in' }).click()
    await expect(login).toContainText(i < 5 ? 'Wrong name or password' : 'Too many wrong passwords for “B. Lead”: try again in 60 s')
  }
  await login.getByLabel('Password').fill('first-admin-test')
  await login.getByRole('button', { name: 'Log in' }).click()
  await expect(login).toContainText(/Too many wrong passwords for “B. Lead”: try again in \d+ s/) // locked, even with the right one
  expect(lines(join(data, 'audit.log')).map((l) => l.action)).toEqual([
    'user_add',
    'login',
    'login_failed',
    'login_failed',
    'login_failed',
    'login_failed',
    'locked'
  ])
  await expect(page.getByTestId('header-user')).toHaveText('Log in')
})
