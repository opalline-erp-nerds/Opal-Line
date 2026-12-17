import test from 'node:test'
import assert from 'node:assert/strict'

// Scratch-database test: never runs against the app database. It only runs
// when DASHBOARD_TEST_DATABASE_URL points at a migrated scratch database.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()

test(
  'sales invoice with only a GST rate derives the tax amount instead of treating it as rupees',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('../db/client')
    const { ensureDefaultAccounts, removeJournalEntry } = await import('./journal')
    const { postSalesInvoiceJournal } = await import('./postings')
    const { eq, and } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `retgstrate-${Date.now()}`
    const invoiceId = `${marker}-inv`

    try {
      await ensureDefaultAccounts(db!)
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: `${marker}-INV`, customer: 'Rate Customer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(),
        subtotal: 1000, gst: 18, gstAmount: null, grandTotal: 1180,
      } as any)

      await postSalesInvoiceJournal(invoiceId)
      const [entry] = await db!
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(and(eq(schema.journalEntries.referenceType, 'invoice'), eq(schema.journalEntries.referenceId, invoiceId)))
      assert.ok(entry)
      const lines = await db!
        .select({ code: schema.accounts.code, debit: schema.journalEntryLines.debit, credit: schema.journalEntryLines.credit })
        .from(schema.journalEntryLines)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalEntryLines.accountId))
        .where(eq(schema.journalEntryLines.journalEntryId, entry.id))
        .orderBy(schema.accounts.code)
      assert.deepEqual(lines, [
        { code: '1003', debit: 1180, credit: 0 },
        { code: '2002', debit: 0, credit: 180 },
        { code: '4001', debit: 0, credit: 1000 },
      ])
    } finally {
      await removeJournalEntry('invoice', invoiceId).catch(() => undefined)
      await removeJournalEntry('invoice-cogs', invoiceId).catch(() => undefined)
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
    }
  },
)

test(
  'sales return reverses TCS collected with the invoice instead of reducing revenue',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('../db/client')
    const { ensureDefaultAccounts, removeJournalEntry } = await import('./journal')
    const { postSalesReturnJournal } = await import('./postings')
    const { eq, and } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `rettcs-${Date.now()}`
    const invoiceId = `${marker}-inv`
    const returnId = `${marker}-ret`

    try {
      await ensureDefaultAccounts(db!)
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: `${marker}-INV`, customer: 'TCS Customer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(),
        subtotal: 1000, gst: 18, gstAmount: 180, tdsAmount: 118, tdsType: 'TCS', grandTotal: 1180,
      } as any)
      await db!.insert(schema.salesReturns).values({
        id: returnId, number: `${marker}-RET`, invoiceId, customer: 'TCS Customer',
        status: 'processed', amount: 1298, items: 1, restocked: false,
        returnItems: [{ sku: `${marker}-SKU`, qty: 1, amount: 1000 }],
        date: new Date().toISOString(),
      } as any)

      await postSalesReturnJournal(returnId)
      const [entry] = await db!
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(and(eq(schema.journalEntries.referenceType, 'sales-return'), eq(schema.journalEntries.referenceId, returnId)))
      assert.ok(entry)
      const lines = await db!
        .select({ code: schema.accounts.code, debit: schema.journalEntryLines.debit, credit: schema.journalEntryLines.credit })
        .from(schema.journalEntryLines)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalEntryLines.accountId))
        .where(eq(schema.journalEntryLines.journalEntryId, entry.id))
        .orderBy(schema.accounts.code)
      assert.deepEqual(lines, [
        { code: '1003', debit: 0, credit: 1298 },
        { code: '2002', debit: 180, credit: 0 },
        { code: '2004', debit: 118, credit: 0 },
        { code: '4001', debit: 1000, credit: 0 },
      ])
    } finally {
      await removeJournalEntry('sales-return', returnId).catch(() => undefined)
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.id, returnId))
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
    }
  },
)

