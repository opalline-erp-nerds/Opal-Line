/**
 * Canonical invoice money math — ONE calculation path for every surface.
 *
 * Business rule (shared by sales invoices and quotations): GST is charged on
 * the subtotal (the sum of the line-item amounts) and the discount is deducted
 * from the grand total. The invoice row stores the result; the invoice screen,
 * the printable HTML, the PDF and the WhatsApp summary all render those
 * STORED values and never recalculate.
 *
 * Keep in sync with frontend/src/lib/printTemplate.ts, which renders exactly
 * these fields (Taxable Value = subtotal, CGST/SGST = gstAmount / 2,
 * Discount, Grand Total).
 */

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100
}

/** GST on one taxable amount — the single formula behind headers AND lines. */
export function gstOn(taxable: number, gstRate: number): number {
  return roundMoney((taxable * gstRate) / 100)
}

/**
 * Split an intra-state GST amount into CGST + SGST without losing a paisa.
 * Round the total once, round the first half, and give the remainder to SGST
 * (₹1.01 → ₹0.51 + ₹0.50). Used by every GST report so their columns always
 * add back to the GST they report.
 */
export function splitGstEvenly(totalGst: number): { cgst: number; sgst: number } {
  const gst = roundMoney(totalGst)
  const cgst = roundMoney(gst / 2)
  return { cgst, sgst: roundMoney(gst - cgst) }
}

export interface InvoiceTotals {
  /** GST money, charged on the subtotal (pre-discount). */
  gstAmount: number
  /** subtotal + gstAmount - discount, rounded to the paisa. */
  grandTotal: number
}

export function invoiceTotals(subtotal: number, gstRate: number, discount: number): InvoiceTotals {
  const gstAmount = gstOn(subtotal, gstRate)
  const grandTotal = roundMoney(subtotal + gstAmount - discount)
  return { gstAmount, grandTotal }
}
