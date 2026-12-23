import assert from 'node:assert/strict'
import test from 'node:test'

// Mailbox PII recovery (P1-11): the parsed email/phone arrives in whatever
// casing and format the message used, while the ERP row may already exist with
// another casing ("Asha@Example.COM") or a country-coded phone
// ("+91 98765 43210" vs "9876543210"). An exact comparison created a SECOND
// customer row for one person — this pins the normalised match.
//
// Same scratch-DB contract as shopifyStatus.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, with DASHBOARD_TEST_CREATE=1 provisioning the
// throwaway database.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim() ?? ''
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'

async function ready(): Promise<void> {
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
  'mailbox recovery matches case-insensitively and never duplicates a customer',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const { eq, like } = await import('drizzle-orm')
    const { ensureCustomerFromEmail } = await import('./orderEmailIngest')

    const marker = `mail-${Date.now()}`
    const emailRowId = `${marker}-email`
    const phoneRowId = `${marker}-phone`
    const uniqueEmail = `Asha.${marker}@Example.COM`
    const uniqueEmailLower = uniqueEmail.toLowerCase()
    const newEmail = `new.person.${marker}@example.com`

    const emailPayload = (over: Record<string, unknown> = {}) =>
      ({
        orderNumber: `${marker}-1`,
        customerName: 'Asha Verma',
        email: uniqueEmailLower,
        phone: '',
        billing: null,
        shipping: null,
        total: 100,
        ...over,
      }) as Parameters<typeof ensureCustomerFromEmail>[0]

    try {
      // 1. An existing customer stored with a DIFFERENT email casing.
      await db.insert(s.customers).values({
        id: emailRowId,
        name: 'Asha Verma',
        email: uniqueEmail,
        city: 'Salem',
        status: 'active',
      })
      await ensureCustomerFromEmail(emailPayload())
      // The row keeps its identity (same id) and gains the normalised email —
      // the point is that NO second row appeared.
      const emailRows = await db
        .select()
        .from(s.customers)
        .where(eq(s.customers.email, uniqueEmailLower))
      assert.equal(emailRows.length, 1, 'the case-variant email matched the existing row — no duplicate')
      assert.equal(emailRows[0]!.id, emailRowId, 'the ORIGINAL row was updated')

      // 2. An existing customer stored with a country-coded phone.
      const raviName = `Ravi Kumar ${marker}`
      await db.insert(s.customers).values({
        id: phoneRowId,
        name: raviName,
        phone: '+91 98765 43210',
        status: 'active',
      })
      await ensureCustomerFromEmail({
        orderNumber: `${marker}-2`,
        customerName: raviName,
        email: '',
        phone: '98765 43210',
        billing: null,
        shipping: null,
        total: 100,
      } as Parameters<typeof ensureCustomerFromEmail>[0])
      const ravi = await db
        .select()
        .from(s.customers)
        .where(like(s.customers.name, `${raviName}%`))
      assert.equal(ravi.length, 1, 'the national number matched the country-coded row — no duplicate')
      assert.equal(ravi[0]!.id, phoneRowId, 'and it matched the ORIGINAL row')
      assert.equal(ravi[0]!.phone, '98765 43210', 'the incoming format was stored on that same row')

      // 3. A genuinely new customer still gets its own row.
      await ensureCustomerFromEmail({
        orderNumber: `${marker}-3`,
        customerName: 'New Person',
        email: newEmail,
        phone: '',
        billing: null,
        shipping: null,
        total: 100,
      } as Parameters<typeof ensureCustomerFromEmail>[0])
      const created = await db
        .select()
        .from(s.customers)
        .where(eq(s.customers.email, newEmail))
      assert.equal(created.length, 1, 'an unknown identity is still created')
    } finally {
      await db.delete(s.customers).where(eq(s.customers.id, emailRowId)).catch(() => undefined)
      await db.delete(s.customers).where(eq(s.customers.id, phoneRowId)).catch(() => undefined)
      await db.delete(s.customers).where(eq(s.customers.email, newEmail)).catch(() => undefined)
    }
  },
)
