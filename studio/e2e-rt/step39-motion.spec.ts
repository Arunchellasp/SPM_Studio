/**
 * Step 39 · N05 Motion with the real runtime: the built studio against the built spm_rt on the SimCard.
 *   UI-39.5 spm_rt's axes with their PLCopen state; jog refused outside Manual by spm_rt with its words; hold-to-run
 *           through the WebSocket: moves while held, stops when let go
 *   UI-39.6 the roadmap's "done when": home, teach a point on the SimCard, move away and back to it; spm_rt writes
 *           points.json and the audit line, and after a restart the point is still the taught one
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, openProject } from './support/rt'

const PORT = 17663
const seg = (page: Page, name: string): Locator => page.getByRole('radiogroup', { name: 'Machine mode' }).getByRole('radio', { name, exact: true })
const jogMode = (page: Page, name: string): Locator => page.getByRole('radiogroup', { name: 'Jog mode' }).getByRole('radio', { name, exact: true })
const pos = (page: Page, axis: string): Locator => page.getByTestId(`pos-${axis}`)
const state = (page: Page, axis: string): Locator => page.getByTestId(`state-${axis}`)

/** the studio's preload API, as seen from the test (the e2e project does not include the renderer's types) */
type Cmd = (op: string, args: Record<string, unknown>) => Promise<{ ok: boolean; err?: string; msg?: string }>
const command = (page: Page, op: string, args: Record<string, unknown>): Promise<{ ok: boolean; err?: string; msg?: string }> =>
  page.evaluate(([o, a]) => (window as unknown as { spm: { runtime: { command: Cmd } } }).spm.runtime.command(o as string, a as Record<string, unknown>), [op, args] as const)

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
  await page.locator('.rail-item', { hasText: 'Motion' }).click()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('UI-39.5 spm_rt\'s axes; jog only in Manual (spm_rt says so too); hold-to-run over the link', async () => {
  await expect(state(page, 'AX_S1_X')).toHaveText('Standstill')
  await expect(state(page, 'AX_S1_Z')).toHaveText('Standstill')
  await expect(page.getByTestId('jog-plus')).toHaveAttribute('title', 'Jog only in Manual mode (now Auto)')
  const r = await command(page, 'jog', { tag: 0, dir: 1, speed: 10, step: 0 })
  expect(r).toMatchObject({ ok: false, err: 'NOT_AXIS' }) // tag 0 is not an axis — spm_rt's own check
  const x = await command(page, 'home', { tag: 2 })
  expect(x).toEqual({ ok: false, err: 'MODE', msg: 'homing only in Manual mode (now Auto)' })
  await seg(page, 'Manual').click()
  await expect(page.getByTestId('jog-plus')).toBeEnabled()
  await jogMode(page, 'Continuous').click()
  await page.getByTestId('jog-plus').hover()
  await page.mouse.down()
  await expect(state(page, 'AX_S1_X')).toHaveText('ContinuousMotion')
  await page.waitForTimeout(800)
  await expect(state(page, 'AX_S1_X')).toHaveText('ContinuousMotion') // the repeats beat spm_rt's 300 ms deadman
  await page.mouse.up()
  await expect(state(page, 'AX_S1_X')).toHaveText('Standstill')
  const p = Number(await pos(page, 'AX_S1_X').textContent())
  expect(p).toBeGreaterThan(5)
  await page.waitForTimeout(400)
  await expect(pos(page, 'AX_S1_X')).toHaveText(p.toFixed(3))
})

test('UI-39.6 teach a point on the SimCard and move back to it; points.json and the audit line; kept after a restart', async () => {
  for (const a of ['AX_S1_X', 'AX_S1_Z']) {
    await page.getByTestId(`axis-${a}`).click()
    await page.getByRole('button', { name: 'Home' }).click()
  }
  await expect(page.getByRole('table', { name: 'Axes' }).locator('tbody tr').nth(1)).toContainText('✓', { timeout: 8000 })
  await expect(page.getByRole('table', { name: 'Axes' }).locator('tbody tr').nth(0)).toContainText('✓')
  await page.getByTestId('axis-AX_S1_X').click()
  await page.getByLabel('Speed').fill('200')
  await page.getByLabel('Target').fill('150.25')
  await page.getByRole('button', { name: 'Move to target' }).click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('150.250')
  await page.getByRole('button', { name: 'Teach P_S1_Pick' }).click()
  await expect(page.getByTestId('teach-delta-AX_S1_X')).toHaveText('+30.250')
  await page.getByRole('dialog', { name: 'Teach P_S1_Pick' }).getByRole('button', { name: 'Teach' }).click()
  await expect(page.getByTestId('pt-P_S1_Pick-AX_S1_X')).toHaveText('150.250')
  await expect(page.getByRole('table', { name: 'Points' })).toContainText('A. Engineer ·')
  await expect.poll(() => existsSync(join(dir, 'points.json'))).toBe(true)
  const pj = JSON.parse(readFileSync(join(dir, 'points.json'), 'utf8'))
  expect(pj.points.P_S1_Pick.values).toEqual({ AX_S1_X: 150.25, AX_S1_Z: 120 })
  expect(pj.points.P_S1_Pick.by).toBe('A. Engineer')
  expect(pj.points.P_S1_Pick.history[0].values).toEqual({ AX_S1_X: 120, AX_S1_Z: 85.5 })
  const audit = readFileSync(join(dir, 'logs/audit.log'), 'utf8').trim().split('\n')
  expect(JSON.parse(audit.at(-1)!)).toMatchObject({ user: 'A. Engineer', action: 'teach', tag: 'P_S1_Pick', value: { AX_S1_X: 150.25, AX_S1_Z: 120 } })
  // away and back
  await page.getByRole('button', { name: 'Move to P_S1_Place' }).click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('480.000', { timeout: 15_000 })
  await page.getByRole('button', { name: 'Move to P_S1_Pick' }).click()
  await expect(pos(page, 'AX_S1_X')).toHaveText('150.250', { timeout: 15_000 })
  await expect(pos(page, 'AX_S1_Z')).toHaveText('120.000')
  await expect(page.getByTestId('delta-P_S1_Pick')).toHaveText('0.000')
  // spm_rt restarts: the taught point comes back from points.json
  await rt.kill()
  await expect(page.getByTestId('runtime-link')).not.toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await rt.start()
  expect(rt.log).toContain('points: 1 taught in')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 15_000 })
  await expect(page.getByTestId('pt-P_S1_Pick-AX_S1_X')).toHaveText('150.250')
  await expect(page.getByRole('table', { name: 'Points' })).toContainText('A. Engineer ·')
})
