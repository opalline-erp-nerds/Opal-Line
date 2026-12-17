import assert from 'node:assert/strict'
import test from 'node:test'

// An imported order line that no ERP product/variant matches used to be
// skipped in silence: no stock deduction, no log, no error — the order simply
// drifted. The import must now (a) still succeed, (b) deduct the stock it CAN
// map, and (c) record a warning in `sync_logs` (and the in-memory log) naming
// the order, the line title and the raw SKU/variant id. A line with a SKU but
// no title must survive too, renamed after its SKU instead of being dropped.
//
// Same scratch-DB contract as shopifyStatus.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, with DASHBOARD_TEST_CREATE=1 provisioning the
// throwaway database. The Shopify Admin API is an in-memory mock — no
// credentials, no network, no real store.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim() ?? ''
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'
const MOCK_HOST = 'mock-order-warnings.myshopify.com'

async function ready(): Promise<void> {
  // Set BEFORE any src/ module is imported — db/client reads DATABASE_URL at
  // import time, and this must never be the developer's real database.
  process.env.DATABASE_URL = testUrl
  if (!shouldProvision) return
  const pool = (await import('postgres')).default
  const admin = pool(testUrl.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), { max: 1 })
  try {
    const dbName = testUrl.match(/\/([^/?]+)(?:[?#]|$)/)?.[1] as string
    const [present] = await admin.unsafe('select 1 from pg_database where datname = $1', [dbName])
    if (!present) await admin.unsafe(`create database "${dbName.replace(/"/g, '""')}"`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  const { bootstrapDatabase } = await import('./db/bootstrap')
  await bootstrapDatabase()
}

const ORDER_REF = '#77001'
const KNOWN_SKU = 'WARN-TEST-S'
const UNKNOWN_SKU = 'NOT-IN-ERP-999'
const TITLELESS_SKU = 'TITLELESS-777'

function orderFixture() {
  return {
    id: 777001,
    name: ORDER_REF,
    admin_graphql_api_id: 'gid://shopify/Order/777001',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-02T10:00:00.000Z',
    financial_status: 'paid',
    fulfillment_status: null,
    total_price: '768.00',
    currency: 'INR',
    presentment_currency: 'INR',
    total_discounts: '0.00',
    tags: '',
    email: 'warning-buyer@example.com',
    customer: { id: 666001, first_name: 'Warning', last_name: 'Buyer', email: 'warning-buyer@example.com' },
    line_items: [
      { id: 1, title: 'Known Ring', sku: KNOWN_SKU, quantity: 1, price: '618.00', fulfillable_quantity: 1, variant_id: 444001 },
      { id: 2, title: 'Ghost Product', sku: UNKNOWN_SKU, quantity: 2, price: '100.00', fulfillable_quantity: 2, variant_id: 444002 },
      // No title at all — must survive with its SKU as the title.
      { id: 3, title: '', sku: TITLELESS_SKU, quantity: 1, price: '50.00', fulfillable_quantity: 1, variant_id: 444003 },
    ],
  }
}

test(
  'an unmapped-SKU order line records a warning instead of failing silently',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    // BEFORE anything imports config/db: db/client (via bootstrap) loads
    // dotenv, and config.ts freezes the store domain at import time.
    process.env.DATABASE_URL = testUrl
    process.env.SHOPIFY_STORE_URL = `https://${MOCK_HOST}`
    process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_mock_order_warnings'
    process.env.SHOPIFY_API_VERSION = '2026-10'
    await ready()

    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const shopify = await import('./shopify')
    const { eq } = await import('drizzle-orm')

    const marker = `warn-${Date.now()}`
    const productId = `${marker}-product`
    const variantId = `${marker}-variant`
    const orderId = `shopify-777001`
    const shopifyId = ORDER_REF

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname !== MOCK_HOST) {
        throw new Error(`mock Shopify fetch: unexpected host "${url.hostname}" (network access in tests is forbidden)`)
      }
      const resource = url.pathname.match(/^\/admin\/api\/[^/]+\/(.+)\.json$/)?.[1]
      if (resource === 'orders') {
        return new Response(JSON.stringify({ orders: [orderFixture()] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (resource === 'customers') {
        // Customer stats are a bonus; an empty answer keeps the run simple.
        return new Response(JSON.stringify({ customers: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`mock: unexpected Shopify call ${url.pathname}`)
    }) as typeof globalThis.fetch

    try {
      await db.insert(s.products).values({
        id: productId,
        name: 'Warning Fixture Ring',
        sku: KNOWN_SKU,
        category: 'Rings',
        collection: 'Rings',
        gst: 3,
        stock: 5,
        shopifyStatus: 'not-listed',
        status: 'active',
        trackInventory: true,
        chargeOnTax: true,
        sellingPrice: 618,
        createdAt: '2026-12-01',
      })
      await db.insert(s.productVariants).values({
        id: variantId,
        productId,
        title: 'S',
        optionValues: ['S'],
        sku: KNOWN_SKU,
        sellingPrice: 618,
        stock: 5,
        status: 'active',
      })

      const result = await shopify.importShopifyOrders()
      assert.equal(result.ok, true, `import must succeed: ${result.errors.join('; ')}`)
      assert.equal(result.imported, 1, 'the fixture order is imported')

      // 1. The order row keeps ALL three lines; the title-less one is renamed
      //    after its SKU instead of being dropped.
      const [row] = await db.select().from(s.salesOrders).where(eq(s.salesOrders.id, orderId))
      assert.ok(row, 'the order row exists')
      const storedLines = (row.lineItems ?? []) as Array<{ title: string; sku: string }>
      assert.equal(storedLines.length, 3, 'no line is silently dropped')
      assert.equal(storedLines.find((li) => li.sku === TITLELESS_SKU)?.title, TITLELESS_SKU, 'a blank title falls back to the SKU')

      // 2. The unmapped line is recorded in sync_logs with order, SKU and
      //    variant id — visible in Shopify → Sync Logs.
      const logs = await db.select().from(s.syncLogs).where(eq(s.syncLogs.shopifyId, shopifyId))
      const unmapped = logs.find((log) => log.action === 'Order Import (unmapped SKU)')
      assert.ok(unmapped, `an unmapped-SKU warning is persisted: ${logs.map((l) => l.action).join(' | ')}`)
      assert.equal(unmapped.status, 'skipped')
      assert.match(String(unmapped.error), /#77001/, 'the order number is in the message')
      assert.match(String(unmapped.error), /Ghost Product/, 'the line title is in the message')
      assert.match(String(unmapped.error), new RegExp(UNKNOWN_SKU), 'the raw SKU is in the message')
      assert.match(String(unmapped.error), /444002/, 'the raw Shopify variant id is in the message')
      assert.match(String(unmapped.error), /stock was NOT deducted/, 'the consequence is stated')

      const untitled = logs.find((log) => log.action === 'Order Import (line without title)')
      assert.ok(untitled, 'the title-less line is reported too')
      assert.match(String(untitled.error), new RegExp(TITLELESS_SKU))

      // 3. The in-memory log the dashboard reads carries the same warning.
      assert.ok(
        shopify.store.logs.some((log) => String(log.message ?? '').includes(UNKNOWN_SKU)),
        'the in-memory sync log also carries the warning',
      )

      // 4. The line we COULD map still deducts its stock — one warning must
      //    not disable the rest of the order's stock movement.
      const [productAfter] = await db.select().from(s.products).where(eq(s.products.id, productId))
      assert.equal(Number(productAfter.stock), 4, 'the known SKU deducted exactly its quantity')
    } finally {
      globalThis.fetch = originalFetch
      await db.delete(s.syncLogs).where(eq(s.syncLogs.shopifyId, shopifyId))
      await db.delete(s.salesOrders).where(eq(s.salesOrders.id, orderId))
      await db.delete(s.stockMovements).where(eq(s.stockMovements.refId, shopifyId)).catch(() => undefined)
      await db.delete(s.stockLevels).where(eq(s.stockLevels.productId, productId)).catch(() => undefined)
      await db.delete(s.productVariants).where(eq(s.productVariants.productId, productId))
      await db.delete(s.customers).where(eq(s.customers.shopifyId, '666001')).catch(() => undefined)
      await db.delete(s.products).where(eq(s.products.id, productId))
    }
  },
)
