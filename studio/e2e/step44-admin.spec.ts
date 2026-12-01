/**
 * Step 44 · N10 Admin against the browser simulator (the same rules as main: shared/auth.ts):
 * log out / log in from the header, an Operator cannot write tags (the buttons say why, and a forged command is refused
 * and audited), the Admin manages users, the audit trail shows who did what.
 */
import { expect, test, type Page } from '@playwright/test'
type Spm = {
  spm: {
    runtime: { command(op: string, a: object): Promise<unknown> }
    project: { open(): Promise<{ ok: boolean; project: { tags: unknown } }>; save(t: unknown): Promise<unknown> }
  }
}
import { SIM_PASSWORDS } from '../src/renderer/src/dev/sim-passwords'

const user = (page: Page) => page.getByTestId('header-user')
const rail = (page: Page, name: string) => page.locator('.rail-item', { hasText: name })

async function login(page: Page, name: string, password = SIM_PASSWORDS[name]!): Promise<void> {
  await expect(user(page)).not.toHaveText('') // the session is known
  if ((await user(page).textContent()) !== 'Log in') await user(page).click() // logged in: this logs out first
  await expect(user(page)).toHaveText('Log in')
  await user(page).click()
  const dlg = page.getByRole('dialog', { name: 'Log in' })
  await dlg.getByLabel('Name').fill(name)
  await dlg.getByLabel('Password').fill(password)
  await dlg.getByRole('button', { name: 'Log in' }).click()
  await expect(dlg).toHaveCount(0)
}

test('UI-44.1 log out and in from the header: nobody = Viewer (Stop only); a wrong password is refused; the role follows', async ({
  page
}) => {
  await page.goto('/')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms')
  await expect(user(page)).toHaveAttribute('title', 'A. Engineer · Engineer — click to log out') // the simulator starts logged in
  await user(page).click()
  await expect(user(page)).toHaveText('Log in')
  const cmd = (n: string) => page.locator('.header-commands button', { hasText: n })
  await expect(cmd('Reset')).toBeDisabled()
  await expect(cmd('Reset')).toHaveAttribute('title', 'Your role (Viewer) may not reset the machine')
  await expect(cmd('Stop')).not.toHaveAttribute('title', /role/) // a Stop is never locked (off now only because the machine is STOPPED)
  await user(page).click()
  const dlg = page.getByRole('dialog', { name: 'Log in' })
  await dlg.getByLabel('Name').fill('O. Operator')
  await dlg.getByLabel('Password').fill('not-it-at-all')
  await dlg.getByRole('button', { name: 'Log in' }).click()
  await expect(dlg).toContainText('Wrong name or password')
  await dlg.getByLabel('Password').fill(SIM_PASSWORDS['O. Operator']!)
  await dlg.getByLabel('Password').press('Enter')
  await expect(user(page)).toHaveAttribute('title', 'O. Operator · Operator — click to log out')
  await expect(cmd('Reset')).toBeEnabled() // STOPPED: Reset is next, and an Operator may
  await expect(page.getByRole('radiogroup', { name: 'Machine mode' }).getByRole('radio', { name: 'Manual' })).toBeDisabled()
})

