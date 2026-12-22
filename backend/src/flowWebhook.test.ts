import assert from 'node:assert/strict'
import test from 'node:test'

// Shopify Flow webhook replay idempotency (P1-4).
//
// The Flow handler used to insert `C-flow-${Date.now()}` after an email/phone
// lookup only — a retried delivery (Shopify retries non-2xx answers) or a
// payload that carries just a name created a duplicate customer every time.
// `upsertFlowCustomer` now keys the row on identity (email → phone → name)
// with a DETERMINISTIC id, so the second delivery is a no-op even if the
// lookup raced. Delivery-level dedupe is `rejectReplayedWebhook`
// (webhooks.test.ts); this file pins the row-level behaviour.
//
// Same scratch-DB contract as shopifyStatus.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, with DASHBOARD_TEST_CREATE=1 provisioning the
// throwaway database. Never the installed shop's data.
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
  'a replayed Flow webhook never inserts a second customer row',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const { eq } = await import('drizzle-orm')
    const { flowCustomerId, flowCustomerKey, upsertFlowCustomer } = await import('./flowWebhook')

    const marker = `flow-${Date.now()}`
    const email = `${marker}@example.com`
    const name = 'Asha Verma'
    const inserted: string[] = []

    // Pre-clean: fixed display names must not collide with a previous run's
    // leftovers in this shared scratch database.
    await db.delete(s.customers).where(eq(s.customers.name, name))
    await db.delete(s.customers).where(eq(s.customers.name, 'Ravi Kumar')).catch(() => undefined)

    try {
      // 1. Name-only payload (the case that used to duplicate): first delivery
      //    inserts, the replay finds the same row.
      const first = await upsertFlowCustomer({ name, city: 'Salem' })
      assert.ok(first, 'the name-only payload creates a customer')
      assert.equal(first.created, true)
      inserted.push(first.id)
      assert.ok(first.id.startsWith('C-flow-'), 'the id keeps its Flow prefix')
      assert.equal(first.id, flowCustomerId(flowCustomerKey({ name })!), 'the id is deterministic, not time-based')

      const replay = await upsertFlowCustomer({ name, city: 'Salem' })
      assert.deepEqual(replay, { id: first.id, created: false }, 'the replay updates instead of inserting')

      // Case/whitespace differences are the same person.
      const messy = await upsertFlowCustomer({ name: '  ASHA   VERMA ' })
      assert.deepEqual(messy, { id: first.id, created: false }, 'identity is normalised')

      const byName = await db.select().from(s.customers).where(eq(s.customers.name, name))
      assert.equal(byName.length, 1, 'exactly one row after three deliveries')

      // 2. An email-identified payload lands on the same row when the email
      //    arrives later (identity order: email wins, name still matches).
      const withEmail = await upsertFlowCustomer({ name, email })
      assert.deepEqual(withEmail, { id: first.id, created: false }, 'the email attaches to the existing row')
      const afterEmail = await db.select().from(s.customers).where(eq(s.customers.name, name))
      assert.equal(afterEmail.length, 1, 'still one row')
      assert.equal(afterEmail[0]!.email, email, 'the row gained the email')

      // 3. A genuinely different person gets their own row, under their own
      //    deterministic id — and their replay also collapses.
      const other = await upsertFlowCustomer({ name: 'Ravi Kumar', email })
      // Same email → same identity, so it must NOT create a second row.
      assert.deepEqual(other, { id: first.id, created: false }, 'email identity outranks a different name')

      const fresh = await upsertFlowCustomer({ name: 'Ravi Kumar', email: `${marker}-ravi@example.com` })
      assert.ok(fresh)
      assert.equal(fresh.created, true)
      inserted.push(fresh.id)
      const freshReplay = await upsertFlowCustomer({ name: 'Ravi Kumar', email: `${marker}-ravi@example.com` })
      assert.deepEqual(freshReplay, { id: fresh.id, created: false })

      const total = await db.select().from(s.customers).where(eq(s.customers.email, email))
      assert.equal(total.length, 1, 'one row per identity, however many deliveries arrive')

      // 4. Nothing to write → null (the old code inserted nothing either when
      //    there was no name; keep that contract explicit).
      assert.equal(await upsertFlowCustomer({}), null, 'an empty payload never creates a row')
    } finally {
      for (const id of inserted) {
        await db.delete(s.customers).where(eq(s.customers.id, id)).catch(() => undefined)
      }
      // Also clear anything the email/name identity attached to the first row.
      await db.delete(s.customers).where(eq(s.customers.email, email)).catch(() => undefined)
      await db.delete(s.customers).where(eq(s.customers.name, name)).catch(() => undefined)
    }
  },
)
