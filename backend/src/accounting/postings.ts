import { eq, inArray } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { upsertJournalEntry, removeJournalEntry, toIsoDate, ACCOUNT_CODES } from './journal'
import { logger } from '../logger'
import { toShopCurrencyAmount } from '../shopifyMoney'

const n = (value: unknown) => Number(value ?? 0) || 0
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const settledStatuses = new Set(['success', 'settled', 'paid'])

/**
 * GST charged on an invoice. New rows carry `gstAmount`; legacy/imported rows
 * may only carry the RATE in `gst`, so derive the amount from the taxable
 * subtotal (or from the gross total when even that is missing) instead of
 * treating "18" as eighteen rupees.
 */
function invoiceGstAmount(invoice: any): number {
  const gross = round2(n(invoice?.grandTotal))
  const subtotal = n(invoice?.subtotal)
  const cap = Math.max(0, gross, subtotal)
  if (invoice?.gstAmount != null) return round2(Math.min(Math.max(0, n(invoice.gstAmount)), cap))
  const rate = n(invoice?.gst)
  if (rate <= 0 || rate > 100) return 0
  const derived = subtotal > 0 ? (subtotal * rate) / 100 : (gross * rate) / (100 + rate)
  return round2(Math.min(Math.max(0, derived), cap))
}

// Return statuses whose goods have physically come back (and therefore move
// stock and inventory value); requested/approved/in-transit goods have not.
const postedReturnStatuses = new Set(['processed', 'received', 'completed', 'refunded'])

type JournalLine = { accountCode: string; debit?: number; credit?: number; description?: string }

export function isInvoiceActiveForAccounting(invoice: any) {
  const status = String(invoice?.status ?? '').toLowerCase()
  return status !== 'cancelled' && status !== 'void' && status !== 'draft' && status !== 'refunded'
}

/**
 * Current cost per SKU. Variant rows win over the parent product when they
 * carry a cost of their own, so a variant-costed line is not journaled at the
 * parent's average. Missing costs stay 0 and simply produce no COGS post.
 */
async function unitCostBySku(skus: string[]): Promise<Map<string, number>> {
  const costs = new Map<string, number>()
  if (!db || skus.length === 0) return costs
  const [products, variants] = await Promise.all([
    db.select({ sku: schema.products.sku, costPrice: schema.products.costPrice }).from(schema.products).where(inArray(schema.products.sku, skus)),
    db.select({ sku: schema.productVariants.sku, costPrice: schema.productVariants.costPrice }).from(schema.productVariants).where(inArray(schema.productVariants.sku, skus)),
  ])
  for (const row of products) costs.set(String(row.sku), n(row.costPrice))
  for (const row of variants) {
    const key = String(row.sku)
    const variantCost = n(row.costPrice)
    if (variantCost > 0 || !costs.has(key)) costs.set(key, variantCost)
  }
  return costs
}

/** Units whose cost must leave COGS when this return is accepted. */
function returnedQuantityBySku(returnRow: any): Map<string, number> {
  const quantities = new Map<string, number>()
  const add = (sku: unknown, qty: unknown) => {
    const key = String(sku ?? '').trim()
    const units = Math.max(0, Math.floor(n(qty)))
    if (!key || units <= 0) return
    quantities.set(key, (quantities.get(key) ?? 0) + units)
  }
  const received = Array.isArray(returnRow?.receivedItems) ? returnRow.receivedItems : []
  if (received.length > 0) {
    // RMA rows carry the inspected ACCEPTED quantity — damaged units never
    // re-enter inventory, so they must not relieve COGS either.
    for (const line of received) add(line?.sku, line?.accepted)
    return quantities
  }
  // A credit note explicitly raised with restock:false moved no goods back.
  if (returnRow?.restocked === false) return quantities
  const items = Array.isArray(returnRow?.returnItems) ? returnRow.returnItems : []
  for (const line of items) add(line?.sku, line?.qty ?? line?.quantity)
  return quantities
}

