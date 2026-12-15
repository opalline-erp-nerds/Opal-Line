import test from 'node:test'
import assert from 'node:assert/strict'

const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()

test(
  'supplier payment cannot exceed the payable after an accepted purchase return',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema, getRawClient } = await import('./db/client')
    const { eq, inArray } = await import('drizzle-orm')
    const { recordSupplierPayment } = await import('./purchases')
    const { payableSummary } = await import('./payables')
    assert.ok(db, 'test database client did not initialize')

    const marker = `sp-credit-${Date.now()}`
    const supplier = `${marker} Supplier`
    const invoiceId = `${marker}-inv`
    const returnId = `${marker}-ret`
    const now = new Date().toISOString()
    let paymentId: string | null = null

    try {
      await db!.insert(schema.purchaseInvoices).values({
        id: invoiceId, number: `${marker}-PI`, supplier, status: 'pending',
        date: now, total: 1000, paidAmount: 0,
      } as any)
      await db!.insert(schema.purchaseReturns).values({
        id: returnId, number: `${marker}-PR`, supplier, invoiceId,
        amount: 300, status: 'received', date: now,
      } as any)

      // The invoice is 1000 but 300 came back, so only 700 is payable.
      const tooMuch = await recordSupplierPayment({ supplier, amount: 800, method: 'bank' })
      assert.equal(tooMuch.ok, false)
      if (!tooMuch.ok) assert.match(tooMuch.error, /exceeds outstanding \(700\.00\)/)

      const paid = await recordSupplierPayment({ supplier, amount: 700, method: 'bank' })
      assert.equal(paid.ok, true)
      if (paid.ok) {
        paymentId = paid.paymentId
        assert.deepEqual(paid.allocations.map((a) => [a.invoiceId, a.amount, a.settled]), [
          [invoiceId, 700, true],
        ])
      }
      const [invoice] = await db!
        .select({ paidAmount: schema.purchaseInvoices.paidAmount, status: schema.purchaseInvoices.status })
        .from(schema.purchaseInvoices)
        .where(eq(schema.purchaseInvoices.id, invoiceId))
      assert.equal(Number(invoice?.paidAmount ?? 0), 700)
      assert.equal(invoice?.status, 'paid')

      const summary = await payableSummary()
      const row = summary.suppliers.find((r) => r.supplier === supplier)
      assert.equal(row?.outstanding, 0)
      assert.equal(row?.credits, 300)
    } finally {
      if (paymentId) {
        await db!.delete(schema.supplierPaymentAllocations).where(eq(schema.supplierPaymentAllocations.paymentId, paymentId))
        await db!.delete(schema.supplierPayments).where(eq(schema.supplierPayments.id, paymentId))
      }
      await db!.delete(schema.purchaseReturns).where(inArray(schema.purchaseReturns.id, [returnId]))
      await db!.delete(schema.purchaseInvoices).where(inArray(schema.purchaseInvoices.id, [invoiceId]))
      try { await getRawClient()?.end({ timeout: 5 }) } catch {}
    }
  },
)

