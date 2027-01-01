import type { ActivityLogEntry, Invoice, InvoiceItem, Payment } from '@/types'
import { invoiceBalance, invoiceSource } from '@/lib/salesList'

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

function stateCode(gstin: string | null | undefined): string | null {
  const value = String(gstin ?? '').trim()
  return /^\d{2}/.test(value) ? value.slice(0, 2) : null
}

/** Stored buyer GSTIN. The API column is buyerGstin; customerGstin is a display alias. */
export function invoiceBuyerGstin(invoice: Pick<Invoice, 'buyerGstin' | 'customerGstin'>): string {
  return String(invoice.buyerGstin || invoice.customerGstin || '').trim()
}

export function invoicePaidAmount(invoice: Pick<Invoice, 'paidAmount' | 'paymentStatus' | 'grandTotal'>): number | null {
  if (invoice.paidAmount != null && Number.isFinite(Number(invoice.paidAmount))) return round2(Number(invoice.paidAmount))
  return null
}

/**
 * CGST/SGST or IGST from the stored GST amount. Sales invoices do not store
 * the split. Inter-state is decided only when both GSTINs carry a state code.
 */
export function invoiceTaxSplit(
  invoice: Pick<Invoice, 'gst' | 'gstAmount' | 'buyerGstin' | 'customerGstin'>,
  sellerGstin?: string | null,
): { kind: 'igst' | 'cgst-sgst'; rate: number; cgst: number; sgst: number; igst: number } {
  const rate = Number(invoice.gst) || 0
  const total = round2(Number(invoice.gstAmount) || 0)
  const seller = stateCode(sellerGstin)
  const buyer = stateCode(invoiceBuyerGstin(invoice))
  if (seller && buyer && seller !== buyer) {
    return { kind: 'igst', rate, cgst: 0, sgst: 0, igst: total }
  }
  const half = round2(total / 2)
  return { kind: 'cgst-sgst', rate, cgst: half, sgst: round2(total - half), igst: 0 }
}

export function invoicePaymentDate(invoiceNumber: string, payments: Payment[]): string | null {
  const matches = payments
    .filter((payment) => String(payment.invoice ?? '').trim() === invoiceNumber && payment.status !== 'failed')
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
  return matches[0]?.date ?? null
}

export function invoiceHistory(invoiceNumber: string, logs: ActivityLogEntry[]): ActivityLogEntry[] {
  const needle = invoiceNumber.trim().toLowerCase()
  if (!needle) return []
  return logs
    .filter((log) => `${log.entity ?? ''} ${log.details ?? ''} ${log.action ?? ''}`.toLowerCase().includes(needle))
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
}

export function invoiceLineMaking(item: Pick<InvoiceItem, 'makingValue' | 'weight' | 'makingCharge' | 'qty'>): number | null {
  if (item.makingValue != null && Number.isFinite(Number(item.makingValue))) return round2(Number(item.makingValue))
  const weight = Number(item.weight) || 0
  const rate = Number(item.makingCharge) || 0
  if (weight > 0 && rate > 0) return round2(weight * rate)
  return null
}

export function invoiceViewSource(invoice: Pick<Invoice, 'shopifyOrder' | 'orderTags' | 'orderInternalId'>): string {
  const order = String(invoice.shopifyOrder ?? '').trim()
  if (!order) return 'Manual'
  return `${invoiceSource(invoice)} · ${order}`
}

export function invoiceViewBalance(invoice: Pick<Invoice, 'grandTotal' | 'paidAmount' | 'paymentStatus'>): number {
  return invoiceBalance(invoice)
}