async function postSalesReturnCogsJournal(returnRow: any, createdBy?: string | null) {
  const remove = () => removeJournalEntry('sales-return-cogs', String(returnRow?.id ?? ''), createdBy ?? null).catch(() => undefined)
  if (!db) return null
  const status = String(returnRow?.status ?? '').toLowerCase()
  if (!postedReturnStatuses.has(status)) {
    await remove()
    return null
  }
  const quantities = returnedQuantityBySku(returnRow)
  if (quantities.size === 0) {
    await remove()
    return null
  }
  const costs = await unitCostBySku([...quantities.keys()])
  const cost = round2([...quantities.entries()].reduce(
    (sum, [sku, qty]) => sum + qty * (costs.get(sku) ?? 0),
    0,
  ))
  if (cost <= 0) {
    await remove()
    return null
  }
  return upsertJournalEntry({
    date: toIsoDate(returnRow.date ?? returnRow.requestedAt ?? returnRow.receivedAt),
    description: `Inventory returned ${returnRow.number}`,
    reference: returnRow.creditNoteNumber || returnRow.number,
    referenceType: 'sales-return-cogs',
    referenceId: String(returnRow.id),
    source: returnRow.source === 'shopify' || String(returnRow.order ?? '').startsWith('#') ? 'shopify' : 'erp',
    createdBy: createdBy ?? null,
    lines: [
      { accountCode: ACCOUNT_CODES.inventory, debit: cost, description: `Stock returned ${returnRow.number}` },
      { accountCode: ACCOUNT_CODES.cogs, credit: cost, description: `COGS reversal ${returnRow.number}` },
    ],
  })
}

async function postInvoiceCogsJournal(invoice: any, createdBy?: string | null) {
  if (!db || !isInvoiceActiveForAccounting(invoice)) {
    await removeJournalEntry('invoice-cogs', String(invoice?.id ?? ''), createdBy ?? null).catch(() => undefined)
    return null
  }
  const items = await db
    .select()
    .from(schema.salesInvoiceItems)
    .where(eq(schema.salesInvoiceItems.invoiceId, String(invoice.id)))
  if (items.length === 0) {
    await removeJournalEntry('invoice-cogs', String(invoice.id), createdBy ?? null).catch(() => undefined)
    return null
  }
  const skus = [...new Set(items.map((item) => String(item.sku ?? '')).filter(Boolean))]
  const costBySku = await unitCostBySku(skus)
  const cost = round2(items.reduce((sum, item) => {
    const unitCost = costBySku.get(String(item.sku ?? '')) ?? 0
    return sum + Math.max(0, n(item.qty)) * unitCost
  }, 0))
  if (cost <= 0) {
    await removeJournalEntry('invoice-cogs', String(invoice.id), createdBy ?? null).catch(() => undefined)
    return null
  }
  return upsertJournalEntry({
    date: toIsoDate(invoice.date),
    description: `Cost of goods sold ${invoice.number}`,
    reference: invoice.number,
    referenceType: 'invoice-cogs',
    referenceId: String(invoice.id),
    source: invoice.shopifyOrder ? 'shopify' : 'erp',
    createdBy: createdBy ?? null,
    lines: [
      { accountCode: ACCOUNT_CODES.cogs, debit: cost, description: `COGS ${invoice.number}` },
      { accountCode: ACCOUNT_CODES.inventory, credit: cost, description: `Stock issued ${invoice.number}` },
    ],
  })
}

export async function postSalesCogsJournal(invoiceId: string, createdBy?: string | null) {
  if (!db) return null
  const [invoice] = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1)
  if (!invoice) return null
  return postInvoiceCogsJournal(invoice, createdBy)
}

