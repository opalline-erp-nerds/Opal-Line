import { expect, test } from '@playwright/test'
import { build, type Plugin } from 'esbuild'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Real interaction test for the New Sales Invoice product picker.
 *
 * The regression: typing in line #3 dropped the suggestion list under lines
 * #1, #2 AND #3 at once (one shared query, every row rendering it), and after
 * scoping it to one row the list was an `absolute` overlay inside the
 * line-items table's `overflow-x-auto` wrapper — which computes
 * `overflow-y: auto` — so it was scroll-clipped and never appeared at all.
 *
 * This mounts the REAL `ManualInvoiceDialog` in Chromium and proves the fixed
 * behaviour end to end: one list, under the row being edited, visible, and
 * selecting into that row only. Only the three I/O edges are stubbed
 * (`stubs.ts`); rows, search, filtering and `pickProduct` are the real code.
 */

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')
const srcDir = path.join(repoRoot, 'frontend', 'src')
const stubsPath = path.join(here, 'stubs.ts')
const harnessPath = path.join(here, 'harness.tsx')

/** Modules swapped for in-memory stand-ins — everything else is the app's code. */
const STUBBED = new Set(['@/lib/api', '@/components/ui/confirm', '@/lib/silver-rate-context'])

/**
 * esbuild does not probe extensions for a path a plugin returns, so the
 * `@/…` specifier is resolved here exactly the way the app's bundler does:
 * as-is, then with each extension, then as a directory's index.
 */
function resolveSource(base: string): string {
  for (const candidate of ['', '.ts', '.tsx', '.js', '.jsx', '.json']) {
    const file = base + candidate
    if (existsSync(file) && statSync(file).isFile()) return file
  }
  for (const candidate of ['index.ts', 'index.tsx', 'index.js']) {
    const file = path.join(base, candidate)
    if (existsSync(file)) return file
  }
  throw new Error(`alias: cannot resolve ${base}`)
}

const aliasPlugin: Plugin = {
  name: 'alias',
  setup(build) {
    build.onResolve({ filter: /^@\// }, (args) => {
      if (STUBBED.has(args.path)) return { path: stubsPath }
      return { path: resolveSource(path.join(srcDir, args.path.slice(2))) }
    })
  },
}

let bundled: Promise<string> | null = null

/** Bundle `harness.tsx` (React + the dialog) into one inline script, once. */
function harnessBundle(): Promise<string> {
  // The alias plugin needs esbuild's ASYNC API — `buildSync` rejects plugins.
  bundled ??= (async () => {
    const outfile = path.join(mkdtempSync(path.join(tmpdir(), 'opal-dom-')), 'harness.js')
    await build({
      entryPoints: [harnessPath],
      bundle: true,
      outfile,
      format: 'iife',
      platform: 'browser',
      target: 'es2020',
      jsx: 'automatic',
      jsxImportSource: 'react',
      absWorkingDir: repoRoot,
      define: { 'process.env.NODE_ENV': '"test"' },
      plugins: [aliasPlugin],
      logLevel: 'silent',
    })
    return readFileSync(outfile, 'utf8')
  })()
  return bundled
}

