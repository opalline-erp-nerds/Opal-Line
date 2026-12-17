import test from 'node:test'
import assert from 'node:assert/strict'

// GST/credit-note parity against a real Postgres schema, gated exactly like the
// other scratch-DB suites. A full return must reverse the invoice's revenue,
// GST liability, TDS and receivable in the journal, and leave ZERO customer
// dues even when the invoice itself is still flagged pending.
const testUrl = process.env.INVOICE_RETURN_TEST_DATABASE_URL?.trim()

test(
  'full return reverses GST/TDS/revenue and nets credit note into dues',
  { skip: testUrl ? false : 'INVOICE_RETURN_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('./db/client')
    const { eq, inArray, sql } = await import('drizzle-orm')
    const invoiceReturn = await import('./invoiceReturn')
    const postings = await import('./accounting/postings')
    const journal = await import('./accounting/journal')
    const outstanding = await import('./outstanding')
    assert.ok(db, 'test database client did not initialize')

    const marker = `gstret-${Date.now()}`
    const invoiceId = `${marker}-inv`
    const sku = `${marker}-sku`
    const codes = journal.ACCOUNT_CODES
    const codeList = [codes.receivable, codes.salesRevenue, codes.gstOutput, codes.tdsPayable]
    let returnId = ''
    let paymentId = ''

    const balances = async () => {
      const rows = await db!.select({ code: schema.accounts.code, balance: schema.accounts.currentBalance })
        .from(schema.accounts)
        .where(inArray(schema.accounts.code, codeList))
      return Object.fromEntries(rows.map((r) => [r.code, Number(r.balance ?? 0)])) as Record<string, number>
    }
    const money = (n: number) => Math.round(n * 100) / 100

    try {
      await journal.ensureDefaultAccounts(db!)
      const before = await balances()
      await db!.insert(schema.products).values({ id: `${marker}-p`, name: 'GST Return Product', sku, category: 'Test', stock: 0 })
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: `${marker}-INV`, customer: 'GST Return Customer',
        paymentStatus: 'pending', status: 'issued', date: new Date().toISOString(),
        subtotal: 1000, discount: 100, gst: 3, gstAmount: 30,
        tdsAmount: 10, grandTotal: 930,
      })
      await db!.insert(schema.salesInvoiceItems).values({
        id: `${marker}-item`, invoiceId, product: 'GST Return Product', sku, qty: 1, amount: 1000,
      })

      // Invoice: Dr AR 940 (930 + 10 TDS), Cr Revenue 900, Cr GST 30, Cr TDS 10.
      // Accounts are stored debit-positive: a CREDIT lowers the balance, so the
      // liability accounts move negative here and the return journal below
      // debits them back to zero.
      await postings.postSalesInvoiceJournal(invoiceId)
      const afterSale = await balances()
      assert.equal(money(afterSale[codes.receivable] - before[codes.receivable]), 940)
      assert.equal(money(afterSale[codes.salesRevenue] - before[codes.salesRevenue]), -900)
      assert.equal(money(afterSale[codes.gstOutput] - before[codes.gstOutput]), -30)
      assert.equal(money(afterSale[codes.tdsPayable] - before[codes.tdsPayable]), -10)

      const result = await db!.transaction(async (tx) => {
        await tx.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1).for('update')
        return invoiceReturn.applyInvoiceReturn(tx, invoiceId, { items: null })
      })
      assert.ok(result.ok, result.ok ? '' : result.error)
      if (!result.ok) return
      returnId = result.result.returnId
      // Credit note is GST-inclusive AND carries the TDS the customer withheld:
      // 1000 ex-GST + 30 GST − 100 discount + 10 TDS = 940 = grandTotal + tds,
      // the exact receivable the invoice journal debited above.
      assert.equal(result.result.amount, 940)
      const [ret] = await db!.select().from(schema.salesReturns).where(eq(schema.salesReturns.id, returnId))
      assert.equal(Number(ret.amount), 940, 'stored credit note is the whole receivable')
      // Drizzle parses jsonb columns into objects/arrays already.
      const rawItems: unknown = ret.returnItems
      const items = (Array.isArray(rawItems) ? rawItems : [rawItems]).filter(Boolean) as Array<Record<string, unknown>>
      assert.equal(items.reduce((sum, it) => sum + Number(it.amount ?? 0), 0), 1000, 'return_items stay ex-GST')
      const [trail] = await db!.select().from(schema.payments).where(eq(schema.payments.invoice, `${marker}-INV`))
      paymentId = trail?.id as string
      // The trail mirrors the stored credit note, so the legacy
      // `gateway = 'return'` readers see the whole receivable (940) reversed.
      assert.equal(Number(trail?.amount), -940)
      assert.equal(String(trail?.gateway), 'return')

      // Return journal mirrors the invoice: every account is back at baseline.
      await postings.postSalesReturnJournal(returnId)
      const afterReturn = await balances()
      for (const code of codeList) {
        assert.equal(money(afterReturn[code] - before[code]), 0, `${code} must be reversed to its pre-sale balance`)
      }

      // The credit-note payment trail must not be posted as a cash refund.
      const skipped = await postings.postPaymentJournal(paymentId)
      assert.equal(skipped, null)
      const afterTrail = await balances()
      for (const code of codeList) {
        assert.equal(money(afterTrail[code] - before[code]), 0, `${code} moved on a credit-note payment journal`)
      }

      // Dues/netting: a fully returned unpaid invoice owes nothing.
      const paidMap = await outstanding.collectedByInvoice()
      assert.equal(outstanding.invoiceOutstanding({
        number: `${marker}-INV`, grandTotal: 930, tdsAmount: 10, paymentStatus: 'pending', status: 'issued',
      }, paidMap), 0, 'credit note must zero the dues without flipping paymentStatus')
      const dueRows = await db!.execute(sql`select ${outstanding.INVOICE_OUTSTANDING_SQL} as due
        from ${schema.salesInvoices} where ${schema.salesInvoices.id} = ${invoiceId}`)
      assert.equal(Number((dueRows[0] as { due: string | number }).due), 0, 'SQL receivables mirror agrees')
    } finally {
      for (const type of ['invoice', 'sales-return', 'payment']) {
        const id = type === 'invoice' ? invoiceId : type === 'sales-return' ? returnId : paymentId
        if (id) {
          await db!.delete(schema.journalEntries).where(eq(schema.journalEntries.referenceId, id))
        }
      }
      await db!.delete(schema.payments).where(eq(schema.payments.invoice, `${marker}-INV`))
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.invoiceId, invoiceId))
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId))
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
      await db!.delete(schema.products).where(eq(schema.products.sku, sku))
    }
  },
)