export async function postSalesInvoiceJournal(invoiceId: string, createdBy?: string | null) {
  if (!db) return null
  const [invoice] = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1)
  if (!invoice) return null
  const removeCogs = () => removeJournalEntry('invoice-cogs', invoiceId, createdBy ?? null).catch(() => undefined)
  if (!isInvoiceActiveForAccounting(invoice)) {
    await removeJournalEntry('invoice', invoiceId, createdBy ?? null).catch(() => undefined)
    await removeCogs()
    return null
  }
  const gross = round2(n(invoice.grandTotal))
  const taxCollected = round2(n(invoice.tdsAmount))
  const receivable = round2(gross + taxCollected)
  if (gross <= 0) {
    await removeJournalEntry('invoice', invoiceId, createdBy ?? null).catch(() => undefined)
    await removeCogs()
    return null
  }
  const gst = invoiceGstAmount(invoice)
  const revenue = round2(gross - gst)
  const lines: JournalLine[] = [
    { accountCode: ACCOUNT_CODES.receivable, debit: receivable, description: `Receivable ${invoice.number}` },
    { accountCode: ACCOUNT_CODES.salesRevenue, credit: revenue, description: `Sales ${invoice.number}` },
  ]
  if (gst > 0) lines.push({ accountCode: ACCOUNT_CODES.gstOutput, credit: gst, description: `GST Output ${invoice.number}` })
  if (taxCollected > 0) {
    const isTcs = String(invoice.tdsType ?? '').toUpperCase() === 'TCS'
    lines.push({
      accountCode: isTcs ? ACCOUNT_CODES.tcsPayable : ACCOUNT_CODES.tdsPayable,
      credit: taxCollected,
      description: `${isTcs ? 'TCS' : 'TDS'} collected ${invoice.number}`,
    })
  }
  const result = await upsertJournalEntry({
    date: toIsoDate(invoice.date),
    description: `${invoice.shopifyOrder ? 'Shopify' : 'ERP'} sales invoice ${invoice.number}`,
    reference: invoice.number,
    referenceType: 'invoice',
    referenceId: invoice.id,
    source: invoice.shopifyOrder ? 'shopify' : 'erp',
    createdBy: createdBy ?? null,
    lines,
  })
  await postInvoiceCogsJournal(invoice, createdBy)
  return result
}

export async function postPurchaseInvoiceJournal(invoiceId: string, createdBy?: string | null) {
  if (!db) return null
  const [invoice] = await db.select().from(schema.purchaseInvoices).where(eq(schema.purchaseInvoices.id, invoiceId)).limit(1)
  if (!invoice) return null
  const status = String(invoice.status ?? '').toLowerCase()
  const total = round2(n(invoice.total))
  if (status === 'cancelled' || status === 'void' || total <= 0) {
    await removeJournalEntry('purchase-invoice', invoiceId, createdBy ?? null).catch(() => undefined)
    return null
  }
  const tax = round2(Math.min(Math.max(0, n(invoice.tax)), total))
  const tcs = round2(n(invoice.tcsAmount))
  const inventory = round2(total - tax + tcs)
  const lines: JournalLine[] = [
    { accountCode: ACCOUNT_CODES.inventory, debit: inventory, description: `Stock received ${invoice.number}` },
    { accountCode: ACCOUNT_CODES.payable, credit: round2(total + tcs), description: `Payable ${invoice.number}` },
  ]
  if (tax > 0) lines.push({ accountCode: ACCOUNT_CODES.gstInput, debit: tax, description: `GST Input ${invoice.number}` })
  return upsertJournalEntry({
    date: toIsoDate(invoice.date),
    description: `Purchase invoice ${invoice.number}`,
    reference: invoice.number,
    referenceType: 'purchase-invoice',
    referenceId: invoice.id,
    source: 'erp',
    createdBy: createdBy ?? null,
    lines,
  })
}

export async function postExpenseJournal(expenseId: string, createdBy?: string | null) {
  if (!db) return null
  const [expense] = await db.select().from(schema.expenses).where(eq(schema.expenses.id, expenseId)).limit(1)
  if (!expense) return null
  const amount = round2(n(expense.amount))
  const status = String(expense.status ?? '').toLowerCase()
  if (status !== 'approved' || amount <= 0) {
    await removeJournalEntry('expense', expenseId, createdBy ?? null).catch(() => undefined)
    return null
  }
  const cashLike = /cash|cod/.test(String(expense.paymentMethod ?? '').toLowerCase())
  return upsertJournalEntry({
    date: toIsoDate(expense.date),
    description: `Expense ${expense.description || expense.category || expense.id}`,
    reference: expense.id,
    referenceType: 'expense',
    referenceId: expense.id,
    source: 'erp',
    createdBy: createdBy ?? null,
    lines: [
      { accountCode: ACCOUNT_CODES.operatingExpense, debit: amount, description: expense.description ?? 'Expense' },
      { accountCode: cashLike ? ACCOUNT_CODES.cash : ACCOUNT_CODES.bank, credit: amount, description: 'Payment' },
    ],
  })
}