test(
  'sales return posts GST-inclusive credit once, reverses COGS, and only when goods are back',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('../db/client')
    const { ensureDefaultAccounts, removeJournalEntry } = await import('./journal')
    const { postSalesReturnJournal } = await import('./postings')
    const { eq, and } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `retpost-${Date.now()}`
    const invoiceId = `${marker}-inv`
    const returnId = `${marker}-ret`
    const productId = `${marker}-prod`
    const sku = `${marker}-SKU`

    const linesFor = async (referenceType: string) => {
      const [entry] = await db!
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(and(eq(schema.journalEntries.referenceType, referenceType), eq(schema.journalEntries.referenceId, returnId)))
      if (!entry) return []
      return db!
        .select({
          code: schema.accounts.code,
          debit: schema.journalEntryLines.debit,
          credit: schema.journalEntryLines.credit,
        })
        .from(schema.journalEntryLines)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalEntryLines.accountId))
        .where(eq(schema.journalEntryLines.journalEntryId, entry.id))
        .orderBy(schema.accounts.code)
    }
    const entryCount = async (referenceType: string) => {
      const rows = await db!
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(and(eq(schema.journalEntries.referenceType, referenceType), eq(schema.journalEntries.referenceId, returnId)))
      return rows.length
    }

    try {
      await ensureDefaultAccounts(db!)
      await db!.insert(schema.products).values({
        id: productId, name: 'Returned Product', sku, category: 'Test', stock: 0, costPrice: 200,
      } as any)
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: `${marker}-INV`, customer: 'Return Customer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(),
        subtotal: 1000, gst: 18, gstAmount: 180, grandTotal: 1180,
      } as any)
      await db!.insert(schema.salesInvoiceItems).values({
        id: `${marker}-item`, invoiceId, product: 'Returned Product', sku, qty: 1, amount: 1000,
      } as any)
      await db!.insert(schema.salesReturns).values({
        id: returnId, number: `${marker}-RET`, invoiceId, customer: 'Return Customer',
        status: 'pending', amount: 590, items: 1, restocked: true,
        returnItems: [{ sku, product: 'Returned Product', qty: 1, amount: 500 }],
        date: new Date().toISOString(),
      } as any)

      // Still pending: goods/credit have not come back, so no ledger effect.
      await postSalesReturnJournal(returnId)
      assert.equal(await entryCount('sales-return'), 0)
      assert.equal(await entryCount('sales-return-cogs'), 0)

      await db!
        .update(schema.salesReturns)
        .set({ status: 'received', receivedAt: new Date().toISOString() } as any)
        .where(eq(schema.salesReturns.id, returnId))
      await postSalesReturnJournal(returnId)

      // 590 credit = 500 revenue reversal + 90 GST reversal (invoice is 1180 on
      // a 1000 taxable base); the receivable is cleared by the full 590.
      assert.deepEqual(await linesFor('sales-return'), [
        { code: '1003', debit: 0, credit: 590 },
        { code: '2002', debit: 90, credit: 0 },
        { code: '4001', debit: 500, credit: 0 },
      ])
      // One accepted unit at cost 200 moves back into inventory and out of COGS.
      assert.deepEqual(await linesFor('sales-return-cogs'), [
        { code: '1004', debit: 200, credit: 0 },
        { code: '5001', debit: 0, credit: 200 },
      ])

      // Re-posting is idempotent: no duplicate journal per return.
      await postSalesReturnJournal(returnId)
      assert.equal(await entryCount('sales-return'), 1)
      assert.equal(await entryCount('sales-return-cogs'), 1)

      // A rejected return must leave no trace in the ledger.
      await db!.update(schema.salesReturns).set({ status: 'rejected' } as any).where(eq(schema.salesReturns.id, returnId))
      await postSalesReturnJournal(returnId)
      assert.equal(await entryCount('sales-return'), 0)
      assert.equal(await entryCount('sales-return-cogs'), 0)
    } finally {
      await removeJournalEntry('sales-return', returnId).catch(() => undefined)
      await removeJournalEntry('sales-return-cogs', returnId).catch(() => undefined)
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.id, returnId))
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId))
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
      await db!.delete(schema.products).where(eq(schema.products.id, productId))
    }
  },
)

