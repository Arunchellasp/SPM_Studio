/**
 * Step 45 · functions (C plugins) with the real runtime: the demo's seal plugin, built by CMake, in the project's functions/.
 *   UI-45.3 the roadmap's "done when": SealCycle called from a flow — heater on, the jaw heats (SimCard model) to min_temp,
 *           holds the recipe's seal time, heater off, END; the studio shows the Call step live
 *   UI-45.4 a plugin built for another spm_api is refused at start-up: spm_rt says why and exits 8 (nothing runs half-loaded)
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { RT_BIN, Runtime, demoProject, launchStudio, openProject } from './support/rt'

const PORT = 17668
const so = process.platform === 'win32' ? '.dll' : '.so'
const PLUGINS = RT_BIN ? join(dirname(RT_BIN), process.platform === 'win32' && !RT_BIN.includes('build-win') ? '..' : '', 'plugins') : ''
const btn = (page: Page, name: string): Locator => page.locator('.header-commands button', { hasText: name })
const node = (page: Page, id: string): Locator => page.locator(`.react-flow__node[data-id="${id}"]`)
type Sample = { t: number; heater: unknown; temp: unknown; pc: number | undefined }
const parts = (): number[] => {
  const db = new DatabaseSync(join(dir, 'data', 'production.db'), { readOnly: true })
  try {
    return (db.prepare('SELECT cycle_ms FROM parts ORDER BY id').all() as { cycle_ms: number }[]).map((r) => r.cycle_ms)
  } finally {
    db.close()
  }
}
const samples = (page: Page): Promise<Sample[]> => page.evaluate(() => (window as unknown as { __s45: Sample[] }).__s45)

/** a project with Start → SealCycle(AI_Sealer_Temp, RP_SealTime, DO_S2_HeaterOn, 180) → End and the heater model */
function sealProject(plugin: string): string {
  const dir = demoProject(PORT)
  mkdirSync(join(dir, 'functions'))
  copyFileSync(join(PLUGINS, plugin + so), join(dir, 'functions', basename(plugin) + so))
  const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as { sim: Record<string, unknown> }
  cfg.sim.heaters = [{ out: 'DO_S2_HeaterOn', temp: 'AI_Sealer_Temp', ambient: 25, max: 230, tau_ms: 1500 }]
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
  writeFileSync(
    join(dir, 'program.json'),
    JSON.stringify({
      schema: 'spm.program/1',
      flows: [
        {
          name: 'S2_Seal',
          station: 'S2',
          nodes: [
            { id: 'start', type: 'start', pos: [0, 0] },
            {
              id: 'seal',
              type: 'call',
              pos: [0, 120],
              p: { func: 'SealCycle', args: ['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180] }
            },
            { id: 'end', type: 'end', pos: [0, 240] }
          ],
          edges: [
            ['start', 'seal'],
            ['seal', 'end']
          ]
        }
      ]
    })
  )
  return dir
}

let dir = ''
let rt: Runtime
let app: ElectronApplication
let page: Page

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  expect(RT_BIN, 'spm_rt is not built (cmake -S runtime -B runtime/build && cmake --build runtime/build)').not.toBe('')
  expect(existsSync(join(PLUGINS, 'good', 'seal' + so)), `the plugins are not built (${PLUGINS})`).toBe(true)
  dir = sealProject('good/seal')
  // the studio reads what spm_rt says the plugins hold (build.cmd / build.sh do this on the bench)
  const fx = spawnSync(RT_BIN, ['--functions', join(dir, 'functions')], { encoding: 'utf8' })
  expect(fx.status, fx.stderr).toBe(0)
  writeFileSync(join(dir, 'functions', 'functions.json'), fx.stdout)
  rt = new Runtime(dir, PORT)
  await rt.start()
  expect(rt.log).toMatch(/functions: seal\.(so|dll) · spm_api 1 · SealCycle\(AI:temp/)
  ;({ app, page } = await launchStudio(PORT))
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms', { timeout: 10_000 })
  await openProject(app, page, dir)
  await page.locator('.rail-item', { hasText: 'Program' }).click()
})

test.afterAll(async () => {
  await app?.close()
  await rt?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test('UI-45.3 SealCycle called from a flow: heater on, the jaw reaches 180 °C, the seal time is held, heater off, END', async () => {
  await expect(page.getByRole('list', { name: 'Functions' }).getByRole('button')).toHaveText(['SealCycle'])
  await expect(node(page, 'seal')).toContainText('SealCycle')
  await page.locator('.seq-tree').getByRole('button', { name: 'Download' }).click()
  await expect(page.getByRole('status').filter({ hasText: /Downloaded to the runtime · 1 flow · CRC [0-9A-F]{8}/ })).toBeVisible()
  const tags = (JSON.parse(readFileSync(join(dir, 'tags.json'), 'utf8')) as { tags: { name: string }[] }).tags
  const ids = [tags.findIndex((t) => t.name === 'DO_S2_HeaterOn'), tags.findIndex((t) => t.name === 'AI_Sealer_Temp')]
  await page.evaluate(([heaterId, tempId]) => {
    const w = window as unknown as {
      __s45: Sample[]
      spm: { runtime: { onState(cb: (s: { values: Record<string, unknown>; pc: Record<string, number> }) => void): void } }
    }
    w.__s45 = []
    w.spm.runtime.onState((s) =>
      w.__s45.push({ t: Date.now(), heater: s.values[String(heaterId)], temp: s.values[String(tempId)], pc: Object.values(s.pc)[0] })
    )
  }, ids)
  await btn(page, 'Reset').click()
  await expect(page.locator('.header .state-pill')).toHaveText('IDLE')
  await btn(page, 'Start').click()
  await expect(node(page, 'seal').getByTestId('live-step')).toBeVisible()
  // heater on → wait for min_temp (≈ 2.1 s from 25 °C) → hold RP_SealTime (1200 ms) → heater off → End: a part
  await expect.poll(async () => (await samples(page)).some((s) => s.heater === true), { timeout: 5_000 }).toBe(true)
  await expect.poll(() => parts().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3)
  await btn(page, 'Stop').click()
  await expect(page.locator('.header .state-pill')).toHaveText('STOPPED')
  const s = await samples(page)
  const on = s.findIndex((x) => x.heater === true)
  expect(Number(s[on]!.temp)).toBeLessThan(80) // from cold (the first sample with the heater on: ≤ 100 ms of heating)
  expect(Math.max(...s.slice(on).map((x) => Number(x.temp)))).toBeGreaterThanOrEqual(180) // it waited for the temperature
  expect(s.at(-1)!.heater).toBe(false) // Stop: heater off (the function's step left)
  // the production log (a part = END): the first part heats + seals, the next ones only seal — the jaw is still hot
  const [first, ...next] = parts()
  expect(first!).toBeGreaterThan(2_000 + 1_200)
  expect(first!).toBeLessThan(2_600 + 1_200 + 150)
  for (const ms of next.slice(0, 2)) expect(Math.abs(ms - 1_200)).toBeLessThan(20) // RP_SealTime, to the millisecond
  expect(rt.log).not.toContain('E9001')
})

test('UI-45.4 a plugin built for another spm_api: spm_rt refuses to start, says why, exits 8', async () => {
  const bad = sealProject('old/old_api')
  try {
    const p = spawn(RT_BIN, [join(bad, 'config.json')], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d: Buffer) => (out += d.toString()))
    p.stderr.on('data', (d: Buffer) => (out += d.toString()))
    const code = await new Promise<number | null>((done) => p.once('exit', done))
    expect(code).toBe(8)
    expect(out).toContain('was built for spm_api 99, this spm_rt has 1 — rebuild it with this spm_api.h')
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})