export async function postPaymentJournal(paymentId: string, createdBy?: string | null) {
  if (!db) return null
  const [payment] = await db.select().from(schema.payments).where(eq(schema.payments.id, paymentId)).limit(1)
  if (!payment) return null
  const signedAmount = round2(n(payment.amount))
  const amount = round2(Math.abs(signedAmount))
  const status = String(payment.status ?? '').toLowerCase()
  const isRefund = status === 'refunded' || status === 'refund' || signedAmount < 0
  const remove = async () => {
    await removeJournalEntry('payment', paymentId, createdBy ?? null).catch(() => undefined)
    await removeJournalEntry('supplier-payment', paymentId, createdBy ?? null).catch(() => undefined)
    await removeJournalEntry('payment-refund', paymentId, createdBy ?? null).catch(() => undefined)
  }
  const [invoice] = payment.invoice
    ? await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.number, String(payment.invoice))).limit(1)
    : []
  const method = String(payment.method ?? '').toLowerCase()
  const ref = String(payment.ref ?? '')
  const gateway = String(payment.gateway ?? '').toLowerCase()
  const isShopify = Boolean(invoice?.shopifyOrder) || /shopify/.test(method) || ref.startsWith('#')
  const cashAccount = /cash|cod/.test(method) ? ACCOUNT_CODES.cash : ACCOUNT_CODES.bank
  // A credit note writes a negative payment trail so the invoice's collected
  // total can never go above what was billed. It is NOT a money movement: the
  // sales-return journal already reverses revenue, GST and the receivable, so
  // posting this row again would double-count the credit AND credit the bank
  // for cash that never left the account.
  const isCreditNoteTrail = gateway === 'return' || /credit note/.test(method)
  if (isCreditNoteTrail) {
    await remove()
    return null
  }
  if (isRefund) {
    await removeJournalEntry('payment', paymentId, createdBy ?? null).catch(() => undefined)
    await removeJournalEntry('supplier-payment', paymentId, createdBy ?? null).catch(() => undefined)
    if (amount <= 0) return null
    // A refund against a real invoice reverses the receipt (Dr Receivable,
    // Cr Bank). Debiting revenue here would reduce revenue twice when the
    // credit note/return journal already reversed it, and leave the receivable
    // untouched. A refund with no invoice is a goodwill credit, so revenue is
    // the correct debit.
    const debitAccount = payment.invoice ? ACCOUNT_CODES.receivable : ACCOUNT_CODES.salesRevenue
    return upsertJournalEntry({
      date: toIsoDate(payment.date),
      description: `Customer payment refund ${ref || payment.id}`,
      reference: ref || payment.id,
      referenceType: 'payment-refund',
      referenceId: payment.id,
      source: isShopify ? 'shopify' : 'erp',
      createdBy: createdBy ?? null,
      lines: [
        { accountCode: debitAccount, debit: amount, description: `Refund against ${payment.invoice ?? 'customer'}` },
        { accountCode: cashAccount, credit: amount, description: 'Refund paid' },
      ],
    })
  }
  if (!settledStatuses.has(status) || amount <= 0) {
    await remove()
    return null
  }
  await removeJournalEntry('supplier-payment', paymentId, createdBy ?? null).catch(() => undefined)
  await removeJournalEntry('payment-refund', paymentId, createdBy ?? null).catch(() => undefined)
  return upsertJournalEntry({
    date: toIsoDate(payment.date),
    description: `Customer payment ${ref || payment.id}`,
    reference: ref || payment.id,
    referenceType: 'payment',
    referenceId: payment.id,
    source: isShopify ? 'shopify' : 'erp',
    createdBy: createdBy ?? null,
    lines: [
      { accountCode: cashAccount, debit: amount, description: 'Payment received' },
      { accountCode: ACCOUNT_CODES.receivable, credit: amount, description: `Against ${payment.invoice ?? 'customer'}` },
    ],
  })
}

