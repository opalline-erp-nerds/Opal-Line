/**
 * One supplier's purchases, returns and payments for the Supplier Summary
 * view. Totals use the amounts saved on the documents. Outstanding is
 * purchases − returns − payments; a negative result is supplier credit.
 *
 * A payment stored on the bill (`paidAmount`) and the same payment in the
 * supplier-payment ledger are the same money, so the paid total is the
 * higher of the two, never the sum.
 */

const CLOSED_INVOICE = new Set(['cancelled', 'void', 'draft', 'refunded'])
/** Same rule as payables: only a received return is money back. */
const INACTIVE_RETURN = new Set(['cancelled', 'rejected', 'pending', 'approved'])

export interface SupplierViewPurchaseLine {
  invoiceId: string
  billNo: string
  date: string | null
  status: string
  product: string
  sku: string
  qty: number
  weight: number
  /** Not stored on the purchase line. */
  purity: null
  rate: number
  /** Not stored on the purchase line. Making is not part of the saved cost. */
  makingCharge: null
  taxable: number
  cgst: number
  sgst: number
  igst: number
  gstType: 'IGST' | 'CGST + SGST' | ''
  total: number
  returnedQty: number
  paid: number
  balance: number
}

export interface SupplierViewReturnLine {
  returnId: string
  returnNo: string
  date: string | null
  status: string
  /** Counts toward the return total only when the return was received. */
  counts: boolean
  invoiceNumber: string
  product: string
  sku: string
  qty: number
  weight: number
  /** Typed on the entry screen for print only; never saved. */
  reason: null
  amount: number
}

export interface SupplierViewPayment {
  paymentId: string
  date: string | null
  invoiceNumber: string
  mode: string
  reference: string
  amount: number
}

export interface SupplierStatement {
  purchases: SupplierViewPurchaseLine[]
  returns: SupplierViewReturnLine[]
  payments: SupplierViewPayment[]
  summary: {
    totalPurchase: number
    totalReturn: number
    netPurchase: number
    totalPaid: number
    /** Signed. Negative means the supplier owes the shop. */
    outstanding: number
    supplierCredit: boolean
    purchasedQty: number
    purchasedWeight: number
    returnedQty: number
    returnedWeight: number
  }
}

interface InvoiceRow {
  id: string
  number?: string | null
  status?: string | null
  date?: string | Date | null
  total?: number | null
  tcsAmount?: number | null
  paidAmount?: number | null
  cgst?: number | null
  sgst?: number | null
  igst?: number | null
}

interface ItemRow {
  invoiceId?: string | null
  returnId?: string | null
  product?: string | null
  sku?: string | null
  qty?: number | null
  weight?: number | null
  rate?: number | null
  cost?: number | null
  tax?: number | null
  amount?: number | null
}

interface ReturnRow {
  id: string
  number?: string | null
  status?: string | null
  date?: string | Date | null
  amount?: number | null
  invoiceId?: string | null
}

interface PaymentRow {
  id: string
  ref?: string | null
  amount?: number | null
  method?: string | null
  date?: string | Date | null
}

