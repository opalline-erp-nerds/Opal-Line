import assert from 'node:assert/strict'
import test from 'node:test'
import { inArray as inArrayId } from 'drizzle-orm'

// `POST /accounts/reconcile/shopify` — the hardened comparison
// (backend/src/accounting/shopifyReconcile.ts):
//   0.01 tolerance · shop-currency refund netting · split invoices summed ·
//   cancelled/zero-value invoices never flagged for a missing journal ·
//   the payments table checked alongside invoice journals.
//
// Same scratch-DB contract as shopifyStatus.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, with DASHBOARD_TEST_CREATE=1 provisioning the
// throwaway database. Never the installed shop's data.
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
  const { bootstrapDatabase } = await import('../db/bootstrap')
  await bootstrapDatabase()
}

test(
  'reconcileShopifyOrders: tolerance, refund netting, split invoices, journals and payments',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('../db/client')
    assert.ok(db, 'scratch database must be connected')
    const { reconcileShopifyOrders, SHOPIFY_RECONCILE_TOLERANCE } = await import('./shopifyReconcile')

    const marker = `rec-${Date.now()}`
    const ref = (suffix: string) => `#${marker}-${suffix}`
    const orderIds: string[] = []
    const invoiceIds: string[] = []
    const refundIds: string[] = []
    const paymentIds: string[] = []
    const journalIds: string[] = []

    const addOrder = async (suffix: string, value: number, currency = 'INR') => {
      const id = `${marker}-${suffix}`
      orderIds.push(id)
      await db.insert(s.salesOrders).values({
        id,
        shopifyId: ref(suffix),
        customer: 'Reconcile Fixture',
        value,
        currency,
        payment: 'paid',
        status: 'imported',
        date: '2026-12-05T00:00:00.000Z',
        items: 1,
      })
      return id
    }
    const addInvoice = async (suffix: string, grandTotal: number, status = 'issued', forOrder = suffix) => {
      const id = `${marker}-inv-${suffix}`
      invoiceIds.push(id)
      await db.insert(s.salesInvoices).values({
        id,
        number: `${marker}-INV-${suffix}`,
        // Split invoices belong to ONE order: the invoice key and the order
        // reference are separate (SPLIT-A/SPLIT-B both point at SPLIT).
        shopifyOrder: ref(forOrder),
        customer: 'Reconcile Fixture',
        grandTotal,
        status,
        date: '2026-12-05T00:00:00.000Z',
      })
      return id
    }
    const addJournal = async (id: string, referenceType: string) => {
      const journalId = `${marker}-jnl-${id}-${referenceType}`
      journalIds.push(journalId)
      await db.insert(s.journalEntries).values({
        id: journalId,
        entryNumber: journalId,
        date: '2026-12-05',
        referenceType,
        referenceId: id,
        source: 'erp',
      })
    }

    try {
      // 1. exact match + its invoice journal
      await addOrder('OK', 1000)
      await addInvoice('OK', 1000)
      await addJournal(`${marker}-inv-OK`, 'invoice')

      // 2. a 0.05 difference must be flagged (tolerance is 0.01, not 1)
      await addOrder('ODD', 1000)
      await addInvoice('ODD', 1000.05)
      await addJournal(`${marker}-inv-ODD`, 'invoice')

      // 3. split invoices: 600 + 400 must sum to the order (last-wins would
      //    compare only 400 and report a false mismatch)
      await addOrder('SPLIT', 1000)
      await addInvoice('SPLIT-A', 600, 'issued', 'SPLIT')
      await addInvoice('SPLIT-B', 400, 'issued', 'SPLIT')
      await addJournal(`${marker}-inv-SPLIT-A`, 'invoice')
      await addJournal(`${marker}-inv-SPLIT-B`, 'invoice')

      // 4. a cancelled invoice has its journal removed on purpose — never a
      //    false "missing journal"
      await addOrder('CANCEL', 1000)
      await addInvoice('CANCEL', 1000, 'cancelled')

      // 5. no invoice at all
      await addOrder('NOINV', 500)

      // 6. an invoice that SHOULD have a journal but does not
      await addOrder('NOJOUR', 1000)
      await addInvoice('NOJOUR', 1000)

      // 7. refunds: a completed USD refund netted into shop currency (seeded
      //    rate: USD = 83 INR) and a pending one excluded entirely
      await addOrder('REFUND', 8300)
      await addInvoice('REFUND', 8300)
      await addJournal(`${marker}-inv-REFUND`, 'invoice')
      refundIds.push(`${marker}-rf-done`, `${marker}-rf-pending`)
      await db.insert(s.refunds).values([
        {
          id: `${marker}-rf-done`,
          number: `${marker}-RF-DONE`,
          shopifyOrder: ref('REFUND'),
          source: 'shopify',
          status: 'completed',
          amount: 50,
          refundedAmount: 50,
          currency: 'USD',
          processedAt: '2026-12-06T00:00:00.000Z',
        },
        {
          id: `${marker}-rf-pending`,
          number: `${marker}-RF-PENDING`,
          shopifyOrder: ref('REFUND'),
          source: 'shopify',
          status: 'pending',
          amount: 999,
          refundedAmount: 0,
          currency: 'USD',
          processedAt: '2026-12-06T00:00:00.000Z',
        },
      ])

      // 8. a refund for an order outside this reconcile (completed → counted as
      //    unmatched; a pending one for a ghost order is not)
      refundIds.push(`${marker}-rf-ghost`, `${marker}-rf-ghost-pending`)
      await db.insert(s.refunds).values([
        {
          id: `${marker}-rf-ghost`,
          number: `${marker}-RF-GHOST`,
          shopifyOrder: ref('GHOST'),
          source: 'shopify',
          status: 'completed',
          amount: 10,
          refundedAmount: 10,
          currency: 'INR',
          processedAt: '2026-12-06T00:00:00.000Z',
        },
        {
          id: `${marker}-rf-ghost-pending`,
          number: `${marker}-RF-GHOST-P`,
          shopifyOrder: ref('GHOST-PENDING'),
          source: 'shopify',
          status: 'pending',
          amount: 10,
          refundedAmount: 0,
          currency: 'INR',
          processedAt: '2026-12-06T00:00:00.000Z',
        },
      ])

      // 9. payments: one without its payment journal, one with it
      paymentIds.push(`${marker}-pay-a`, `${marker}-pay-b`)
      await db.insert(s.payments).values([
        { id: `${marker}-pay-a`, invoice: `${marker}-INV-OK`, amount: 1000, method: 'upi' },
        { id: `${marker}-pay-b`, invoice: `${marker}-INV-ODD`, amount: 1000, method: 'upi' },
      ])
      await addJournal(`${marker}-pay-b`, 'payment')

      const result = await reconcileShopifyOrders({ dateFrom: '2026-12-01', dateTo: '2026-12-31' })

      // Tolerance + partitioning
      assert.equal(result.tolerance, 0.01, 'the tolerance matches the invoice-repair path')
      assert.equal(SHOPIFY_RECONCILE_TOLERANCE, 0.01)
      assert.equal(result.totalShopifyOrders, 7, 'every fixture order in the window')
      assert.equal(result.missingInvoice, 1, 'only NOINV lacks an invoice')
      assert.equal(result.mismatched, 1, 'only ODD exceeds the 0.01 tolerance')
      assert.equal(result.matched, 4, 'OK, SPLIT, CANCEL and REFUND matched')
      assert.equal(result.missingJournal, 1, 'only NOJOUR lacks a journal — CANCEL is excluded on purpose')

      // Refunds
      assert.equal(result.ordersWithRefunds, 1, 'only REFUND carries a completed refund')
      assert.equal(result.refundedAmount, 4150, 'USD 50 netted at the seeded rate (83 INR/USD), pending excluded')
      assert.equal(result.unmatchedRefunds, 1, 'the completed ghost refund counts; the pending one does not')

      // Payments
      assert.equal(result.paymentsChecked, 2, 'both fixture payments belong to reconciled invoices')
      assert.equal(result.missingPaymentJournal, 1, 'pay-a has no payment journal; pay-b does')

      // Out-of-window run: nothing matches
      const outside = await reconcileShopifyOrders({ dateFrom: '2027-01-01', dateTo: '2027-01-31' })
      assert.equal(outside.totalShopifyOrders, 0, 'orders are windowed by date')
      assert.equal(outside.unmatchedRefunds, 0, 'refunds follow the same window')
    } finally {
      await db.delete(s.journalEntries).where(inArrayId(s.journalEntries.id, journalIds))
      await db.delete(s.payments).where(inArrayId(s.payments.id, paymentIds))
      await db.delete(s.refunds).where(inArrayId(s.refunds.id, refundIds))
      await db.delete(s.salesInvoices).where(inArrayId(s.salesInvoices.id, invoiceIds))
      await db.delete(s.salesOrders).where(inArrayId(s.salesOrders.id, orderIds))
    }
  },
)