export async function postSupplierPaymentJournal(paymentId: string, createdBy?: string | null) {
  if (!db) return null
  const [payment] = await db.select().from(schema.supplierPayments).where(eq(schema.supplierPayments.id, paymentId)).limit(1)
  if (!payment) return null
  const amount = round2(n(payment.amount))
  if (amount <= 0) {
    await removeJournalEntry('supplier-payment', paymentId, createdBy ?? null).catch(() => undefined)
    return null
  }
  const cashLike = /cash|cod/.test(String(payment.method ?? '').toLowerCase())
  return upsertJournalEntry({
    date: toIsoDate(payment.date),
    description: `Supplier payment ${payment.ref ?? payment.id}`,
    reference: payment.ref ?? payment.id,
    referenceType: 'supplier-payment',
    referenceId: payment.id,
    source: 'erp',
    createdBy: createdBy ?? null,
    lines: [
      { accountCode: ACCOUNT_CODES.payable, debit: amount, description: `Paid ${payment.supplier ?? 'supplier'}`.trim() },
      { accountCode: cashLike ? ACCOUNT_CODES.cash : ACCOUNT_CODES.bank, credit: amount, description: 'Paid out' },
    ],
  })
}

export async function postSalesReturnJournal(returnId: string, createdBy?: string | null) {
  if (!db) return null
  const [returnRow] = await db.select().from(schema.salesReturns).where(eq(schema.salesReturns.id, returnId)).limit(1)
  if (!returnRow) return null
  const status = String(returnRow.status ?? '').toLowerCase()
  const amount = round2(n(returnRow.amount))
  // Only a return whose goods/credit have actually come back may reverse
  // revenue and the receivable. A requested/approved/in-transit RMA — and a
  // pending refund — must not touch the ledger yet; the same status gate is
  // used by the COGS reversal and the operational receivables calculation.
  if (amount <= 0 || !postedReturnStatuses.has(status)) {
    await removeJournalEntry('sales-return', returnId, createdBy ?? null).catch(() => undefined)
    await removeJournalEntry('sales-return-cogs', returnId, createdBy ?? null).catch(() => undefined)
    return null
  }
  let invoice: any = null
  if (returnRow.invoiceId) {
    [invoice] = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, String(returnRow.invoiceId))).limit(1)
  } else if (returnRow.order) {
    const orderKey = String(returnRow.order)
    const byOrder = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.shopifyOrder, orderKey)).limit(1)
    // Manual RMAs may name the invoice number instead of the Shopify order.
    const byNumber = byOrder[0]
      ? []
      : await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.number, orderKey)).limit(1)
    invoice = byOrder[0] ?? byNumber[0] ?? null
  }
  // The receivable this return has to cancel: exactly the `grandTotal +
  // tdsAmount` that the invoice journal debited (above) and outstanding.ts
  // counts as the invoice total. `returnTotals()` credits that figure on a full
  // return, so the pro-rata below reverses 100% of GST, TDS and revenue with
  // no residue — a full credit note lands every account back at zero.
  const base = invoice ? Math.max(amount, 0.01, round2(n(invoice.grandTotal) + n(invoice.tdsAmount))) : amount
  const gstTotal = invoice ? invoiceGstAmount(invoice) : 0
  const gstPortion = invoice ? round2(Math.min(gstTotal, (amount / base) * gstTotal)) : 0
  // A bill that added TDS/TCS put that amount in the receivable and in a tax
  // payable account. Reversing it with the return keeps the tax liability from
  // lingering on the balance sheet (and stops it being buried in revenue).
  const tdsTotal = invoice ? Math.max(0, n(invoice.tdsAmount)) : 0
  const tdsPortion = invoice ? round2(Math.min(tdsTotal, (amount / base) * tdsTotal)) : 0
  const isTcs = String(invoice?.tdsType ?? '').toUpperCase() === 'TCS'
  const revenuePortion = round2(Math.max(0, amount - gstPortion - tdsPortion))
  const isShopify = Boolean(invoice?.shopifyOrder) || returnRow.source === 'shopify' || String(returnRow.order ?? '').startsWith('#')
  const lines: JournalLine[] = [
    { accountCode: ACCOUNT_CODES.salesRevenue, debit: revenuePortion, description: `Sales return ${returnRow.number}` },
  ]
  if (gstPortion > 0) lines.push({ accountCode: ACCOUNT_CODES.gstOutput, debit: gstPortion, description: `GST reversal ${returnRow.number}` })
  if (tdsPortion > 0) {
    lines.push({
      accountCode: isTcs ? ACCOUNT_CODES.tcsPayable : ACCOUNT_CODES.tdsPayable,
      debit: tdsPortion,
      description: `${isTcs ? 'TCS' : 'TDS'} reversal ${returnRow.number}`,
    })
  }
  lines.push({ accountCode: ACCOUNT_CODES.receivable, credit: amount, description: `Credit note ${returnRow.creditNoteNumber || returnRow.number}` })
  const result = await upsertJournalEntry({
    date: toIsoDate(returnRow.date ?? returnRow.receivedAt ?? returnRow.completedAt ?? returnRow.requestedAt),
    description: `${isShopify ? 'Shopify' : 'ERP'} sales return ${returnRow.number}`,
    reference: returnRow.creditNoteNumber || returnRow.number,
    referenceType: 'sales-return',
    referenceId: returnRow.id,
    source: isShopify ? 'shopify' : 'erp',
    createdBy: createdBy ?? null,
    lines,
  })
  await postSalesReturnCogsJournal(returnRow, createdBy)
  return result
}