interface AllocationRow {
  paymentId?: string | null
  invoiceId?: string | null
  invoiceNumber?: string | null
  amount?: number | null
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function num(value: number | null | undefined): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

function asDate(value: string | Date | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return String(value)
}

function activeInvoice(invoice: InvoiceRow): boolean {
  return !CLOSED_INVOICE.has(String(invoice.status ?? '').toLowerCase())
}

function returnCounts(row: ReturnRow): boolean {
  return !INACTIVE_RETURN.has(String(row.status ?? '').toLowerCase()) && num(row.amount) > 0.005
}

function gross(invoice: InvoiceRow): number {
  return round2(Math.max(0, num(invoice.total) + num(invoice.tcsAmount)))
}

function paymentMode(method: string): string {
  const value = method.trim().toLowerCase()
  if (value === 'cash') return 'Cash'
  if (value === 'upi') return 'UPI'
  if (value === 'bank' || value === 'bank-transfer' || value === 'bank transfer') return 'Bank'
  return method.trim()
}

function lineGst(invoice: InvoiceRow, tax: number): { cgst: number; sgst: number; igst: number; gstType: SupplierViewPurchaseLine['gstType'] } {
  if (num(invoice.igst) > 0) return { cgst: 0, sgst: 0, igst: round2(tax), gstType: 'IGST' }
  if (num(invoice.cgst) > 0 || num(invoice.sgst) > 0) {
    const cgst = round2(tax / 2)
    return { cgst, sgst: round2(tax - cgst), igst: 0, gstType: 'CGST + SGST' }
  }
  return { cgst: 0, sgst: 0, igst: 0, gstType: '' }
}

function lineKey(item: { sku?: string | null; product?: string | null }): string {
  return String(item.sku ?? '').trim().toLowerCase() || String(item.product ?? '').trim().toLowerCase()
}

export function buildSupplierStatement(input: {
  invoices: InvoiceRow[]
  items: ItemRow[]
  returns: ReturnRow[]
  returnItems: ItemRow[]
  payments: PaymentRow[]
  allocations: AllocationRow[]
}): SupplierStatement {
  const invoiceNo = new Map(input.invoices.map((row) => [row.id, String(row.number ?? '')]))
  const itemsByInvoice = new Map<string, ItemRow[]>()
  for (const item of input.items) {
    const id = String(item.invoiceId ?? '')
    if (!id) continue
    const list = itemsByInvoice.get(id) ?? []
    list.push(item)
    itemsByInvoice.set(id, list)
  }
  const itemsByReturn = new Map<string, ItemRow[]>()
  for (const item of input.returnItems) {
    const id = String(item.returnId ?? '')
    if (!id) continue
    const list = itemsByReturn.get(id) ?? []
    list.push(item)
    itemsByReturn.set(id, list)
  }

  const returnedQty = new Map<string, number>()
  const returnedWeight = new Map<string, number>()
  const returnedAmountByInvoice = new Map<string, number>()
  for (const ret of input.returns) {
    if (!returnCounts(ret) || !ret.invoiceId) continue
    const invoiceId = String(ret.invoiceId)
    returnedAmountByInvoice.set(invoiceId, round2((returnedAmountByInvoice.get(invoiceId) ?? 0) + num(ret.amount)))
    for (const item of itemsByReturn.get(ret.id) ?? []) {
      const key = `${invoiceId}\n${lineKey(item)}`
      returnedQty.set(key, (returnedQty.get(key) ?? 0) + num(item.qty))
      returnedWeight.set(key, round2((returnedWeight.get(key) ?? 0) + num(item.weight)))
    }
  }

  const paidByInvoice = new Map<string, number>()
  for (const row of input.allocations) {
    const amount = num(row.amount)
    if (amount <= 0) continue
    const keys = new Set([String(row.invoiceId ?? ''), String(row.invoiceNumber ?? '')].filter(Boolean))
    for (const key of keys) {
      paidByInvoice.set(key, round2((paidByInvoice.get(key) ?? 0) + amount))
    }
  }

  const purchases: SupplierViewPurchaseLine[] = []
  let purchasedQty = 0
  let purchasedWeight = 0
  let totalPurchase = 0
  let invoicePaid = 0
  for (const invoice of input.invoices) {
    const open = activeInvoice(invoice)
    const invoiceGross = gross(invoice)
    const recorded = round2(Math.max(
      num(invoice.paidAmount),
      paidByInvoice.get(invoice.id) ?? 0,
      paidByInvoice.get(String(invoice.number ?? '')) ?? 0,
    ))
    const credit = returnedAmountByInvoice.get(invoice.id) ?? 0
    const paid = open ? recorded : 0
    const balance = open ? round2(invoiceGross - credit - paid) : 0
    if (open) {
      totalPurchase = round2(totalPurchase + invoiceGross)
      invoicePaid = round2(invoicePaid + paid)
    }
    const source = itemsByInvoice.get(invoice.id) ?? []
    const lines = source.length > 0 ? source : [null]
    const seen = new Map<string, number>()
    lines.forEach((item, index) => {
      const key = item ? `${invoice.id}\n${lineKey(item)}` : ''
      const count = (seen.get(key) ?? 0) + 1
      seen.set(key, count)
      const later = key ? lines.slice(index + 1).some((other) => other && `${invoice.id}\n${lineKey(other)}` === key) : false
      const poolQty = key ? (returnedQty.get(key) ?? 0) : 0
      const takeQty = !key ? 0 : later ? Math.min(num(item?.qty), poolQty) : poolQty
      if (key) returnedQty.set(key, round2(poolQty - takeQty))
      const gst = lineGst(invoice, num(item?.tax))
      if (open && item) {
        purchasedQty += num(item.qty)
        purchasedWeight = round2(purchasedWeight + num(item.weight))
      }
      purchases.push({
        invoiceId: invoice.id,
        billNo: String(invoice.number ?? ''),
        date: asDate(invoice.date),
        status: String(invoice.status ?? ''),
        product: String(item?.product ?? ''),
        sku: String(item?.sku ?? ''),
        qty: num(item?.qty),
        weight: num(item?.weight),
        purity: null,
        rate: num(item?.rate),
        makingCharge: null,
        taxable: num(item?.cost),
        ...gst,
        total: num(item?.amount),
        returnedQty: takeQty,
        paid,
        balance,
      })
    })
  }

  const returns: SupplierViewReturnLine[] = []
  let totalReturn = 0
  let returnedQtyTotal = 0
  let returnedWeightTotal = 0
  for (const ret of input.returns) {
    const counts = returnCounts(ret)
    const source = itemsByReturn.get(ret.id) ?? []
    const lines = source.length > 0 ? source : [{ amount: ret.amount }]
    if (counts) totalReturn = round2(totalReturn + num(ret.amount))
    for (const item of lines) {
      if (counts && item) {
        returnedQtyTotal += num(item.qty)
        returnedWeightTotal = round2(returnedWeightTotal + num(item.weight))
      }
      returns.push({
        returnId: ret.id,
        returnNo: String(ret.number ?? ''),
        date: asDate(ret.date),
        status: String(ret.status ?? ''),
        counts,
        invoiceNumber: ret.invoiceId ? (invoiceNo.get(String(ret.invoiceId)) ?? '') : '',
        product: String(item?.product ?? ''),
        sku: String(item?.sku ?? ''),
        qty: num(item?.qty),
        weight: num(item?.weight),
        reason: null,
        amount: num(item?.amount ?? (source.length === 0 ? ret.amount : 0)),
      })
    }
  }

  const allocationsByPayment = new Map<string, AllocationRow[]>()
  for (const row of input.allocations) {
    const id = String(row.paymentId ?? '')
    if (!id) continue
    const list = allocationsByPayment.get(id) ?? []
    list.push(row)
    allocationsByPayment.set(id, list)
  }
  const payments: SupplierViewPayment[] = []
  let ledgerPaid = 0
  for (const payment of input.payments) {
    const amount = num(payment.amount)
    ledgerPaid = round2(ledgerPaid + amount)
    const parts = allocationsByPayment.get(payment.id) ?? []
    if (parts.length === 0) {
      payments.push({
        paymentId: payment.id,
        date: asDate(payment.date),
        invoiceNumber: '',
        mode: paymentMode(String(payment.method ?? '')),
        reference: String(payment.ref ?? ''),
        amount,
      })
      continue
    }
    let used = 0
    for (const part of parts) {
      const partAmount = num(part.amount)
      used = round2(used + partAmount)
      const named = String(part.invoiceNumber ?? '') || (part.invoiceId ? (invoiceNo.get(String(part.invoiceId)) ?? '') : '')
      payments.push({
        paymentId: payment.id,
        date: asDate(payment.date),
        invoiceNumber: named,
        mode: paymentMode(String(payment.method ?? '')),
        reference: String(payment.ref ?? ''),
        amount: partAmount,
      })
    }
    const rest = round2(amount - used)
    if (rest > 0.009) {
      payments.push({
        paymentId: payment.id,
        date: asDate(payment.date),
        invoiceNumber: '',
        mode: paymentMode(String(payment.method ?? '')),
        reference: String(payment.ref ?? ''),
        amount: rest,
      })
    }
  }

  // Money saved on the bill at entry has no supplier_payments row. Show it
  // beside the ledger so the Payments list adds up to Total paid.
  for (const invoice of input.invoices) {
    if (!activeInvoice(invoice)) continue
    const recorded = round2(Math.max(
      num(invoice.paidAmount),
      paidByInvoice.get(invoice.id) ?? 0,
      paidByInvoice.get(String(invoice.number ?? '')) ?? 0,
    ))
    const allocated = round2(Math.max(
      paidByInvoice.get(invoice.id) ?? 0,
      paidByInvoice.get(String(invoice.number ?? '')) ?? 0,
    ))
    const onBill = round2(recorded - allocated)
    if (onBill <= 0.009) continue
    payments.push({
      paymentId: `bill-${invoice.id}`,
      date: asDate(invoice.date),
      invoiceNumber: String(invoice.number ?? ''),
      mode: 'Paid on bill',
      reference: '',
      amount: onBill,
    })
  }

  const totalPaid = round2(Math.max(invoicePaid, ledgerPaid))
  const outstanding = round2(totalPurchase - totalReturn - totalPaid)
  return {
    purchases,
    returns,
    payments,
    summary: {
      totalPurchase,
      totalReturn,
      netPurchase: round2(totalPurchase - totalReturn),
      totalPaid,
      outstanding,
      supplierCredit: outstanding < -0.009,
      purchasedQty,
      purchasedWeight,
      returnedQty: returnedQtyTotal,
      returnedWeight: returnedWeightTotal,
    },
  }
}
