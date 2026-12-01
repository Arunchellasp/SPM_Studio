/**
 * Helpers for the tests of the real pair (studio + spm_rt): a project in a temp folder, spm_rt on it, the built app.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { hash } from '@node-rs/argon2'
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'

// step 44: spm_rt (C, the system's tz database) and the studio (ICU) must agree on local time — the audit view merges their
// stamps. A TZ the C library does not know (no zoneinfo file) would be UTC there and local in the studio: use UTC for both.
if (process.env.TZ && process.platform !== 'win32' && !existsSync(join('/usr/share/zoneinfo', process.env.TZ))) process.env.TZ = 'UTC'

export const STUDIO = resolve(__dirname, '../..')
export const REPO = resolve(STUDIO, '..')
const exe = process.platform === 'win32' ? '.exe' : ''
export const RT_BIN =
  process.env.SPM_RT_BIN ??
  [
    join(REPO, 'runtime/build/Release/spm_rt' + exe),
    join(REPO, 'runtime/build/spm_rt' + exe),
    join(REPO, 'runtime/build-win/spm_rt.exe')
  ].find((p) => existsSync(p)) ??
  ''

/** a copy of projects/demo (tags.json + program.json, no program.rt.json) with spm_rt's config on `port` */
export function demoProject(port: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'spm-rt-flow-'))
  for (const f of ['tags.json', 'program.json']) copyFileSync(join(REPO, 'projects/demo', f), join(dir, f))
  cpSync(join(REPO, 'projects/demo/recipes'), join(dir, 'recipes'), { recursive: true }) // step 40
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      schema: 'spm.config/1',
      card: 'sim',
      cycle_us: 1000,
      spin_us: 200,
      ws_port: port,
      stats_s: 60,
      sim: { cylinder_ms: 200 }
    })
  )
  return dir
}

export class Runtime {
  log = ''
  private p: ChildProcess | null = null
  constructor(
    private readonly dir: string,
    private readonly port: number
  ) {}
  async start(): Promise<void> {
    this.log = ''
    this.p = spawn(RT_BIN, [join(this.dir, 'config.json')], { stdio: ['ignore', 'pipe', 'pipe'] })
    this.p.stdout?.on('data', (d: Buffer) => (this.log += d.toString()))
    this.p.stderr?.on('data', (d: Buffer) => (this.log += d.toString()))
    await expect.poll(() => this.log, { timeout: 10_000 }).toContain('link: ws://127.0.0.1:' + this.port)
  }
  async kill(): Promise<void> {
    const p = this.p
    this.p = null
    if (!p) return
    await new Promise<void>((done) => {
      p.once('exit', () => done())
      p.kill('SIGKILL')
    })
  }
}

/** step 44: the test users (argon2id, as the studio writes them) and their passwords — test values */
export const TEST_USERS: [string, string, string][] = [
  ['B. Lead', 'Admin', 'lead-test-pass'],
  ['A. Engineer', 'Engineer', 'engineer-test-pass'],
  ['O. Operator', 'Operator', 'operator-test-pass']
]
export const passwordOf = (name: string): string => TEST_USERS.find((u) => u[0] === name)![2]

/** step 44: the studio's data folder (users.json + audit.log) for one test; seeded = the three test users */
export async function studioData(seeded = true): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'spm-studio-data-'))
  if (seeded) {
    const users = await Promise.all(
      TEST_USERS.map(async ([name, role, pw]) => ({ name, role, hash: await hash(pw), created: '2026-12-01 06:00:00.000', by: 'B. Lead' }))
    )
    writeFileSync(join(dir, 'users.json'), JSON.stringify({ schema: 'spm.users/1', users }, null, 2))
  }
  return dir
}

/** step 44: log in through the header's dialog (the session is main's) */
export async function loginAs(page: Page, name: string, password = passwordOf(name)): Promise<void> {
  const user = page.getByTestId('header-user')
  await expect(user).not.toHaveText('')
  if ((await user.textContent()) !== 'Log in') {
    await user.click()
    await expect(user).toHaveText('Log in')
  }
  await user.click()
  const dlg = page.getByRole('dialog', { name: 'Log in' })
  await dlg.getByLabel('Name').fill(name)
  await dlg.getByLabel('Password').fill(password)
  await dlg.getByRole('button', { name: 'Log in' }).click()
  await expect(user).toContainText(name)
}

/** the built app on `port`; step 44: with its own data folder, logged in as `as` (null = nobody) */
export async function launchStudio(
  port: number,
  opts: { data?: string; as?: string | null } = {}
): Promise<{ app: ElectronApplication; page: Page; data: string }> {
  const data = opts.data ?? (await studioData())
  const app = await electron.launch({
    args: [join(STUDIO, 'out/main/index.js'), ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
    env: { ...process.env, SPM_RUNTIME_URL: `ws://127.0.0.1:${port}`, SPM_DISABLE_GPU: '1', NODE_ENV: 'production', SPM_STUDIO_DATA: data }
  })
  const page = await app.firstWindow()
  await page.setViewportSize({ width: 1920, height: 1080 })
  const as = opts.as === undefined ? 'A. Engineer' : opts.as
  if (as) await loginAs(page, as)
  return { app, page, data }
}

/** Tags › Open project… with the folder dialog answered in main */
export async function openProject(app: ElectronApplication, page: Page, dir: string): Promise<void> {
  await app.evaluate(({ dialog }, d) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [d] })
  }, dir)
  await page.locator('.rail-item', { hasText: 'Tags' }).click()
  await page.getByRole('button', { name: 'Open project…' }).click()
  await expect(page.getByRole('status').filter({ hasText: /Opened .* · 20 tags/ })).toBeVisible()
}
