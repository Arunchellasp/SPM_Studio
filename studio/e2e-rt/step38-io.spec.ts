/**
 * Step 38 · N04 I/O with the real runtime: the built studio against the built spm_rt on the SimCard.
 *   UI-38.6 the card is spm_rt's SimCard; simulating a sensor in spm_rt lights its LED
 *   UI-38.7 force an output from the screen (Maintenance): the card outputs it — the SimCard's cylinder moves, its sensor LED
 *           follows after 200 ms — and spm_rt writes the audit line to logs/audit.log
 *   UI-38.8 leaving Maintenance asks, then spm_rt ends the force (audited with why); the output goes back to the program
 */
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, openProject } from './support/rt'

const PORT = 17662
const seg = (page: Page, name: string): Locator => page.getByRole('radiogroup', { name: 'Machine mode' }).getByRole('radio', { name })
const tab = (page: Page, name: RegExp | string): Locator => page.getByRole('tablist', { name: 'I/O views' }).getByRole('tab', { name })
const row = (page: Page, tag: string): Locator => page.locator('.n04-table tr', { hasText: tag })
const led = (page: Page, ch: string): Locator => page.getByTestId(`led-${ch}`)
const auditLines = (): string[] => {
  try {
    return readFileSync(join(dir, 'logs/audit.log'), 'utf8').trim().split('\n')
  } catch {
    return []
  }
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
  await page.locator('.rail-item', { hasText: 'I/O' }).click()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('UI-38.6 N04 shows spm_rt\'s SimCard; a simulated sensor in spm_rt lights its LED', async () => {
  await expect(page.getByTestId('io-card')).toContainText('SimCard')
  await expect(page.getByTestId('io-card')).toContainText('● ok')
  await expect(led(page, 'DI0')).toHaveText('○ off') // spm_rt sends every value: off, not unknown
  await expect(led(page, 'DI1')).toHaveText('● ON') // the clamp is open at start (the SimCard's cylinder)
  await page.getByRole('button', { name: 'Simulate DI_S1_PartPresent' }).click()
  await expect(led(page, 'DI0')).toHaveText('● ON')
  await expect(rt.log).toContain('simulate DI_S1_PartPresent = TRUE by A. Engineer')
  await page.getByRole('button', { name: 'Simulate DI_S1_PartPresent' }).click()
  await expect(led(page, 'DI0')).toHaveText('○ off')
  await expect.poll(() => auditLines().length).toBe(2)
  expect(auditLines()[0]).toMatch(/"action":"simulate","tag":"DI_S1_PartPresent","kind":"DI","value":true,"was":false\}$/)
})

test('UI-38.7 force an output from the screen: the card outputs it, the cylinder follows, audit.log has the line', async () => {
  await tab(page, 'Outputs').click()
  const forceOn = page.getByRole('button', { name: 'Force DO_S1_ClampValve ON' })
  await expect(forceOn).toBeDisabled() // Auto
  await seg(page, 'Maintenance').click()
  await expect(seg(page, 'Maintenance')).toHaveAttribute('aria-checked', 'true')
  await forceOn.click()
  await expect(row(page, 'DO_S1_ClampValve')).toContainText('Forced ⓕ')
  await expect(led(page, 'DO2')).toHaveText('● ON')
  // the SimCard's cylinder follows the forced valve: closed after 200 ms, open sensor off
  await tab(page, 'Inputs').click()
  await expect(led(page, 'DI2')).toHaveText('● ON')
  await expect(led(page, 'DI1')).toHaveText('○ off')
  await expect.poll(() => auditLines().length).toBe(3)
  const line = JSON.parse(auditLines()[2]!) as Record<string, unknown>
  expect(line).toMatchObject({ user: 'A. Engineer', action: 'force', tag: 'DO_S1_ClampValve', kind: 'DO', value: true, was: false })
  expect(line.time).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/)
  expect(rt.log).toContain('force DO_S1_ClampValve = TRUE by A. Engineer')
  await tab(page, /Diagnostics/).click()
  await expect(page.getByRole('table', { name: 'Forced I/O' }).locator('tbody tr')).toContainText('DO_S1_ClampValve')
})

test('UI-38.8 leaving Maintenance asks, spm_rt ends the force (audited, why); the output and the cylinder go back', async () => {
  await seg(page, 'Auto').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove forces · Auto' }).click()
  await expect(seg(page, 'Auto')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('table', { name: 'Forced I/O' })).toContainText('Nothing is forced')
  await expect.poll(() => auditLines().length).toBe(4)
  expect(JSON.parse(auditLines()[3]!)).toMatchObject({ action: 'unforce', tag: 'DO_S1_ClampValve', value: false, was: true, why: 'leaving Maintenance' })
  await tab(page, 'Inputs').click()
  await expect(led(page, 'DI1')).toHaveText('● ON') // the valve is off again: the clamp opens
  await expect(led(page, 'DI2')).toHaveText('○ off')
})
