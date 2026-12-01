import { eq, sql } from 'drizzle-orm'
import { db, schema } from './db/client'

const round2 = (value: unknown) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0
}

const INACTIVE_INVOICE_STATUSES = new Set(['cancelled', 'void', 'draft', 'refunded'])
// An approved return is a decision, not yet a credit: stock only leaves on
// "received", so neither the ledger nor the payable balance may move before it.
const INACTIVE_RETURN_STATUSES = new Set(['cancelled', 'rejected', 'pending', 'approved'])

export interface PayableInvoiceLike {
  id?: unknown
  number?: unknown
  supplier?: unknown
  status?: string | null
  date?: string | null
  total?: unknown
  tcsAmount?: unknown
  paidAmount?: unknown
}

export interface PayableReturnLike {
  id?: unknown
  number?: unknown
  supplier?: unknown
  invoiceId?: unknown
  status?: string | null
  amount?: unknown
}

export interface SupplierPayable {
  supplier: string
  invoiceCount: number
  invoicedTotal: number
  paid: number
  credits: number
  outstanding: number
  oldestDate: string | null
}

export interface PayablesSummary {
  outstanding: number
  paid: number
  invoicedTotal: number
  invoiceCount: number
  credits: number
  suppliers: SupplierPayable[]
}

export const supplierName = (value: unknown) => String(value ?? '').trim() || 'Unknown'

const payableKey = (row: { id?: unknown; number?: unknown }) => String(row.id ?? row.number ?? '')

const invoiceGross = (row: PayableInvoiceLike) => round2(Math.max(0, round2(row.total) + round2(row.tcsAmount)))

const isPaidInvoice = (row: PayableInvoiceLike) => {
  const status = String(row.status ?? '').toLowerCase()
  return status === 'paid' || status === 'settled'
}

const isActiveInvoice = (row: PayableInvoiceLike) =>
  !INACTIVE_INVOICE_STATUSES.has(String(row.status ?? '').toLowerCase()) && invoiceGross(row) > 0.005

const isActiveReturn = (row: PayableReturnLike) =>
  !INACTIVE_RETURN_STATUSES.has(String(row.status ?? '').toLowerCase()) && round2(row.amount) > 0.005

/**
 * Paid amount per invoice key, from supplier-payment allocations. An
 * allocation stores both the invoice id and its display number, which are
 * often the same string; each DISTINCT key receives the amount exactly once so
 * the same payment can never be counted twice.
 */
export function allocationPaidByInvoice(
  rows: Array<{ invoiceId?: unknown; invoiceNumber?: unknown; amount?: unknown }>,
): Map<string, number> {
  const paidByInvoice = new Map<string, number>()
  for (const row of rows) {
    const amount = round2(row.amount)
    if (amount <= 0) continue
    const keys = new Set([String(row.invoiceId ?? ''), String(row.invoiceNumber ?? '')].filter(Boolean))
    for (const key of keys) {
      paidByInvoice.set(key, round2((paidByInvoice.get(key) ?? 0) + amount))
    }
  }
  return paidByInvoice
}

export function paidOnInvoice(
  row: PayableInvoiceLike,
  paidByInvoice: Map<string, number>,
  credit = 0,
): number {
  const gross = invoiceGross(row)
  // A settled invoice has no cash left to collect, but an accepted return
  // still reduces how much of it the supplier was actually paid for: report
  // the credit separately instead of pretending the full gross was cash.
  if (isPaidInvoice(row)) return round2(Math.max(0, gross - Math.min(gross, round2(credit))))
  const recorded = round2(row.paidAmount)
  const ledger = Math.max(
    round2(paidByInvoice.get(payableKey(row))),
    round2(paidByInvoice.get(String(row.number ?? ''))),
  )
  return round2(Math.min(gross, Math.max(0, Math.max(recorded, ledger))))
}

export function invoicePayable(row: PayableInvoiceLike, paidByInvoice: Map<string, number> = new Map(), credit = 0): number {
  const gross = invoiceGross(row)
  const paid = paidOnInvoice(row, paidByInvoice, credit)
  return round2(Math.min(gross, Math.max(0, gross - paid - round2(credit))))
}