export async function postPurchaseReturnJournal(returnId: string, createdBy?: string | null) {
  if (!db) return null
  const [returnRow] = await db.select().from(schema.purchaseReturns).where(eq(schema.purchaseReturns.id, returnId)).limit(1)
  if (!returnRow) return null
  const status = String(returnRow.status ?? '').toLowerCase()
  const amount = round2(n(returnRow.amount))
  // Goods only leave stock on "received"; an approved/pending return has not
  // reduced inventory or the supplier payable yet.
  if (amount <= 0 || !['received', 'completed', 'processed', 'refunded'].includes(status)) {
    await removeJournalEntry('purchase-return', returnId, createdBy ?? null).catch(() => undefined)
    return null
  }
  let invoice: any = null
  if (returnRow.invoiceId) {
    [invoice] = await db.select().from(schema.purchaseInvoices).where(eq(schema.purchaseInvoices.id, String(returnRow.invoiceId))).limit(1)
  }
  const gstTotal = invoice ? n(invoice.tax) : 0
  const base = invoice ? Math.max(0.01, n(invoice.total)) : amount
  const gstPortion = invoice ? round2(Math.min(gstTotal, (amount / base) * gstTotal)) : 0
  const inventoryPortion = round2(Math.max(0, amount - gstPortion))
  const lines: JournalLine[] = [
    { accountCode: ACCOUNT_CODES.payable, debit: amount, description: `Purchase return ${returnRow.number}` },
    { accountCode: ACCOUNT_CODES.inventory, credit: inventoryPortion, description: `Stock returned ${returnRow.supplier ?? ''}`.trim() },
  ]
  if (gstPortion > 0) lines.push({ accountCode: ACCOUNT_CODES.gstInput, credit: gstPortion, description: `GST input reversal ${returnRow.number}` })
  return upsertJournalEntry({
    date: toIsoDate(returnRow.date),
    description: `Purchase return ${returnRow.number}`,
    reference: returnRow.number,
    referenceType: 'purchase-return',
    referenceId: returnRow.id,
    source: 'erp',
    createdBy: createdBy ?? null,
    lines,
  })
}

/**
 * Shop currency of the order a refund belongs to — the currency every journal
 * line for that money must be expressed in.
 */
