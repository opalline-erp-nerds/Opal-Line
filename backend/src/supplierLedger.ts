import { eq, or, sql, type AnyColumn } from 'drizzle-orm'
import { db, schema } from './db/client'
import {
  allocationPaidByInvoice,
  paidOnInvoice,
  supplierName,
  supplierPayablesFromRows,
  type PayableInvoiceLike,
  type PayableReturnLike,
} from './payables'

const round2 = (value: unknown) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0
}

const INACTIVE_INVOICE_STATUSES = new Set(['cancelled', 'void', 'draft', 'refunded'])
const INACTIVE_RETURN_STATUSES = new Set(['cancelled', 'rejected', 'pending', 'approved'])

export interface SupplierPaymentLike {
  id?: unknown
  ref?: unknown
  supplier?: unknown
  amount?: unknown
  method?: unknown
  date?: unknown
  note?: unknown
}

export interface SupplierAllocationLike {
  paymentId?: unknown
  invoiceId?: unknown
  invoiceNumber?: unknown
  amount?: unknown
}

export interface SupplierLedgerLine {
  date: string | null
  kind: 'opening' | 'invoice' | 'payment' | 'return'
  particular: string
  ref: string
  debit: number
  credit: number
  balance: number
}

export interface SupplierLedger {
  invoicedTotal: number
  paid: number
  credits: number
  outstanding: number
  invoiceCount: number
  opening: number
  closing: number
  lines: SupplierLedgerLine[]
}

export interface SupplierPurchaseCounts {
  invoices: number
  orders: number
  returns: number
  payments: number
}

interface RawLine {
  date: string | null
  kind: 'invoice' | 'payment' | 'return'
  particular: string
  ref: string
  debit: number
  credit: number
}

function day(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10)
  const text = String(value ?? '').trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}

function grossOf(row: PayableInvoiceLike): number {
  return round2(Math.max(0, round2(row.total) + round2(row.tcsAmount)))
}

function activeInvoice(row: PayableInvoiceLike): boolean {
  return !INACTIVE_INVOICE_STATUSES.has(String(row.status ?? '').toLowerCase()) && grossOf(row) > 0.005
}

function activeReturn(row: PayableReturnLike): boolean {
  return !INACTIVE_RETURN_STATUSES.has(String(row.status ?? '').toLowerCase()) && round2(row.amount) > 0.005
}

function sameSupplier(value: unknown, wanted: string): boolean {
  return supplierName(value).toLowerCase() === wanted
}

/**
 * Purchase ledger for one supplier.
 *
 * Debits are purchase invoices. Credits are the amount Purchase already treats
 * as paid and the returns it already applies. The closing balance with no date
 * window is that supplier's purchase outstanding.
 */
