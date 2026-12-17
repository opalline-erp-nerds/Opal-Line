import assert from 'node:assert/strict'
import test from 'node:test'
import { eq as eqId, inArray as eqIn } from 'drizzle-orm'

// The Shopify dashboard's status must come from the DATABASE, not from the
// process: a backend restart used to reset every counter to 0 and the log
// card to "No syncs yet" even though sync_logs held hundreds of rows.
//
// Same scratch-DB contract as inventoryConsistency.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, and with DASHBOARD_TEST_CREATE=1 the file
// provisions the configured throwaway database itself.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim() ?? ''
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'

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

test(
  'buildShopifyStatus reads counts, last-sync stamps and logs from the database',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const { buildShopifyStatus } = await import('./shopifyStatus')
    const shopify = await import('./shopify')
    const marker = `status-${Date.now()}`

    // Simulate a fresh process: the in-memory store is empty after a restart,
    // and the endpoint must not depend on it.
    shopify.store.orders.length = 0
    shopify.store.products.length = 0
    shopify.store.customers.length = 0
    shopify.store.inventory.length = 0
    shopify.store.price.length = 0
    shopify.store.logs.length = 0
    shopify.store.lastSync = {}

    const productId = `${marker}-product`
    const variantId = `${marker}-variant`
    const orderId = `${marker}-order`
    const customerId = `${marker}-customer`
    const locationId = `${marker}-loc`
    const jobPending = `${marker}-job-pending`
    const jobFailed = `${marker}-job-failed`
    const logIds = [`${marker}-log-1`, `${marker}-log-2`, `${marker}-log-3`]

    try {
      await db.insert(s.products).values({
        id: productId,
        name: 'Status Fixture Ring',
        sku: marker.toUpperCase(),
        category: 'Rings',
        collection: 'Rings',
        gst: 3,
        stock: 4,
        shopifyId: '9000000001',
        shopifyStatus: 'synced',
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
        sku: `${marker.toUpperCase()}-S`,
        sellingPrice: 618,
        stock: 4,
        status: 'active',
      })
      await db.insert(s.stockLevels).values({ productId, variantId, locationId, qty: 4 })
      await db.insert(s.salesOrders).values({
        id: orderId,
        shopifyId: `#${marker}`,
        customer: 'Status Fixture',
        value: 1000,
        payment: 'paid',
        status: 'imported',
        currency: 'INR',
        date: '2026-12-01T00:00:00.000Z',
      })
      await db.insert(s.customers).values({ id: customerId, name: 'Status Fixture', shopifyId: `C-${marker}` })
      await db.insert(s.shopifySyncJobs).values([
        { id: jobPending, idempotencyKey: `${marker}:pending`, kind: 'inventory', productId, status: 'pending' },
        { id: jobFailed, idempotencyKey: `${marker}:failed`, kind: 'price', productId, status: 'failed' },
      ])
      await db.insert(s.syncLogs).values([
        { id: logIds[0]!, entity: 'Order', shopifyId: `#${marker}`, direction: 'in', action: 'Imported', status: 'success', time: '2099-12-01T10:00:00.000Z' },
        { id: logIds[1]!, entity: 'Product', shopifyId: marker.toUpperCase(), direction: 'out', action: 'Price Update', status: 'skipped', time: '2099-12-02T10:00:00.000Z', error: 'over the price cap' },
        { id: logIds[2]!, entity: 'Order', shopifyId: `#${marker}-2`, direction: 'in', action: 'Imported', status: 'success', time: '2099-12-03T10:00:00.000Z' },
      ])

      const snapshot = await buildShopifyStatus()
      assert.ok(snapshot, 'a connected scratch database must produce a snapshot')

      // The counts are DB rows, not in-memory arrays (the store was emptied above).
      assert.equal(snapshot.totals.products >= 1, true, 'listed products are counted')
      assert.equal(snapshot.totals.variants >= 1, true, 'variants of listed products are counted')
      assert.equal(snapshot.totals.orders >= 1, true, 'orders with a shopify_id are counted')
      assert.equal(snapshot.totals.customers >= 1, true, 'customers with a shopify_id are counted')
      assert.equal(snapshot.totals.inventory >= 1, true, 'stock levels of listed products are counted')

      // Recent log card: real rows, newest first, with the action + error text.
      assert.equal(snapshot.logs.length >= 3, true, 'recent sync_logs rows are returned')
      assert.equal(snapshot.logs[0]!.id, logIds[2], 'newest first')
      assert.equal(snapshot.logs[0]!.resource, 'orders')
      const productLog = snapshot.logs.find((log) => log.id === logIds[1])
      assert.ok(productLog, 'the price log row is present')
      assert.equal(productLog.resource, 'products')
      assert.equal(productLog.status, 'skipped')
      assert.equal(productLog.action, 'Price Update')
      assert.equal(productLog.message, 'over the price cap')

      // Per-resource last-sync stamps survive the restart. (2099 fixtures are
      // deliberately far in the future: this scratch database is shared with
      // the rest of the suite, so the stamps must be unambiguously ours.)
      assert.match(String(snapshot.lastSync.orders), /2099-12-03/, 'orders use their newest row')
      assert.match(String(snapshot.lastSync.products), /2099-12-02/)
      assert.ok(snapshot.lastSyncAt, 'an overall last-sync timestamp is reported')

      // Durable outbound queue counters (>= because other suites may leave
      // jobs behind in the shared scratch database).
      assert.ok(snapshot.queue.pending >= 1, `pending jobs are counted: ${JSON.stringify(snapshot.queue)}`)
      assert.ok(snapshot.queue.failed >= 1, `failed jobs are counted: ${JSON.stringify(snapshot.queue)}`)
    } finally {
      await db.delete(s.syncLogs).where(eqIn(s.syncLogs.id, logIds))
      await db.delete(s.shopifySyncJobs).where(eqIn(s.shopifySyncJobs.id, [jobPending, jobFailed]))
      await db.delete(s.stockLevels).where(eqId(s.stockLevels.productId, productId))
      await db.delete(s.productVariants).where(eqId(s.productVariants.productId, productId))
      await db.delete(s.salesOrders).where(eqId(s.salesOrders.id, orderId))
      await db.delete(s.customers).where(eqId(s.customers.id, customerId))
      await db.delete(s.products).where(eqId(s.products.id, productId))
    }
  },
)
