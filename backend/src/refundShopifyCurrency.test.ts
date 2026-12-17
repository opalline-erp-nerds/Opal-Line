import assert from 'node:assert/strict'
import test from 'node:test'
import { inArray } from 'drizzle-orm'

// Cross-currency refund parity (P0-2): a refund can arrive in the customer's
// presentment currency (a USD refund of an INR order, or a CAD refund on a
// USD order), while `reconcileOrderPaymentAfterRefund` compares refunds
// against `sales_orders.value` and `postRefundJournal` posts into the shop
// currency ledger. BOTH must normalise first — a raw presentment figure must
// never flip an order to `refunded` or reach the GL.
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
  'refunds are reconciled and journalised in the order shop currency, never raw presentment',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const { eq } = await import('drizzle-orm')
    const { reconcileOrderPaymentAfterRefund } = await import('./returns')
    const { postRefundJournal } = await import('./accounting/postings')
    const { resetCurrencyRateCache } = await import('./shopifyMoney')

    const marker = `fx-${Date.now()}`
    const orderId = `${marker}-order`
    const orderRef = '#FC-TEST-1'
    const refundIds = [`${marker}-usd-a`, `${marker}-jpy`, `${marker}-usd-b`]

    // The seeded currencies table (bootstrap) carries INR = 1 and USD = 83,
    // i.e. "INR per 1 unit". Reset the cache so the rates are read fresh.
    resetCurrencyRateCache()

    try {
      // An INR order worth ₹8,300 (the shop-currency figure order.value holds).
      await db.insert(s.salesOrders).values({
        id: orderId,
        shopifyId: orderRef,
        customer: 'FX Fixture',
        value: 8300,
        payment: 'paid',
        status: 'imported',
        currency: 'INR',
        date: '2026-12-01T00:00:00.000Z',
      })
      const refund = (id: string, amount: number, currency: string) => ({
        id,
        number: id.toUpperCase().slice(0, 40),
        shopifyRefundId: id,
        shopifyOrder: orderRef,
        orderId,
        source: 'shopify',
        status: 'completed',
        requestedAmount: amount,
        amount,
        refundedAmount: amount,
        currency,
        createdAt: '2026-12-02T00:00:00.000Z',
        processedAt: '2026-12-02T00:00:00.000Z',
      })

      // 1. A USD refund of an INR order: 50 USD × 83 = ₹4,150 — partial.
      await db.insert(s.refunds).values(refund(refundIds[0]!, 50, 'USD'))
      const partial = await reconcileOrderPaymentAfterRefund(orderRef)
      assert.equal(partial.refunded, 4150, 'the USD refund is converted to INR before it is summed')
      assert.equal(partial.payment, 'paid', 'a partial refund leaves the payment state alone')

      // 2. A refund in a currency with NO rate must be EXCLUDED — 99,999 JPY
      //    must never be summed against an INR order value.
      await db.insert(s.refunds).values(refund(refundIds[1]!, 99999, 'JPY'))
      const withUnconvertible = await reconcileOrderPaymentAfterRefund(orderRef)
      assert.equal(withUnconvertible.refunded, 4150, 'the unconvertible refund is not added raw')
      assert.equal(withUnconvertible.payment, 'paid', 'an unconvertible refund cannot flip the order')

      // 3. A second USD refund completes the order: 4,150 + 4,150 = ₹8,300.
      await db.insert(s.refunds).values(refund(refundIds[2]!, 50, 'USD'))
      const full = await reconcileOrderPaymentAfterRefund(orderRef)
      assert.equal(full.refunded, 8300, 'converted refunds cover the INR order value')
      assert.equal(full.payment, 'refunded', 'only then does the order read as refunded')

      // 4. The GL entry carries the INR figure, not the USD one.
      const posted = await postRefundJournal(refundIds[0]!)
      assert.ok(posted, 'the convertible refund produces a journal entry')
      const [entry] = await db
        .select()
        .from(s.journalEntries)
        .where(eq(s.journalEntries.referenceId, refundIds[0]!))
        .limit(1)
      assert.ok(entry, 'the journal entry is stored against the refund')
      const lines = await db
        .select()
        .from(s.journalEntryLines)
        .where(eq(s.journalEntryLines.journalEntryId, entry.id))
      const debit = lines.reduce((sum, line) => sum + Number(line.debit ?? 0), 0)
      const credit = lines.reduce((sum, line) => sum + Number(line.credit ?? 0), 0)
      assert.equal(Math.round(debit * 100) / 100, 4150, 'debits are posted in shop-currency INR')
      assert.equal(Math.round(credit * 100) / 100, 4150, 'credits are posted in shop-currency INR')

      // 5. The unconvertible refund never reaches the ledger.
      const skipped = await postRefundJournal(refundIds[1]!)
      assert.equal(skipped, null, 'no rate → no journal (never a raw JPY figure)')
      const [jpyEntry] = await db
        .select()
        .from(s.journalEntries)
        .where(eq(s.journalEntries.referenceId, refundIds[1]!))
        .limit(1)
      assert.equal(jpyEntry, undefined, 'nothing was written for the unconvertible refund')
    } finally {
      const entries = await db
        .select({ id: s.journalEntries.id })
        .from(s.journalEntries)
        .where(eq(s.journalEntries.referenceId, refundIds[0]!))
      for (const entry of entries) {
        await db.delete(s.journalEntryLines).where(eq(s.journalEntryLines.journalEntryId, entry.id))
        await db.delete(s.journalEntries).where(eq(s.journalEntries.id, entry.id))
      }
      await db.delete(s.refunds).where(inArray(s.refunds.id, refundIds))
      await db.delete(s.salesOrders).where(eq(s.salesOrders.id, orderId))
    }
  },
)