export function buildSupplierLedger(input: {
  supplier: string
  invoices: PayableInvoiceLike[]
  payments?: SupplierPaymentLike[]
  allocations?: SupplierAllocationLike[]
  returns?: Array<PayableReturnLike & { date?: unknown }>
  from?: string | null
  to?: string | null
}): SupplierLedger {
  const label = supplierName(input.supplier)
  const wanted = label.toLowerCase()
  const empty: SupplierLedger = {
    invoicedTotal: 0,
    paid: 0,
    credits: 0,
    outstanding: 0,
    invoiceCount: 0,
    opening: 0,
    closing: 0,
    lines: [],
  }
  if (!wanted) return empty

  const invoices = input.invoices
    .filter((row) => sameSupplier(row.supplier, wanted))
    .map((row) => ({ ...row, supplier: label }))
  const returns = (input.returns ?? [])
    .filter((row) => sameSupplier(row.supplier, wanted))
    .map((row) => ({ ...row, supplier: label }))
  const payments = (input.payments ?? []).filter((row) => sameSupplier(row.supplier, wanted))
  const paymentById = new Map(payments.map((row) => [String(row.id ?? ''), row]))
  const allocations = (input.allocations ?? []).filter((row) => paymentById.has(String(row.paymentId ?? '')))
  const paidByInvoice = allocationPaidByInvoice(allocations)
  const summary = supplierPayablesFromRows(invoices, paidByInvoice, returns)
  const entry = summary.suppliers.find((row) => supplierName(row.supplier).toLowerCase() === wanted)

  const invoiceCredits = new Map<string, number>()
  const unlinked: Array<{ number: string; date: string | null; remaining: number }> = []
  for (const row of returns) {
    if (!activeReturn(row)) continue
    const amount = round2(row.amount)
    if (row.invoiceId) {
      const key = String(row.invoiceId)
      invoiceCredits.set(key, round2((invoiceCredits.get(key) ?? 0) + amount))
    } else {
      unlinked.push({ number: String(row.number ?? ''), date: day(row.date), remaining: amount })
    }
  }
  unlinked.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.number.localeCompare(b.number))
  let supplierCredit = round2(unlinked.reduce((sum, row) => sum + row.remaining, 0))

  const linkedReturns = returns
    .filter((row) => activeReturn(row) && row.invoiceId)
    .map((row) => ({
      invoiceId: String(row.invoiceId),
      number: String(row.number ?? ''),
      date: day(row.date),
      remaining: round2(row.amount),
    }))
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.number.localeCompare(b.number))

  const usedAllocations = new Set<number>()
  const raw: RawLine[] = []
  const ordered = invoices.filter(activeInvoice).sort((a, b) =>
    String(a.date ?? '').localeCompare(String(b.date ?? ''))
    || String(a.number ?? '').localeCompare(String(b.number ?? ''))
    || String(a.id ?? '').localeCompare(String(b.id ?? '')),
  )

  for (const row of ordered) {
    const id = String(row.id ?? '')
    const number = String(row.number ?? '')
    const rowCredit = round2(invoiceCredits.get(id) ?? 0)
    const paid = paidOnInvoice(row, paidByInvoice, rowCredit)
    const beforeCredits = round2(Math.max(0, grossOf(row) - paid))
    const invoiceCredit = round2(Math.min(beforeCredits, rowCredit))
    const appliedUnlinked = round2(Math.min(round2(beforeCredits - invoiceCredit), supplierCredit))
    supplierCredit = round2(supplierCredit - appliedUnlinked)

    raw.push({
      date: day(row.date),
      kind: 'invoice',
      particular: 'Purchase invoice',
      ref: number,
      debit: grossOf(row),
      credit: 0,
    })

    let cashLeft = paid
    allocations.forEach((allocation, index) => {
      if (cashLeft <= 0.005 || usedAllocations.has(index)) return
      const keys = new Set([String(allocation.invoiceId ?? ''), String(allocation.invoiceNumber ?? '')].filter(Boolean))
      if (!keys.has(id) && !keys.has(number)) return
      const take = round2(Math.min(round2(allocation.amount), cashLeft))
      if (take <= 0) return
      usedAllocations.add(index)
      cashLeft = round2(cashLeft - take)
      const payment = paymentById.get(String(allocation.paymentId ?? ''))
      const method = String(payment?.method ?? '').trim()
      raw.push({
        date: day(payment?.date) ?? day(row.date),
        kind: 'payment',
        particular: method ? `Payment · ${method}` : 'Payment',
        ref: String(payment?.ref ?? ''),
        debit: 0,
        credit: take,
      })
    })
    if (cashLeft > 0.005) {
      raw.push({
        date: day(row.date),
        kind: 'payment',
        particular: 'Paid on bill',
        ref: number,
        debit: 0,
        credit: cashLeft,
      })
    }

    let linkedLeft = invoiceCredit
    for (const credit of linkedReturns) {
      if (linkedLeft <= 0.005) break
      if (credit.invoiceId !== id || credit.remaining <= 0.005) continue
      const take = round2(Math.min(credit.remaining, linkedLeft))
      credit.remaining = round2(credit.remaining - take)
      linkedLeft = round2(linkedLeft - take)
      raw.push({
        date: credit.date ?? day(row.date),
        kind: 'return',
        particular: 'Purchase return',
        ref: credit.number,
        debit: 0,
        credit: take,
      })
    }

    let unlinkedLeft = appliedUnlinked
    for (const credit of unlinked) {
      if (unlinkedLeft <= 0.005) break
      if (credit.remaining <= 0.005) continue
      const take = round2(Math.min(credit.remaining, unlinkedLeft))
      credit.remaining = round2(credit.remaining - take)
      unlinkedLeft = round2(unlinkedLeft - take)
      raw.push({
        date: credit.date ?? day(row.date),
        kind: 'return',
        particular: 'Purchase return',
        ref: credit.number,
        debit: 0,
        credit: take,
      })
    }
  }

  const kindOrder = { invoice: 0, payment: 1, return: 2 }
  raw.sort((a, b) =>
    (a.date ?? '').localeCompare(b.date ?? '')
    || kindOrder[a.kind] - kindOrder[b.kind]
    || a.ref.localeCompare(b.ref),
  )

  let running = 0
  const full: SupplierLedgerLine[] = raw.map((line) => {
    running = round2(running + line.debit - line.credit)
    return { ...line, balance: running }
  })

  const from = day(input.from)
  const to = day(input.to)
  const prior = full.filter((line) => from && line.date && line.date < from)
  const visible = full.filter((line) => {
    if (from && line.date && line.date < from) return false
    if (to && line.date && line.date > to) return false
    return true
  })
  const opening = round2(prior.reduce((sum, line) => sum + line.debit - line.credit, 0))
  let balance = opening
  const lines: SupplierLedgerLine[] = []
  if (from) {
    lines.push({
      date: from,
      kind: 'opening',
      particular: 'Opening balance',
      ref: '',
      debit: 0,
      credit: 0,
      balance: opening,
    })
  }
  for (const line of visible) {
    balance = round2(balance + line.debit - line.credit)
    lines.push({ ...line, balance })
  }

  return {
    invoicedTotal: entry?.invoicedTotal ?? 0,
    paid: entry?.paid ?? 0,
    credits: entry?.credits ?? 0,
    outstanding: entry?.outstanding ?? 0,
    invoiceCount: entry?.invoiceCount ?? 0,
    opening,
    closing: lines.length > 0 ? lines[lines.length - 1].balance : opening,
    lines,
  }
}

