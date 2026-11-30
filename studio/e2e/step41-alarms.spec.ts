/** Step 41 · N07 Alarms: ISA-18.2 states, shelving that ends by itself, history and Top 10, the flood test. */
import { expect, test, type Locator, type Page } from '@playwright/test'

type Sim = { spmSim: { raise(c: string): void; clear(c: string): void } }
const sim = (page: Page, fn: 'raise' | 'clear', arg: string): Promise<void> =>
  page.evaluate(([f, a]) => (window as unknown as Sim).spmSim[f as 'raise'](a!), [fn, arg])
const active = (page: Page): Locator => page.getByRole('table', { name: 'Active alarms', exact: true })
const state = (page: Page, code: string): Locator => page.getByTestId(`state-${code}`)
const banner = (page: Page): Locator => page.locator('footer.banner')

async function open(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByTestId('runtime-link')).toHaveText('Online · 1.00 ms')
  await page.locator('.rail-item', { hasText: 'Alarms' }).click()
}

test('UI-41.1 all ISA-18.2 states are shown: active unacked, active acked, cleared unacked, shelved; first out; the rationalization', async ({
  page
}) => {
  await open(page)
  await expect(state(page, 'E1202')).toHaveText('Active · unacked')
  await expect(state(page, 'W0310')).toHaveText('Active · acked') // acked before the studio connected
  await sim(page, 'clear', 'E1202')
  await expect(state(page, 'E1202')).toHaveText('Cleared · unacked')
  await page.getByTestId('alarm-W0310').click()
  await expect(page.getByTestId('alarm-help')).toContainText('Operator action')
  await page.getByLabel('Shelve for').selectOption('15')
  await page.getByRole('button', { name: /^Shelve 15 min/ }).click()
  await expect(page.getByRole('tab', { name: 'Active (1)' })).toBeVisible()
  await expect(active(page)).not.toContainText('W0310')
  await page.getByRole('tab', { name: 'Shelved (1)' }).click()
  await expect(page.getByTestId('shelf-W0310')).toHaveText(/^by A\. Engineer until \d\d:\d\d \((14|15) min left\)$/)
  // a new alarm with nothing else active and unshelved is the first out
  await page.getByRole('tab', { name: /^Active/ }).click()
  await page.getByRole('button', { name: 'Ack E1202' }).click()
  await expect(page.getByRole('tab', { name: 'Active (0)' })).toBeVisible()
  await sim(page, 'raise', 'E1202') // W0310 is active but shelved: E1202 is the first out
  await expect(active(page).getByRole('row').filter({ hasText: 'E1202' })).toContainText('✓')
})

test('UI-41.2 shelving expires: the alarm comes back unacked after its time, the banner shows it again, the history says so', async ({
  page
}) => {
  await page.clock.install()
  await open(page)
  await page.getByTestId('alarm-E1202').click()
  await page.getByLabel('Shelve for').selectOption('15')
  await page.getByRole('button', { name: /^Shelve 15 min/ }).click()
  await expect(page.getByRole('tab', { name: 'Shelved (1)' })).toBeVisible()
  await expect(banner(page)).not.toContainText('E1202') // a shelved P1 leaves the banner
  await expect(banner(page)).toContainText('W0310') // the next one shows instead
  await page.clock.fastForward('14:00')
  await expect(page.getByRole('tab', { name: 'Shelved (1)' })).toBeVisible()
  await page.clock.fastForward('01:01')
  await expect(page.getByRole('tab', { name: 'Shelved (0)' })).toBeVisible()
  await expect(state(page, 'E1202')).toHaveText('Active · unacked')
  await expect(banner(page)).toContainText('E1202')
  await page.getByRole('tab', { name: 'History' }).click()
  const hist = page.getByRole('table', { name: 'Alarm history' })
  await expect(hist.getByRole('row').nth(1)).toContainText('Shelving ended (time up)')
  await expect(hist.getByRole('row').nth(2)).toContainText('Shelved by A. Engineer for 15 min')
})

test('UI-41.3 shelved: Ack is refused until unshelved; Unshelve brings it back at once; the stand-in refuses a double shelve', async ({
  page
}) => {
  await open(page)
  await page.getByTestId('alarm-W0310').click()
  await page.getByRole('button', { name: /^Shelve 1 h/ }).click() // 1 h is the default
  await page.getByRole('tab', { name: 'Shelved (1)' }).click()
  await page.getByRole('button', { name: 'Unshelve W0310' }).click()
  await expect(page.getByRole('tab', { name: 'Shelved (0)' })).toBeVisible()
  await page.getByRole('tab', { name: /^Active/ }).click()
  await expect(state(page, 'W0310')).toHaveText('Active · unacked')
  const r = await page.evaluate(async () => {
    const spm = (window as unknown as { spm: { runtime: { command(c: string, a: object): Promise<unknown> } } }).spm
    await spm.runtime.command('shelve', { code: 'W0310', minutes: 15, user: 'A. Engineer' })
    return [
      await spm.runtime.command('shelve', { code: 'W0310', minutes: 15, user: 'B. Tech' }),
      await spm.runtime.command('ack', { code: 'W0310', user: 'B. Tech' }),
      await spm.runtime.command('shelve', { code: 'E1202', minutes: 481, user: 'B. Tech' })
    ]
  })
  expect(r).toEqual([
    { ok: false, err: 'ALARM', msg: 'W0310 is shelved already (by A. Engineer)' },
    { ok: false, err: 'ALARM', msg: 'W0310 is shelved — unshelve it first' },
    { ok: false, err: 'VALUE', msg: 'shelve for 1 … 480 whole minutes (8 h at most)' }
  ])
})

test('UI-41.4 the flood test: 25 alarms, the flood banner, P1 first, the list scrolls with its header; Top 10 counts the raises', async ({
  page
}) => {
  await open(page)
  await page.getByRole('button', { name: 'Flood test (SimCard)' }).click()
  await expect(page.getByRole('tab', { name: 'Active (27)' })).toBeVisible()
  await expect(page.getByTestId('flood')).toContainText('Alarm flood: 25 raised in the last 10 min')
  const rows = active(page).getByRole('row')
  await expect(rows.nth(1).getByRole('cell').first()).toHaveText('1')
  await expect(rows.last().getByRole('cell').first()).toHaveText('4')
  const box = await page.locator('.n07-scroll').boundingBox()
  expect(box!.height).toBeLessThan(page.viewportSize()!.height * 0.5) // the rationalization stays in view
  await expect(page.getByTestId('alarm-help')).toBeInViewport()
  await page.getByRole('tab', { name: 'Top 10' }).click()
  const top = page.getByRole('table', { name: 'Top 10' })
  await expect(top.getByRole('row')).toHaveCount(11)
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByLabel('Code').selectOption('F0007')
  await expect(page.getByRole('table', { name: 'Alarm history' }).getByRole('row')).toHaveCount(2)
})
