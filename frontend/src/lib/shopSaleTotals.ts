import { round2 } from '@/lib/utils'

export interface ShopSaleTotals {
  subtotal: number
  discount: number
  oldSilverValue: number
  taxable: number
  gstRate: number
  gstAmount: number
  cgst: number
  sgst: number
  roundOff: number
  grandTotal: number
}

/** Same shop-sale rule the server stores: discount and old silver before GST, then round to the rupee. */
export function shopSaleTotals(input: {
  subtotal: number
  discount: number
  oldSilverValue: number
  gstRate: number
}): ShopSaleTotals {
  const subtotal = Math.max(0, round2(input.subtotal))
  const discount = Math.max(0, round2(input.discount))
  const oldSilverValue = Math.max(0, round2(input.oldSilverValue))
  const gstRate = Math.max(0, Number(input.gstRate) || 0)
  const taxable = Math.max(0, round2(subtotal - discount - oldSilverValue))
  const gstAmount = round2((taxable * gstRate) / 100)
  const cgst = round2(gstAmount / 2)
  const sgst = round2(gstAmount - cgst)
  const raw = round2(taxable + gstAmount)
  const grandTotal = Math.round(raw)
  return {
    subtotal,
    discount,
    oldSilverValue,
    taxable,
    gstRate,
    gstAmount,
    cgst,
    sgst,
    roundOff: round2(grandTotal - raw),
    grandTotal,
  }
}

export function paymentStatusFromPaid(paidAmount: number, grandTotal: number): 'Paid' | 'Partial' | 'Pending' {
  const paid = Math.max(0, round2(paidAmount))
  if (grandTotal > 0 && paid + 0.001 >= grandTotal) return 'Paid'
  if (paid > 0) return 'Partial'
  return 'Pending'
}