export function supplierDeleteError(counts: SupplierPurchaseCounts): string | null {
  const parts: string[] = []
  const add = (count: number, one: string, many: string) => {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`)
  }
  add(counts.invoices, 'purchase invoice', 'purchase invoices')
  add(counts.orders, 'purchase order', 'purchase orders')
  add(counts.returns, 'purchase return', 'purchase returns')
  add(counts.payments, 'supplier payment', 'supplier payments')
  if (parts.length === 0) return null
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `This supplier cannot be deleted because they have ${list}.`
}

async function namedCount(rows: Promise<Array<{ count: number }>>): Promise<number> {
  const [row] = await rows
  return Number(row?.count ?? 0)
}

/** Bills, orders, returns and payments that block deleting this supplier. */
export async function countSupplierPurchases(id: string, name: string): Promise<SupplierPurchaseCounts> {
  const empty: SupplierPurchaseCounts = { invoices: 0, orders: 0, returns: 0, payments: 0 }
  if (!db) return empty
  const key = supplierName(name).toLowerCase()
  const nameIs = (column: AnyColumn) => sql`lower(btrim(coalesce(${column}, ''))) = ${key}`
  const [invoices, returns, payments, orders] = await Promise.all([
    key ? namedCount(db.select({ count: sql<number>`count(*)::int` }).from(schema.purchaseInvoices).where(nameIs(schema.purchaseInvoices.supplier))) : 0,
    key ? namedCount(db.select({ count: sql<number>`count(*)::int` }).from(schema.purchaseReturns).where(nameIs(schema.purchaseReturns.supplier))) : 0,
    key ? namedCount(db.select({ count: sql<number>`count(*)::int` }).from(schema.supplierPayments).where(nameIs(schema.supplierPayments.supplier))) : 0,
    namedCount(db.select({ count: sql<number>`count(*)::int` }).from(schema.purchaseOrders).where(
      key
        ? or(eq(schema.purchaseOrders.supplierId, id), nameIs(schema.purchaseOrders.supplier))
        : eq(schema.purchaseOrders.supplierId, id),
    )),
  ])
  return { invoices, orders, returns, payments }
}