test(
  'returnTotals() feeds the return journal and outstanding.ts: a full TCS return zeroes every reader',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('../db/client')
    const { ensureDefaultAccounts, removeJournalEntry } = await import('./journal')
    const { postSalesReturnJournal } = await import('./postings')
    const { applyInvoiceReturn, returnTotals } = await import('../invoiceReturn')
    const outstanding = await import('../outstanding')
    const { eq, and, sql } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `rettotals-${Date.now()}`
    const invoiceId = `${marker}-inv`
    const invoiceNumber = `${marker}-INV`
    let returnId = ''

    try {
      await ensureDefaultAccounts(db!)
      // TCS invoice: the sale posts Dr Receivable grandTotal + tcs (1180 + 118
      // = 1298), which is exactly what outstanding.ts counts as invoice total.
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: invoiceNumber, customer: 'TCS Totals Customer',
        paymentStatus: 'pending', status: 'issued', date: new Date().toISOString(),
        subtotal: 1000, gst: 18, gstAmount: 180, tdsAmount: 118, tdsType: 'TCS', grandTotal: 1180,
      } as any)
      await db!.insert(schema.salesInvoiceItems).values({
        id: `${marker}-item`, invoiceId, product: 'Totals Product', sku: `${marker}-SKU`, qty: 1, amount: 1000,
      } as any)

      // The credit-note amount comes from returnTotals() — never a literal.
      const credit = returnTotals(1000, {
        subtotal: 1000, gst: 18, gstAmount: 180, discount: 0, tdsAmount: 118, grandTotal: 1180,
      })
      assert.equal(credit.amount, 1298, 'full return = grandTotal + TCS = the whole receivable')

      const result = await db!.transaction(async (tx) => {
        await tx.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1).for('update')
        return applyInvoiceReturn(tx, invoiceId, { items: null, restock: false })
      })
      assert.ok(result.ok, result.ok ? '' : result.error)
      if (!result.ok) return
      returnId = result.result.returnId
      // The stored credit note IS the returnTotals() output, and the legacy
      // payment trail mirrors it one-for-one.
      assert.equal(result.result.amount, credit.amount, 'the credit note is returnTotals() output, not a literal')
      const [stored] = await db!.select().from(schema.salesReturns).where(eq(schema.salesReturns.id, returnId))
      assert.equal(Number(stored?.amount), credit.amount)
      const [trail] = await db!.select().from(schema.payments).where(eq(schema.payments.invoice, invoiceNumber))
      assert.equal(Number(trail?.amount), -credit.amount, 'the gateway=return trail mirrors the credit note')

      // Journal: the return mirrors the sale — Cr Receivable 1298, Dr GST 180,
      // Dr TCS 118, Dr Revenue 1000 (every account back at its pre-sale value).
      await postSalesReturnJournal(returnId)
      const [entry] = await db!
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(and(eq(schema.journalEntries.referenceType, 'sales-return'), eq(schema.journalEntries.referenceId, returnId)))
      assert.ok(entry, 'the credit note posts a journal')
      const lines = await db!
        .select({ code: schema.accounts.code, debit: schema.journalEntryLines.debit, credit: schema.journalEntryLines.credit })
        .from(schema.journalEntryLines)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalEntryLines.accountId))
        .where(eq(schema.journalEntryLines.journalEntryId, entry.id))
        .orderBy(schema.accounts.code)
      assert.deepEqual(lines, [
        { code: '1003', debit: 0, credit: credit.amount },
        { code: '2002', debit: 180, credit: 0 },
        { code: '2004', debit: 118, credit: 0 },
        { code: '4001', debit: 1000, credit: 0 },
      ])

      // outstanding.ts: every reader agrees the invoice now owes nothing —
      // the legacy `gateway = 'return'` reader, the credit-note reader and the
      // SQL receivable expression the Dues/dashboard pages use.
      const [invoiceRow] = await db!.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
      assert.ok(invoiceRow)
      assert.equal(outstanding.invoiceTotal(invoiceRow!), 1298, 'invoiceTotal = grandTotal + tcs')
      const paidMap = await outstanding.collectedByInvoice()
      assert.equal(outstanding.invoiceOutstanding(invoiceRow!, paidMap), 0, 'legacy trail reader sees ₹0')
      const credits = await outstanding.creditedByInvoice()
      assert.equal(outstanding.invoiceOutstanding(invoiceRow!, new Map(), credits), 0, 'credit-note reader sees ₹0')
      const dueRows = await db!.execute(sql`select ${outstanding.UNPAID_INVOICE} as due
        from ${schema.salesInvoices} where ${schema.salesInvoices.id} = ${invoiceId}`)
      assert.equal(Number((dueRows[0] as { due: string | number }).due), 0, 'SQL receivable agrees')
    } finally {
      if (returnId) {
        await removeJournalEntry('sales-return', returnId).catch(() => undefined)
        await removeJournalEntry('sales-return-cogs', returnId).catch(() => undefined)
      }
      await db!.delete(schema.payments).where(eq(schema.payments.invoice, invoiceNumber))
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.invoiceId, invoiceId))
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId))
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
    }
  },
)
