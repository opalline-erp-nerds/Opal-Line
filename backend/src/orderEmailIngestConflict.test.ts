import assert from 'node:assert/strict'
import test from 'node:test'
import { eq } from 'drizzle-orm'

// [P2-9] `mergeOrderData` ended with `onConflictDoNothing()` followed by an
// unconditional `created: true`. When the insert lost the race (the webhook
// had just created the same order) nothing was written, and the ingest still
// reported a creation — so `scanned: 1, created: 1` lied about work that
// never happened.
//
// The conflict is made deterministic here by pinning `Date.now`: the insert's
// primary key is `email-<orderNumber>-<now>`, so a pre-seeded row with that
// exact id (under a DIFFERENT shopifyId, so the lookup above the insert does
// not see it) collides every time.
//
// Scratch-DB contract: skipped without DASHBOARD_TEST_DATABASE_URL; with
// DASHBOARD_TEST_CREATE=1 this file provisions the throwaway database itself.
// `opal_line` is never touched.

const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'
if (testUrl) process.env.DATABASE_URL = testUrl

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

function emailData(orderNumber: string) {
  return {
    orderNumber,
    customerName: 'Batch5 Customer',
    email: `batch5-${orderNumber}@test.local`,
    phone: '9876543210',
    billing: { name: 'Batch5 Customer', address1: '1 Main Road', city: 'Salem', phone: '9876543210' },
    shipping: null,
    total: 1500,
    items: [{ title: 'Batch5 Ring', sku: `B5-${orderNumber}`, quantity: 1, price: 1500 }],
    paymentMethod: 'Cash',
    date: '2026-12-19T10:00:00.000Z',
  }
}

test(
  'a conflicting email ingest reports created: false, not created: true',
  { skip },
  async () => {
    await ensureScratchReady()
    const { db, schema } = await import('./db/client')
    const { mergeOrderData } = await import('./orderEmailIngest')
    assert.ok(db, 'scratch database client did not initialize')

    const orderNumber = `99${Date.now().toString().slice(-8)}`
    const pinnedNow = 1_766_000_000_000
    const collidingId = `email-${orderNumber}-${pinnedNow}`

    // A row that already owns the primary key this ingest is about to write,
    // but under another order — so the SELECT above the insert misses it.
    await db.insert(schema.salesOrders).values({
      id: collidingId,
      shopifyId: '#SOMEONE-ELSE',
      internalId: 'SO-SOMEONE-ELSE',
      customer: 'Someone Else',
      status: 'imported',
      date: '2026-12-19T09:00:00.000Z',
    })

    const realNow = Date.now
    let result: { updated: boolean; created: boolean }
    try {
      Date.now = () => pinnedNow
      result = await mergeOrderData(emailData(orderNumber))
    } finally {
      Date.now = realNow
    }

    assert.equal(result.created, false, 'the insert was dropped by onConflictDoNothing — nothing was created')
    assert.equal(result.updated, false, 'and nothing was updated either: this ingest did no work')

    const inserted = await db
      .select({ id: schema.salesOrders.id })
      .from(schema.salesOrders)
      .where(eq(schema.salesOrders.id, collidingId))
      .limit(1)
    assert.equal(inserted.length, 1, 'the pre-existing row is untouched')

    // Clean up: the customer the ingest created plus the probe row.
    await db.delete(schema.salesOrders).where(eq(schema.salesOrders.shopifyId, '#SOMEONE-ELSE'))
    await db
      .delete(schema.customers)
      .where(eq(schema.customers.id, `email-cust-${orderNumber}-${pinnedNow}`))
  },
)

test(
  'a genuinely new order still reports created: true',
  { skip },
  async () => {
    await ensureScratchReady()
    const { db, schema } = await import('./db/client')
    const { mergeOrderData } = await import('./orderEmailIngest')
    assert.ok(db, 'scratch database client did not initialize')

    const orderNumber = `98${Date.now().toString().slice(-8)}`
    const result = await mergeOrderData(emailData(orderNumber))

    assert.equal(result.created, true, 'a first-time ingest really does create the row')
    assert.equal(result.updated, false)

    const rows = await db
      .select({ id: schema.salesOrders.id })
      .from(schema.salesOrders)
      .where(eq(schema.salesOrders.shopifyId, `#${orderNumber}`))
      .limit(1)
    assert.equal(rows.length, 1, 'the order exists')

    // A second ingest of the same order finds it and never claims a creation.
    const second = await mergeOrderData(emailData(orderNumber))
    assert.equal(second.created, false, 'a duplicate ingest is not a creation')
    assert.equal(second.updated, false, 'there was nothing new to merge')

    await db.delete(schema.salesOrders).where(eq(schema.salesOrders.shopifyId, `#${orderNumber}`))
    await db.delete(schema.customers).where(eq(schema.customers.email, `batch5-${orderNumber}@test.local`))
  },
)