export function supplierPayablesFromRows(
  invoices: PayableInvoiceLike[],
  paidByInvoice: Map<string, number> = new Map(),
  returns: PayableReturnLike[] = [],
): PayablesSummary {
  const invoiceCredits = new Map<string, number>()
  const supplierCredits = new Map<string, number>()
  for (const row of returns) {
    if (!isActiveReturn(row)) continue
    const amount = round2(row.amount)
    if (row.invoiceId) {
      const key = String(row.invoiceId)
      invoiceCredits.set(key, round2((invoiceCredits.get(key) ?? 0) + amount))
    } else {
      const key = supplierName(row.supplier)
      supplierCredits.set(key, round2((supplierCredits.get(key) ?? 0) + amount))
    }
  }

  const grouped = new Map<string, PayableInvoiceLike[]>()
  for (const row of invoices) {
    if (!isActiveInvoice(row)) continue
    const supplier = supplierName(row.supplier)
    grouped.set(supplier, [...(grouped.get(supplier) ?? []), row])
  }

  const suppliers: SupplierPayable[] = []
  for (const [supplier, rows] of grouped) {
    const entry: SupplierPayable = {
      supplier,
      invoiceCount: 0,
      invoicedTotal: 0,
      paid: 0,
      credits: 0,
      outstanding: 0,
      oldestDate: null,
    }
    let supplierCredit = round2(supplierCredits.get(supplier))
    const ordered = [...rows].sort((a, b) =>
      String(a.date ?? '').localeCompare(String(b.date ?? ''))
      || String(a.number ?? '').localeCompare(String(b.number ?? ''))
      || payableKey(a).localeCompare(payableKey(b)),
    )
    for (const row of ordered) {
      const gross = invoiceGross(row)
      const rowCredit = round2(invoiceCredits.get(payableKey(row)))
      const paid = paidOnInvoice(row, paidByInvoice, rowCredit)
      const beforeCredits = round2(Math.max(0, gross - paid))
      const invoiceCredit = Math.min(beforeCredits, rowCredit)
      let remaining = round2(beforeCredits - invoiceCredit)
      const appliedSupplierCredit = Math.min(remaining, supplierCredit)
      remaining = round2(remaining - appliedSupplierCredit)
      supplierCredit = round2(supplierCredit - appliedSupplierCredit)
      const credits = round2(invoiceCredit + appliedSupplierCredit)
      const oldestDate = row.date ? String(row.date).slice(0, 10) : null
      entry.invoiceCount += 1
      entry.invoicedTotal = round2(entry.invoicedTotal + gross)
      entry.paid = round2(entry.paid + paid)
      entry.credits = round2(entry.credits + credits)
      entry.outstanding = round2(entry.outstanding + remaining)
      entry.oldestDate = !entry.oldestDate || (oldestDate && oldestDate < entry.oldestDate) ? oldestDate : entry.oldestDate
    }
    if (entry.invoiceCount > 0) suppliers.push(entry)
  }

  suppliers.sort((a, b) => b.outstanding - a.outstanding || a.supplier.localeCompare(b.supplier))
  return {
    outstanding: round2(suppliers.reduce((sum, row) => sum + row.outstanding, 0)),
    paid: round2(suppliers.reduce((sum, row) => sum + row.paid, 0)),
    invoicedTotal: round2(suppliers.reduce((sum, row) => sum + row.invoicedTotal, 0)),
    invoiceCount: suppliers.reduce((sum, row) => sum + row.invoiceCount, 0),
    credits: round2(suppliers.reduce((sum, row) => sum + row.credits, 0)),
    suppliers,
  }
}

export async function payableSummary(): Promise<PayablesSummary> {
  const empty: PayablesSummary = { outstanding: 0, paid: 0, invoicedTotal: 0, invoiceCount: 0, credits: 0, suppliers: [] }
  if (!db) return empty
  const [invoices, allocations, returns] = await Promise.all([
    db.select({
      id: schema.purchaseInvoices.id,
      number: schema.purchaseInvoices.number,
      supplier: schema.purchaseInvoices.supplier,
      status: schema.purchaseInvoices.status,
      date: schema.purchaseInvoices.date,
      total: schema.purchaseInvoices.total,
      tcsAmount: schema.purchaseInvoices.tcsAmount,
      paidAmount: schema.purchaseInvoices.paidAmount,
    }).from(schema.purchaseInvoices),
    db.select({
      invoiceId: schema.supplierPaymentAllocations.invoiceId,
      invoiceNumber: schema.supplierPaymentAllocations.invoiceNumber,
      amount: schema.supplierPaymentAllocations.amount,
    })
      .from(schema.supplierPaymentAllocations)
      .innerJoin(schema.supplierPayments, eq(schema.supplierPayments.id, schema.supplierPaymentAllocations.paymentId))
      .where(sql`coalesce(${schema.supplierPaymentAllocations.amount}, 0) > 0`),
    db.select({
      id: schema.purchaseReturns.id,
      number: schema.purchaseReturns.number,
      supplier: schema.purchaseReturns.supplier,
      invoiceId: schema.purchaseReturns.invoiceId,
      status: schema.purchaseReturns.status,
      amount: schema.purchaseReturns.amount,
    }).from(schema.purchaseReturns),
  ])
  return supplierPayablesFromRows(invoices, allocationPaidByInvoice(allocations), returns)
}
