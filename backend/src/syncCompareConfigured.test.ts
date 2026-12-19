import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'

// Shopify Batch 5 — /shopify/compare used to answer "Not Connected" for a
// perfectly configured store.
//
// Two separate mistakes produced it:
//   * compareProductsWithShopify() only ever wrote `configured` on the
//     unconfigured path, so a configured run returned `undefined`;
//   * the route tested `!result.configured`, so `undefined` short-circuited
//     into the empty "not connected" payload and dropped the real rows.
//
// This file pins the fixed contract end to end: a configured run reports
// `configured: true` (even when the fetch itself failed), keeps its real
// comparison rows, and only a store with no credentials answers
// `configured: false`.
//
// Scratch-DB contract (same as stockTransfers.test.ts): the first test is
// skipped without DASHBOARD_TEST_DATABASE_URL, and with DASHBOARD_TEST_CREATE=1
// this file provisions the throwaway database itself. The Shopify credentials
// below are FAKE and the live catalog fetch is replaced by the `sync` test
// seam, so no test here can ever reach the Shopify API. `opal_line` is never
// touched.

// Fake credentials BEFORE anything can import config: dotenv never overrides an
// already-set variable, so backend/.env can never make this suite "configured"
// against a real store.
process.env.SHOPIFY_STORE_URL = 'https://opal-line-batch5-test.myshopify.com'
process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_batch5_not_a_real_token'

const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'
if (testUrl) process.env.DATABASE_URL = testUrl

/** Make the configured scratch database real (create + bootstrap), once. */
let provisioning: Promise<void> | null = null
function ensureScratchReady(): Promise<void> {
  provisioning ??= (async () => {
    if (!shouldProvision) return
    const pool = (await import('postgres')).default
    const admin = pool(testUrl!.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), { max: 1 })
    try {
      const dbName = (testUrl as string).match(/\/([^/?]+)(?:[?#]|$)/)?.[1] as string
      const [present] = await admin.unsafe('select 1 from pg_database where datname = $1', [dbName])
      if (!present) await admin.unsafe(`create database "${dbName.replace(/"/g, '""')}"`)
    } finally {
      await admin.end({ timeout: 5 })
    }
    process.env.DATABASE_URL = testUrl
    const { bootstrapDatabase } = await import('./db/bootstrap')
    await bootstrapDatabase()
  })()
  return provisioning
}

const skip = testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set'

test(
  'a configured compare run reports configured: true and keeps the real rows',
  { skip },
  async () => {
    await ensureScratchReady()
    const { db, schema } = await import('./db/client')
    const { store } = await import('./shopify')
    assert.ok(db, 'scratch database client did not initialize')

    const marker = `batch5-compare-${Date.now()}`
    const localId = `${marker}-local`
    const sku = `${marker}-SKU`
    await db.insert(schema.products).values({
      id: localId,
      name: 'Batch5 Compare Ring',
      sku,
      category: 'Tests',
      sellingPrice: 950,
      stock: 5,
    })

    const previousProducts = store.products
    store.products = [
      {
        id: 990_051,
        gid: 'gid://shopify/Product/990051',
        title: 'Batch5 Compare Ring (Shopify)',
        handle: 'batch5-compare-ring',
        vendor: 'Opal Line',
        productType: 'Ring',
        description: '',
        collection: 'Tests',
        chargeOnTax: true,
        status: 'active',
        sku,
        barcode: null,
        price: '1000',
        compareAtPrice: null,
        image: null,
        images: [],
        inventoryQuantity: 7,
        inventoryItemId: 440051,
        variantId: 550051,
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ]

    try {
      const { compareProductsWithShopify, compareRouteBody } = await import('./syncCompare')
      // The live catalog fetch is stubbed: this test proves the COMPARISON and
      // the `configured` flag, not Shopify's availability.
      const result = await compareProductsWithShopify({ sync: async () => {} })

      assert.equal(result.configured, true, 'a configured store must never read as unconfigured')
      assert.equal(result.ok, true, `compare should succeed: ${result.error ?? ''}`)
      assert.equal(result.error, undefined)

      const row = result.rows.find((r) => r.sku === sku)
      assert.ok(row, `the local product must appear in the comparison rows (${result.rows.length} rows)`)
      assert.equal(row.localPrice, 950, 'the local price survives the round trip')
      assert.equal(row.shopifyPrice, 1000, 'the Shopify price is matched by SKU')
      assert.equal(row.priceDelta, 50, 'a real delta is computed, not blanked')
      assert.equal(row.localStock, 5)
      assert.equal(row.shopifyStock, 7)
      assert.equal(row.stockDelta, 2, 'the stock delta is computed too')
      assert.equal(row.state, 'both-diff', 'the row keeps its comparison state')

      // …and the route body ships exactly that payload, rows included.
      const body = compareRouteBody(result)
      assert.equal(body.configured, true)
      assert.ok(body.rows === result.rows, 'the route body preserves the same rows array')

      // A configured run that FAILED is still configured: `ok: false` + the
      // reason, never the "Not Connected" empty payload.
      const failed = await compareProductsWithShopify({
        sync: async () => {
          throw new Error('catalog fetch unavailable')
        },
      })
      assert.equal(failed.configured, true, 'a failed fetch does not un-configure the store')
      assert.equal(failed.ok, false)
      assert.match(failed.error ?? '', /catalog fetch unavailable/)
      const failedBody = compareRouteBody(failed)
      assert.equal(failedBody.configured, true)
      assert.ok('error' in failedBody && failedBody.error === 'catalog fetch unavailable')
    } finally {
      store.products = previousProducts
      await db.delete(schema.products).where(eq(schema.products.id, localId))
    }
  },
)

test('only an unconfigured store gets the empty configured:false payload', async () => {
  const { compareRouteBody } = await import('./syncCompare')
  const unconfigured = { ok: true, rows: [], syncedAt: null, configured: false }
  assert.deepEqual(compareRouteBody(unconfigured), {
    ok: true,
    rows: [],
    syncedAt: null,
    configured: false,
  })
})

test('the compare route and its mapping never test `configured` for truthiness', () => {
  // Normalised to `\n` so the newline-bounded slice behaves the same on a
  // Windows CRLF checkout and on Linux CI.
  const route = readFileSync(join(__dirname, 'index.ts'), 'utf8').replace(/\r\n/g, '\n')
  const start = route.indexOf("app.get('/api/v1/shopify/products/compare'")
  assert.ok(start > 0, 'the compare route exists')
  const handler = route.slice(start, route.indexOf('\napp.', start + 10))
  assert.ok(handler.includes('compareRouteBody(result)'), 'the route delegates the body mapping')
  assert.ok(!handler.includes('!result.configured'), 'no falsy configured check anywhere in the route')

  const source = readFileSync(join(__dirname, 'syncCompare.ts'), 'utf8')
  assert.ok(source.includes('result.configured === false'), 'strict equality against false')
  assert.ok(!source.includes('if (!result.configured)'), 'never `if (!result.configured)`')
  assert.ok(source.includes('configured: true'), 'configured runs write an explicit true')
})
