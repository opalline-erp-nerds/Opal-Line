import test from 'node:test'
import assert from 'node:assert/strict'

// Scratch-database test: never runs against the app database. It only runs
// when DASHBOARD_TEST_DATABASE_URL points at a migrated scratch database.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()

test(
  'a supplier payment ref replays identically for a retry and 409s on collision',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('./db/client')
    const { eq, inArray } = await import('drizzle-orm')
    const { recordSupplierPayment } = await import('./purchases')
    assert.ok(db, 'test database client did not initialize')

    const marker = `sp-ref-${Date.now()}`
    const supplierA = `${marker} Alpha`
    const supplierB = `${marker} Beta`
    const invoiceA = `${marker}-inv-a`
    const invoiceB = `${marker}-inv-b`
    const ref = `${marker}-REF`
    const paymentIds: string[] = []
    const now = new Date().toISOString()

    try {
      await db!.insert(schema.purchaseInvoices).values([
        { id: invoiceA, number: `${marker}-PI-A`, supplier: supplierA, status: 'pending', date: now, total: 1000, paidAmount: 0 } as any,
        { id: invoiceB, number: `${marker}-PI-B`, supplier: supplierB, status: 'pending', date: now, total: 1000, paidAmount: 0 } as any,
      ])

      // 1. First write: a fresh payment, not a replay.
      const first = await recordSupplierPayment({ supplier: supplierA, amount: 500, method: 'bank', ref })
      assert.ok(first.ok, first.ok ? '' : first.error)
      if (!first.ok) return
      paymentIds.push(first.paymentId)
      assert.equal(first.replayed, false, 'the first write is not a replay')

      // 2. Identical retry: same supplier + amount + ref → the SAME payment,
      //    flagged as a replay so the caller skips the journal repost.
      const retry = await recordSupplierPayment({ supplier: supplierA, amount: 500, method: 'bank', ref })
      assert.ok(retry.ok, retry.ok ? '' : retry.error)
      if (!retry.ok) return
      assert.equal(retry.replayed, true, 'the retry is an idempotent replay')
      assert.equal(retry.paymentId, first.paymentId, 'the replay returns the original payment')
      assert.equal(retry.ref, ref)
      assert.equal(retry.allocations.length, first.allocations.length, 'the replay returns the original allocations')

      const paymentsForRef = await db!
        .select({ id: schema.supplierPayments.id })
        .from(schema.supplierPayments)
        .where(eq(schema.supplierPayments.ref, ref))
      assert.equal(paymentsForRef.length, 1, 'a replay never writes a second payment row')

      const [invoiceAAfter] = await db!
        .select({ paidAmount: schema.purchaseInvoices.paidAmount, status: schema.purchaseInvoices.status })
        .from(schema.purchaseInvoices)
        .where(eq(schema.purchaseInvoices.id, invoiceA))
      assert.equal(Number(invoiceAAfter?.paidAmount), 500, 'the replay does not double-allocate against the invoice')
      assert.equal(invoiceAAfter?.status, 'partial', 'the invoice status is unchanged by the retry')

      // 3. Same ref, DIFFERENT supplier → 409, and nothing is written for B.
      const supplierClash = await recordSupplierPayment({ supplier: supplierB, amount: 500, method: 'bank', ref })
      assert.equal(supplierClash.ok, false)
      if (!supplierClash.ok) {
        assert.equal(supplierClash.status, 409, 'a cross-supplier ref collision is a conflict, not a silent replay')
        assert.ok(supplierClash.error.includes(ref), 'the error names the contested ref')
      }
      const [invoiceBAfter] = await db!
        .select({ paidAmount: schema.purchaseInvoices.paidAmount })
        .from(schema.purchaseInvoices)
        .where(eq(schema.purchaseInvoices.id, invoiceB))
      assert.equal(Number(invoiceBAfter?.paidAmount), 0, 'the rejected collision leaves the other supplier untouched')

      // 4. Same ref, same supplier, DIFFERENT amount → 409 too: a ref may not
      //    quietly change how much money it represents.
      const amountClash = await recordSupplierPayment({ supplier: supplierA, amount: 300, method: 'bank', ref })
      assert.equal(amountClash.ok, false)
      if (!amountClash.ok) assert.equal(amountClash.status, 409, 'a ref cannot change amount either')

      const paymentsAfterClashes = await db!
        .select({ id: schema.supplierPayments.id })
        .from(schema.supplierPayments)
        .where(eq(schema.supplierPayments.ref, ref))
      assert.equal(paymentsAfterClashes.length, 1, 'no payment row is written for a rejected ref')
    } finally {
      if (paymentIds.length > 0) {
        await db!.delete(schema.supplierPaymentAllocations)
          .where(inArray(schema.supplierPaymentAllocations.paymentId, paymentIds))
          .catch(() => undefined)
      }
      await db!.delete(schema.supplierPayments).where(eq(schema.supplierPayments.ref, ref)).catch(() => undefined)
      await db!.delete(schema.purchaseInvoices)
        .where(inArray(schema.purchaseInvoices.id, [invoiceA, invoiceB]))
        .catch(() => undefined)
    }
  },
)
