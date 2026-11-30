/** Step 3 · Card: look, header, layout. */
import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/')
})

test('UI-3.1 card look: white, 1 px #C9CED4 border, 8 px corners, no shadow', async ({ page }) => {
  await page.getByRole('button', { name: /N00 Dev/ }).click()
  const card = page.getByRole('region', { name: 'Card with a title' })
  const s = await card.evaluate((e) => {
    const c = getComputedStyle(e)
    return [c.backgroundColor, c.borderTopWidth, c.borderTopColor, c.borderRadius, c.boxShadow]
  })
  expect(s).toEqual(['rgb(255, 255, 255)', '1px', 'rgb(201, 206, 212)', '8px', 'none'])
})

test('UI-3.2 card title: bold 14 px, 16 px from the left edge', async ({ page }) => {
  await page.getByRole('button', { name: /N00 Dev/ }).click()
  const card = page.getByRole('region', { name: 'Card with a title' })
  const title = card.getByRole('heading', { name: 'Card with a title' })
  const [cb, tb] = [await card.boundingBox(), await title.boundingBox()]
  expect(Math.round((tb?.x ?? 0) - (cb?.x ?? 0))).toBe(17) // 1 px border + 16 px padding
  expect(await title.evaluate((e) => [getComputedStyle(e).fontSize, getComputedStyle(e).fontWeight])).toEqual(['14px', '700'])
})

test('UI-3.3 small state pill in a card is 134 × 26', async ({ page }) => {
  await page.getByRole('button', { name: /N00 Dev/ }).click()
  const pill = page.getByRole('region', { name: 'Station 2 · Plasma clean' }).locator('.state-pill')
  const box = await pill.boundingBox()
  expect([box?.width, box?.height]).toEqual([134, 26])
})

test('UI-3.4 cards in a row are 16 px apart', async ({ page }) => {
  await page.getByRole('button', { name: /N00 Dev/ }).click()
  const a = await page.getByRole('region', { name: 'Card with a title' }).boundingBox()
  const cards = page.locator('.cmp-cards > .card')
  const b = await cards.nth(1).boundingBox()
  expect(Math.round((b?.x ?? 0) - ((a?.x ?? 0) + (a?.width ?? 0)))).toBe(16)
})

test('UI-3.5 empty screens are full-height cards — since step 43 no rail screen is empty any more', async ({ page }) => {
  // N01 has content since step 12, N03 since 16, N04 since 38, N05 since 39, N06 since 40, N08 since 42, N09 since 43.
  // The full-height placeholder card itself stays covered by card.test.tsx ('can fill the parent height').
  const items = page.locator('.rail-item')
  const n = await items.count()
  expect(n).toBeGreaterThan(9)
  for (let i = 0; i < n; i++) {
    await items.nth(i).click()
    await expect(page.locator('.content > .card.card-fill')).toHaveCount(0)
  }
})
