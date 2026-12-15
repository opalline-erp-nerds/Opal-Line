import test from 'node:test'
import assert from 'node:assert/strict'

// Supplier dues must quote the same payable as the payment allocator and the
// Payables report: gross (total + TCS) less payments and accepted returns.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()

test(
  'supplier dues and open invoices are net of accepted returns and include TCS',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema, getRawClient } = await import('./db/client')
    const { inArray } = await import('drizzle-orm')
    const { collectSupplierDues, getSupplierOpenInvoices, recordSupplierPayment } = await import('./purchases')
    assert.ok(db, 'test database client did not initialize')

    const marker = `sp-dues-${Date.now()}`
    const supplier = `${marker} Supplier`
    const invoiceId = `${marker}-inv`
    const linkedReturnId = `${marker}-ret-linked`
    const unlinkedReturnId = `${marker}-ret-unlinked`
    const voidInvoiceId = `${marker}-void`
    const now = new Date().toISOString()
    let paymentId: string | null = null

    try {
      // Gross payable = total + TCS = 1050; 200 paid; 300 + 50 returned.
      await db!.insert(schema.purchaseInvoices).values({
        id: invoiceId, number: `${marker}-PI`, supplier, status: 'partial',
        date: now, total: 1000, tcsAmount: 50, paidAmount: 200,
      } as any)
      await db!.insert(schema.purchaseReturns).values([
        { id: linkedReturnId, number: `${marker}-PR1`, supplier, invoiceId, amount: 300, status: 'received', date: now },
        { id: unlinkedReturnId, number: `${marker}-PR2`, supplier, amount: 50, status: 'received', date: now },
      ] as any)

      const dues = await collectSupplierDues()
      const row = dues.find((d) => d.supplier === supplier)
      assert.ok(row, 'supplier dues row was not produced')
      assert.equal(row.total, 1050, 'dues total includes TCS')
      assert.equal(row.paid, 200)
      assert.equal(row.balance, 500, '1050 - 200 paid - 300 - 50 returned = 500')

      const open = await getSupplierOpenInvoices(supplier)
      assert.equal(open.length, 1)
      assert.equal(open[0]?.balance, 500, 'the payment dialog quotes the payable, not the gross')
      assert.equal(open[0]?.total, 1050)

      // A void invoice is not payable, so the allocator must not count it.
      await db!.insert(schema.purchaseInvoices).values({
        id: voidInvoiceId, number: `${marker}-VOID`, supplier, status: 'void',
        date: now, total: 500, paidAmount: 0,
      } as any)
      const over = await recordSupplierPayment({ supplier, amount: 700, method: 'bank' })
      assert.equal(over.ok, false, 'a payment larger than the real payable must be refused')
      if (!over.ok) assert.match(over.error, /exceeds outstanding \(500\.00\)/)
    } finally {
      if (paymentId) {
        await db!.delete(schema.supplierPaymentAllocations).where(inArray(schema.supplierPaymentAllocations.paymentId, [paymentId]))
        await db!.delete(schema.supplierPayments).where(inArray(schema.supplierPayments.id, [paymentId]))
      }
      await db!.delete(schema.purchaseReturns).where(inArray(schema.purchaseReturns.id, [linkedReturnId, unlinkedReturnId]))
      await db!.delete(schema.purchaseInvoices).where(inArray(schema.purchaseInvoices.id, [invoiceId, voidInvoiceId]))
      try { await getRawClient()?.end({ timeout: 5 }) } catch {}
    }
  },
)