test('typing in row 3 lists matches only under row 3, and picking fills that row', async ({ page }) => {
  await page.setContent(
    '<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div></body></html>',
  )
  await page.addScriptTag({ content: await harnessBundle() })

  await expect(page.getByRole('heading', { name: 'New Sales Invoice' })).toBeVisible()

  // 1. Three line rows.
  const addLine = page.getByRole('button', { name: 'Add line' })
  await addLine.click()
  await addLine.click()
  const rows = page.locator('tbody tr')
  await expect(rows).toHaveCount(3)

  const searchInputs = page.getByLabel('Search products')
  await expect(searchInputs).toHaveCount(3)

  // 2. Type a product name into ROW 3 only.
  await searchInputs.nth(2).fill('silver')

  const match = /Silver Antique Casket/
  const listIn = (row: number) => rows.nth(row).locator('div.max-h-32')

  // Row 3 shows exactly its matching product…
  await expect(rows.nth(2).getByRole('button', { name: match })).toBeVisible()
  // …and the decoy in the catalogue does not match.
  await expect(rows.nth(2).getByRole('button', { name: /Zebra Charm/ })).toHaveCount(0)
  // …while rows 1 and 2 show NO list at all.
  await expect(listIn(0)).toHaveCount(0)
  await expect(listIn(1)).toHaveCount(0)
  await expect(rows.nth(0).getByRole('button', { name: match })).toHaveCount(0)
  await expect(rows.nth(1).getByRole('button', { name: match })).toHaveCount(0)

  // The list is rendered IN FLOW inside row 3's own cell.
  //
  // The bug was an `absolute` overlay hanging out of the line-items table's
  // `overflow-x-auto` wrapper — which computes `overflow-y: auto`, so the list
  // was scrolled out of sight instead of shown. This harness runs WITHOUT the
  // app stylesheet (no Tailwind), so computed `position` cannot be measured
  // here; the guarantee is asserted on the emitted structure instead, which is
  // exactly what makes the list un-clippable in the real, styled page.
  const list = listIn(2)
  await expect(list).toBeVisible()
  const box = await list.boundingBox()
  expect(box, 'row 3’s list must have a real box on screen').not.toBeNull()
  expect(box!.height, 'row 3’s list must not be collapsed to nothing').toBeGreaterThan(10)
  expect(box!.width, 'row 3’s list must be as wide as its cell').toBeGreaterThan(50)
  expect(
    await list.getAttribute('class'),
    'the list must stay in flow — never an absolute overlay the table wrapper can clip',
  ).not.toMatch(/\babsolute\b/)

  const ownerRow = await list.evaluate((el) => {
    const all = Array.from(document.querySelectorAll('tbody tr'))
    return all.indexOf(el.closest('tr') as HTMLTableRowElement)
  })
  expect(ownerRow, 'the list lives inside row 3’s own table row, not as an overlay').toBe(2)

  // 3. Clicking it fills ROW 3 — and only row 3.
  await rows.nth(2).getByRole('button', { name: match }).click()

  await expect(searchInputs.nth(2)).toHaveValue('Silver Antique Casket (OL-SLV-002)')
  await expect(searchInputs.nth(0)).toHaveValue('')
  await expect(searchInputs.nth(1)).toHaveValue('')
  await expect(listIn(0)).toHaveCount(0)
  await expect(listIn(1)).toHaveCount(0)
  await expect(listIn(2)).toHaveCount(0, 'the list closes on selection')

  // The picked row carries the product's numbers…
  await expect(rows.nth(2).getByLabel('Net weight per piece for line 3')).toHaveValue('12.5')
  await expect(rows.nth(2).locator('td').nth(4)).toHaveText('7', 'stock came from the catalogue')
  await expect(rows.nth(2).locator('td').nth(8)).not.toHaveText(
    '₹0.00',
    'the row priced itself from the picked product',
  )

  // …and rows 1 and 2 are untouched by the whole exchange.
  await expect(rows.nth(0).locator('td').nth(4)).toHaveText('—')
  await expect(rows.nth(1).locator('td').nth(4)).toHaveText('—')
})

test('focusing a different row searches it independently without disturbing the picked row', async ({ page }) => {
  await page.setContent(
    '<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div></body></html>',
  )
  await page.addScriptTag({ content: await harnessBundle() })
  await expect(page.getByRole('heading', { name: 'New Sales Invoice' })).toBeVisible()

  const addLine = page.getByRole('button', { name: 'Add line' })
  await addLine.click()
  await addLine.click()
  const rows = page.locator('tbody tr')
  const searchInputs = page.getByLabel('Search products')

  // Pick a product into row 3.
  await searchInputs.nth(2).fill('silver')
  await rows.nth(2).getByRole('button', { name: /Silver Antique Casket/ }).click()
  await expect(searchInputs.nth(2)).toHaveValue('Silver Antique Casket (OL-SLV-002)')

  // Now search from row 1: row 1 opens, row 3 stays picked and list-free.
  await searchInputs.nth(0).fill('zebra')
  await expect(rows.nth(0).getByRole('button', { name: /Zebra Charm/ })).toBeVisible()
  await expect(rows.nth(2).locator('div.max-h-32')).toHaveCount(0)
  await expect(searchInputs.nth(2)).toHaveValue('Silver Antique Casket (OL-SLV-002)', 'the picked row survives')

  // Escape closes row 1's list without clearing the picked row 3.
  await searchInputs.nth(0).press('Escape')
  await expect(rows.nth(0).locator('div.max-h-32')).toHaveCount(0)
  await expect(searchInputs.nth(2)).toHaveValue('Silver Antique Casket (OL-SLV-002)')
})
