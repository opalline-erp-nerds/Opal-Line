/**
 * Pure helpers shared by the GST report routes (GSTR-1, HSN, reconciliation).
 *
 * The canonical rule lives in invoiceTotals.ts: taxable value is the invoice
 * subtotal and the discount only comes off the grand total. Keeping the report
 * arithmetic here means the SQL routes only select rows and the parity rules
 * are unit-testable without a database.
 */
import { gstOn, roundMoney, splitGstEvenly } from './invoiceTotals'

const num = (value: unknown): number => Number(value ?? 0) || 0

export interface GstReportInvoiceLike {
  subtotal?: unknown
  discount?: unknown
  gstAmount?: unknown
  grandTotal?: unknown
  gst?: unknown
  status?: unknown
}

/** Taxable value reported to GST is the pre-discount subtotal. */
export function reportTaxableValue(invoice: GstReportInvoiceLike): number {
  return roundMoney(num(invoice.subtotal))
}

export function isActiveGstInvoice(invoice: GstReportInvoiceLike): boolean {
  const status = String(invoice.status ?? '').toLowerCase()
  return status !== 'cancelled' && status !== 'refunded'
}

/** Expected GST for the reconciliation check, from the discount-free base. */
export function expectedInvoiceGst(invoice: GstReportInvoiceLike, fallbackRate = 3): number {
  const rate = num(invoice.gst) || fallbackRate
  return gstOn(reportTaxableValue(invoice), rate)
}

export interface Gstr1Summary {
  taxable: number
  gst: number
  grandTotal: number
  cgst: number
  sgst: number
}

/** Totals for the GSTR-1 export: taxable from subtotals, invoice value from grand totals. */
export function gstr1ExportSummary(rows: GstReportInvoiceLike[]): Gstr1Summary {
  const active = rows.filter(isActiveGstInvoice)
  const taxable = roundMoney(active.reduce((sum, inv) => sum + reportTaxableValue(inv), 0))
  const gst = roundMoney(active.reduce((sum, inv) => sum + num(inv.gstAmount), 0))
  const grandTotal = roundMoney(active.reduce((sum, inv) => sum + num(inv.grandTotal), 0))
  const { cgst, sgst } = splitGstEvenly(gst)
  return { taxable, gst, grandTotal, cgst, sgst }
}

/** HSN intra-state GST is rounded once and split so CGST + SGST === intra-state GST. */
export function hsnGstBreakup(intraGst: number, igst: number) {
  const { cgst, sgst } = splitGstEvenly(intraGst)
  const interState = roundMoney(igst)
  return { cgst, sgst, igst: interState, totalTax: roundMoney(cgst + sgst + interState) }
}
