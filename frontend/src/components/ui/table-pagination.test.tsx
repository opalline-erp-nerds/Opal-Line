import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { TablePagination } from './table-pagination'
import { slicePage } from '../../lib/pagination'

// [P2-2] Pagination: the Shopify tables (Orders / Products / Customers,
// Inventory, Price) and Sync Logs used to mount their whole result set. These
// pins cover the windowing maths and the controls themselves, plus the wiring
// in each page that consumes it.

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i)
}

test('slicePage windows the list and reports the visible range', () => {
  const items = range(130)

  const first = slicePage(items, 1, 25)
  assert.equal(first.rows.length, 25)
  assert.equal(first.from, 1)
  assert.equal(first.to, 25)
  assert.equal(first.pageCount, 6)
  assert.equal(first.page, 1)
  assert.deepEqual(first.rows.slice(0, 3), [0, 1, 2])

  const last = slicePage(items, 6, 25)
  assert.equal(last.rows.length, 5, 'the final page holds the remainder')
  assert.equal(last.from, 126)
  assert.equal(last.to, 130)
  assert.equal(last.page, 6)

  const fifty = slicePage(items, 2, 50)
  assert.equal(fifty.from, 51)
  assert.equal(fifty.to, 100)
  assert.equal(fifty.rows.length, 50)
})

test('slicePage clamps an out-of-range page instead of showing an empty table', () => {
  const items = range(30)
  assert.equal(slicePage(items, 99, 25).page, 2, 'falls back to the last page that exists')
  assert.equal(slicePage(items, 0, 25).page, 1, 'page 0 is not a page')
  assert.equal(slicePage(items, -5, 25).page, 1)
  assert.equal(slicePage(items, Number.NaN, 25).page, 1)
})

test('slicePage survives empty lists and nonsense page sizes', () => {
  const empty = slicePage([], 3, 25)
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.from, 0)
  assert.equal(empty.to, 0)
  assert.equal(empty.page, 1)
  assert.equal(empty.pageCount, 1, 'never "Page 1 of 0"')

  assert.equal(slicePage(range(10), 1, 0).rows.length, 1, 'a zero page size degrades to 1-per-page, never crashes')
  assert.equal(slicePage(range(10), 1, Number.NaN).rows.length, 1, 'NaN size degrades to 1-per-page')
  assert.equal(slicePage(range(10), 1, 4).pageCount, 3, 'the page count follows the chosen size')
})

test('TablePagination renders the range, 25/50/100 sizes and Previous/Next', () => {
  const html = renderToStaticMarkup(
    <TablePagination
      total={130}
      page={1}
      pageSize={25}
      pageCount={6}
      onPageChange={() => {}}
      onPageSizeChange={() => {}}
      label="records"
    />,
  )

  const plain = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  assert.match(plain, /Showing 1–25 of 130 records/, 'the visible range is stated')
  assert.match(plain, /Page 1 of 6/)

  assert.ok(html.includes('aria-label="records per page"'), 'the size picker is labelled')
  for (const size of ['25 / page', '50 / page', '100 / page']) {
    assert.ok(html.includes(`>${size}<`), `page size ${size} is offered`)
  }

  const previous = findButton(html, 'Previous records page')
  const next = findButton(html, 'Next records page')
  assert.ok(/\sdisabled(="")?(\s|>)/.test(previous), 'Previous is disabled on the first page')
  assert.ok(!/\sdisabled(="")?(\s|>)/.test(next), 'Next is available on the first page')
})

test('TablePagination disables Next on the last page', () => {
  const html = renderToStaticMarkup(
    <TablePagination
      total={130}
      page={6}
      pageSize={25}
      pageCount={6}
      onPageChange={() => {}}
      onPageSizeChange={() => {}}
      label="records"
    />,
  )
  const plain = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  assert.match(plain, /Showing 126–130 of 130 records/)
  assert.match(plain, /Page 6 of 6/)
  assert.ok(!/\sdisabled(="")?(\s|>)/.test(findButton(html, 'Previous records page')), 'Previous works from the last page')
  assert.ok(/\sdisabled(="")?(\s|>)/.test(findButton(html, 'Next records page')), 'there is no page 7')
})

/** The `<button …>` open tag carrying the given aria-label. */
function findButton(html: string, label: string): string {
  const found = (html.match(/<button[^>]*>/g) ?? []).find((b) => b.includes(`aria-label="${label}"`))
  assert.ok(found, `button "${label}" rendered`)
  return found
}

test('every Shopify table page wires the shared pagination in', () => {
  const pages: Array<[file: string, needle: string]> = [
    ['../shopify/sync-page.tsx', '<TablePagination'],
    ['../../pages/ShopifyPrice.tsx', '<TablePagination'],
    ['../../pages/ShopifySyncLogs.tsx', '<TablePagination'],
  ]
  for (const [file, needle] of pages) {
    const source = read(file)
    assert.ok(source.includes(needle), `${file} renders the shared page controls`)
    assert.ok(source.includes('slicePage('), `${file} windows its rows through slicePage`)
    assert.ok(!/data=\{filtered\}/.test(source), `${file} must not mount the whole filtered set at once`)
  }

  // ShopifyInventory goes through the shared sync page, so it inherits the
  // controls from sync-page.tsx rather than re-implementing them.
  const inventory = read('../../pages/ShopifyInventory.tsx')
  assert.ok(inventory.includes('<ShopifySyncPage'), 'Inventory renders the shared sync page')

  // The sync page backs Orders, Products and Customers.
  for (const resource of ['orders', 'products', 'customers', 'inventory']) {
    const source = read(`../../pages/Shopify${resource.charAt(0).toUpperCase()}${resource.slice(1)}.tsx`)
    assert.ok(source.includes(`resource="${resource}"`), `${resource} uses the shared sync page`)
  }
  const syncPage = read('../shopify/sync-page.tsx')
  assert.ok(syncPage.includes('paged.rows'), 'the sync table renders one window')
})