async function refundOrderCurrency(refund: { orderId?: string | null; shopifyOrder?: string | null }): Promise<string | null> {
  if (!db) return null
  try {
    if (refund.orderId) {
      const [row] = await db
        .select({ currency: schema.salesOrders.currency })
        .from(schema.salesOrders)
        .where(eq(schema.salesOrders.id, refund.orderId))
        .limit(1)
      if (row?.currency) return row.currency
    }
    if (refund.shopifyOrder) {
      const [row] = await db
        .select({ currency: schema.salesOrders.currency })
        .from(schema.salesOrders)
        .where(eq(schema.salesOrders.shopifyId, refund.shopifyOrder))
        .limit(1)
      if (row?.currency) return row.currency
    }
  } catch (err) {
    logger.warn({ err, refundId: refund.orderId }, 'could not read the refund order currency')
  }
  return null
}

export async function postRefundJournal(refundId: string, createdBy?: string | null) {
  if (!db) return null
  const [refund] = await db.select().from(schema.refunds).where(eq(schema.refunds.id, refundId)).limit(1)
  if (!refund) return null
  const status = String(refund.status ?? '').toLowerCase()
  if (status !== 'completed') {
    await removeJournalEntry('refund', refundId, createdBy ?? null).catch(() => undefined)
    return null
  }
  // The ledger is denominated in the shop currency. A refund can carry the
  // presentment figure (a CAD refund of a USD order), so normalise it to the
  // order's currency BEFORE any number reaches the journal; a figure we cannot
  // convert is never posted raw.
  const orderCurrency = await refundOrderCurrency(refund)
  const converted = await toShopCurrencyAmount({
    amount: refund.refundedAmount ?? refund.amount,
    currency: refund.currency,
    orderCurrency,
  })
  if (!converted.converted) {
    logger.warn(
      { refundId, refundNumber: refund.number, currency: refund.currency, orderCurrency },
      'refund journal skipped: no exchange rate for the refund currency — add it under Settings → Currencies',
    )
    await removeJournalEntry('refund', refundId, createdBy ?? null).catch(() => undefined)
    return null
  }
  const amount = converted.amount
  if (amount <= 0) {
    await removeJournalEntry('refund', refundId, createdBy ?? null).catch(() => undefined)
    return null
  }
  const cashLike = /cash|cod/.test(String(refund.paymentMethod ?? refund.gateway ?? '').toLowerCase())
  const source = refund.source === 'shopify' ? 'shopify' : 'erp'
  // A refund tied to an accepted return settles the credit balance that the
  // return journal created (Dr Receivable, Cr Bank). An unlinked refund is a
  // goodwill credit, so revenue is reduced directly. Debiting revenue in both
  // cases would understate revenue twice for a normal return+refund.
  const debitAccount = refund.returnId ? ACCOUNT_CODES.receivable : ACCOUNT_CODES.salesRevenue
  return upsertJournalEntry({
    date: toIsoDate(refund.processedAt ?? refund.createdAt),
    description: `${source === 'shopify' ? 'Shopify' : 'ERP'} refund ${refund.number}`,
    reference: refund.shopifyRefundId || refund.number,
    referenceType: 'refund',
    referenceId: refund.id,
    source,
    createdBy: createdBy ?? null,
    lines: [
      { accountCode: debitAccount, debit: amount, description: `Refund ${refund.number}` },
      { accountCode: cashLike ? ACCOUNT_CODES.cash : ACCOUNT_CODES.bank, credit: amount, description: `Refund paid ${refund.shopifyRefundId || refund.number}` },
    ],
  })
}

export async function removeExpenseJournal(expenseId: string, createdBy?: string | null) {
  return removeJournalEntry('expense', expenseId, createdBy ?? null)
}

export async function removePaymentJournal(paymentId: string, createdBy?: string | null) {
  const removedPayment = await removeJournalEntry('payment', paymentId, createdBy ?? null)
  const removedSupplier = await removeJournalEntry('supplier-payment', paymentId, createdBy ?? null)
  const removedRefund = await removeJournalEntry('payment-refund', paymentId, createdBy ?? null)
  return removedPayment || removedSupplier || removedRefund
}
