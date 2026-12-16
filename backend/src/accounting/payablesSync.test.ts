import test from 'node:test'
import assert from 'node:assert/strict'

const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

test(
  'supplier payable matches payment ledger and GL for paid, partial, pending and overpaid invoices',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema, getRawClient } = await import('../db/client')
    const { inArray } = await import('drizzle-orm')
    const { ensureDefaultAccounts, removeJournalEntry } = await import('./journal')
    const { postPurchaseInvoiceJournal, postSupplierPaymentJournal, postPurchaseReturnJournal } = await import('./postings')
    const { payablesReport } = await import('./reports')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultAccounts(db)

    const marker = `payables-sync-${Date.now()}`
    const supplier = `${marker} Supplier`
    const now = new Date().toISOString()
    const invoices = [
      { id: `${marker}-paid`, number: `${marker}-paid`, status: 'paid', total: 1000, paidAmount: 0 },
      { id: `${marker}-partial`, number: `${marker}-partial`, status: 'partial', total: 500, paidAmount: 0 },
      { id: `${marker}-pending`, number: `${marker}-pending`, status: 'pending', total: 400, paidAmount: 0 },
      { id: `${marker}-overpaid`, number: `${marker}-overpaid`, status: 'partial', total: 100, paidAmount: 150 },
    ]
    const payments = [
      { id: `${marker}-pay-paid`, supplier, amount: 1000, method: 'bank', date: now },
      { id: `${marker}-pay-partial`, supplier, amount: 200, method: 'bank', date: now },
      { id: `${marker}-pay-overpaid`, supplier, amount: 100, method: 'bank', date: now },
    ]
    const allocationIds = payments.map((_, index) => `${marker}-alloc-${index}`)
    const returnId = `${marker}-return`
    const before = await payablesReport()

    try {
      await db.insert(schema.purchaseInvoices).values(invoices.map((row) => ({ ...row, supplier, date: now })) as any)
      for (const row of invoices) await postPurchaseInvoiceJournal(row.id, 'test')

      await db.insert(schema.supplierPayments).values(payments as any)
      await db.insert(schema.supplierPaymentAllocations).values([
        { id: allocationIds[0], paymentId: payments[0].id, invoiceId: invoices[0].id, invoiceNumber: invoices[0].number, amount: 1000 },
        { id: allocationIds[1], paymentId: payments[1].id, invoiceId: invoices[1].id, invoiceNumber: invoices[1].number, amount: 200 },
        { id: allocationIds[2], paymentId: payments[2].id, invoiceId: invoices[3].id, invoiceNumber: invoices[3].number, amount: 100 },
      ] as any)
      for (const row of payments) await postSupplierPaymentJournal(row.id, 'test')

      await db.insert(schema.purchaseReturns).values({
        id: returnId,
        number: returnId,
        supplier,
        invoiceId: invoices[2].id,
        amount: 50,
        status: 'received',
        date: now,
      } as any)
      await postPurchaseReturnJournal(returnId, 'test')

      const after = await payablesReport()
      const supplierPayable = after.suppliers.find((row) => row.supplier === supplier)
      assert.ok(supplierPayable, 'supplier payable was not included')
      assert.equal(supplierPayable.invoicedTotal, 2000)
      assert.equal(supplierPayable.paid, 1300)
      assert.equal(supplierPayable.credits, 50)
      assert.equal(supplierPayable.outstanding, 650)
      assert.equal(after.outstanding, round2(before.outstanding + 650))
      assert.equal(round2(after.ledgerPayable - before.ledgerPayable), 650)
      assert.equal(after.ledgerSuppliers.find((row) => row.supplier === supplier)?.balance, 650)
    } finally {
      for (const row of invoices) await removeJournalEntry('purchase-invoice', row.id, 'test').catch(() => undefined)
      for (const row of payments) await removeJournalEntry('supplier-payment', row.id, 'test').catch(() => undefined)
      await removeJournalEntry('purchase-return', returnId, 'test').catch(() => undefined)
      await db.delete(schema.supplierPaymentAllocations).where(inArray(schema.supplierPaymentAllocations.id, allocationIds))
      await db.delete(schema.supplierPayments).where(inArray(schema.supplierPayments.id, payments.map((row) => row.id)))
      await db.delete(schema.purchaseReturns).where(inArray(schema.purchaseReturns.id, [returnId]))
      await db.delete(schema.purchaseInvoices).where(inArray(schema.purchaseInvoices.id, invoices.map((row) => row.id)))
      try { await getRawClient()?.end({ timeout: 5 }) } catch {}
    }
  },
)
