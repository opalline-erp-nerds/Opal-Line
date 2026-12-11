import { db, schema } from '../db/client'
import {
  postExpenseJournal,
  postPaymentJournal,
  postPurchaseInvoiceJournal,
  postPurchaseReturnJournal,
  postRefundJournal,
  postSalesInvoiceJournal,
  postSalesReturnJournal,
  postSupplierPaymentJournal,
} from './postings'

export interface JournalReconciliationResult {
  scanned: number
  changed: number
  failed: number
}

const BATCH_SIZE = 1000
let cursor = 0
let inFlight: Promise<JournalReconciliationResult> | null = null

async function reconcile<T>(
  rows: T[],
  run: (row: T) => Promise<{ created?: boolean; replaced?: boolean } | null>,
): Promise<{ scanned: number; changed: number; failed: number }> {
  let changed = 0
  let failed = 0
  for (const row of rows) {
    try {
      const result = await run(row)
      if (result?.created || result?.replaced) changed++
    } catch {
      failed++
    }
  }
  return { scanned: rows.length, changed, failed }
}

async function runReconciliation(): Promise<JournalReconciliationResult> {
  if (!db) return { scanned: 0, changed: 0, failed: 0 }
  const [invoices, purchases, expenses, payments, supplierPayments, salesReturns, purchaseReturns, refunds] = await Promise.all([
    db.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.purchaseInvoices.id }).from(schema.purchaseInvoices).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.expenses.id }).from(schema.expenses).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.payments.id }).from(schema.payments).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.supplierPayments.id }).from(schema.supplierPayments).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.salesReturns.id }).from(schema.salesReturns).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.purchaseReturns.id }).from(schema.purchaseReturns).limit(BATCH_SIZE).offset(cursor),
    db.select({ id: schema.refunds.id }).from(schema.refunds).limit(BATCH_SIZE).offset(cursor),
  ])
  const largestBatch = Math.max(invoices.length, purchases.length, expenses.length, payments.length, supplierPayments.length, salesReturns.length, purchaseReturns.length, refunds.length)
  cursor = largestBatch < BATCH_SIZE ? 0 : cursor + BATCH_SIZE
  const batches = [
    await reconcile(invoices, (row) => postSalesInvoiceJournal(row.id)),
    await reconcile(purchases, (row) => postPurchaseInvoiceJournal(row.id)),
    await reconcile(expenses, (row) => postExpenseJournal(row.id)),
    await reconcile(payments, (row) => postPaymentJournal(row.id)),
    await reconcile(supplierPayments, (row) => postSupplierPaymentJournal(row.id)),
    await reconcile(salesReturns, (row) => postSalesReturnJournal(row.id)),
    await reconcile(purchaseReturns, (row) => postPurchaseReturnJournal(row.id)),
    await reconcile(refunds, (row) => postRefundJournal(row.id)),
  ]
  return batches.reduce(
    (total, batch) => ({
      scanned: total.scanned + batch.scanned,
      changed: total.changed + batch.changed,
      failed: total.failed + batch.failed,
    }),
    { scanned: 0, changed: 0, failed: 0 },
  )
}

export async function reconcileAccountingJournals(): Promise<JournalReconciliationResult> {
  if (inFlight) return inFlight
  inFlight = runReconciliation().finally(() => { inFlight = null })
  return inFlight
}