test('UI-44.2 the roadmap’s “done when”: an Operator cannot write tags — every way in is refused, and the audit shows who tried', async ({
  page
}) => {
  await page.goto('/')
  await login(page, 'O. Operator')
  // N04: no Simulate (a tag write) and no Force for an Operator, with the reason
  await rail(page, 'I/O').click()
  await page.getByRole('button', { name: 'Open project…' }).click()
  const sim = page.getByRole('button', { name: 'Simulate DI_S2_DoorClosed' })
  await expect(sim).toBeDisabled()
  await expect(sim).toHaveAttribute('title', 'Your role (Operator) may not simulate inputs')
  // N03: Save and Import are off
  await rail(page, 'Tags').click()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeDisabled()
  await expect(save).toHaveAttribute('title', 'Your role (Operator) may not change tags')
  await expect(page.getByRole('button', { name: 'New tag' })).toBeDisabled() // found on the PC: editing in memory, then refused at Save
  // and around the screens: the API itself (main's gate) refuses, in words
  const r = await page.evaluate(() => (window as unknown as Spm).spm.runtime.command('write', { tag: 8, value: true, user: 'A. Engineer' }))
  expect(r).toEqual({ ok: false, err: 'DENIED', msg: 'O. Operator (Operator) may not write tags' })
  const t = await page.evaluate(async () => {
    const api = (window as unknown as Spm).spm
    const o = await api.project.open()
    return o.ok ? api.project.save(o.project.tags) : o
  })
  expect(t).toEqual({ ok: false, errors: ['O. Operator (Operator) may not change tags'] })
  // N10: the audit trail has both refusals, by O. Operator
  await rail(page, 'Admin').click()
  const audit = page.getByRole('table', { name: 'Audit trail' })
  await expect(audit.locator('tbody tr', { hasText: 'write tag 8' })).toContainText('O. Operator')
  await expect(audit.locator('tbody tr', { hasText: 'save tags.json' })).toContainText('Denied')
  await expect(audit.locator('tbody tr', { hasText: 'Login' }).first()).toContainText('O. Operator')
  await expect(page.getByTestId('account')).toHaveText('Logged in as O. Operator · Operator')
  await expect(page.locator('.adm-col').first()).toContainText('Only an Admin manages users')
})

test('UI-44.3 the Admin manages users; a new user logs in with their role; the audit says who did what', async ({ page }) => {
  await page.goto('/')
  await login(page, 'B. Lead')
  await rail(page, 'Admin').click()
  await expect(page.getByRole('table', { name: 'Users' }).locator('tbody tr')).toHaveCount(4)
  await expect(page.getByLabel('Role of B. Lead')).toBeDisabled() // not one's own role
  await page.getByRole('button', { name: '+ Add user' }).click()
  const form = page.getByRole('form', { name: 'Add user' })
  await form.getByLabel('Name').fill('C. Night')
  await form.getByLabel('Role').selectOption('Operator')
  await form.getByLabel('Password').fill('short')
  await form.getByRole('button', { name: 'Add' }).click()
  await expect(form).toContainText('A password has at least 8 characters')
  await form.getByLabel('Password').fill('night-shift-1')
  await form.getByRole('button', { name: 'Add' }).click()
  await expect(page.getByRole('table', { name: 'Users' }).locator('tbody tr')).toHaveCount(5)
  await page.getByLabel('Role of C. Night').selectOption('Technician')
  await expect(page.locator('.toast').filter({ hasText: 'C. Night is Technician now' })).toBeVisible()
  // the roles table is the design's, the logged-in role marked
  const m = page.getByRole('table', { name: 'Roles' })
  await expect(m.locator('thead')).toContainText('Admin (you)')
  await expect(m.locator('tbody tr', { hasText: 'Force I/O' }).locator('td')).toHaveText(['Force I/O', '', '', '', '✓', '✓'])
  await expect(m.locator('tbody tr', { hasText: 'Approve recipes' }).locator('td')).toHaveText(['Approve recipes', '', '', '', '', '✓'])
  // the new user logs in with the new role
  await login(page, 'C. Night', 'night-shift-1')
  await expect(user(page)).toHaveAttribute('title', 'C. Night · Technician — click to log out')
  await rail(page, 'Admin').click()
  const audit = page.getByRole('table', { name: 'Audit trail' })
  await expect(audit.locator('tbody tr').first()).toContainText('C. Night')
  await expect(audit.locator('tbody tr', { hasText: 'C. Night as Operator' })).toContainText('B. Lead')
  await expect(audit.locator('tbody tr', { hasText: 'C. Night: Operator → Technician' })).toContainText('User role')
  await page.getByRole('group', { name: 'Audit filter' }).getByLabel('User').selectOption('B. Lead')
  await expect(audit.locator('tbody tr').filter({ hasNotText: 'B. Lead' })).toHaveCount(0)
})
