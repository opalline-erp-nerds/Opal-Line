/**
 * Additive variant sale pricing.
 *
 * Stored variant weight, making charge and sellingPrice are ADD-ON values
 * only. The parent product is added at calculation time, never written back
 * onto the variant row.
 *
 * Parent 5 g / ₹60 and variant 2 g / ₹20 at ₹306/g:
 *   parent  (306+60)×5 = 1830.00 + GST 54.90 = 1884.90
 *   variant (306+20)×2 =  652.00 + GST 19.56 =  671.56
 *   sale    7 g, silver 2142, making 340, GST 74.46, total 2556.46
 *
 * Blank variant weight or making charge is 0. GST is applied once on each
 * part; the combined total is the sum of those parts, never GST on top of
 * an already GST-inclusive figure.
 */

export const SALE_GST_RATE = 3

export function round2(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100
}

/** Blank, null or non-numeric add-on inputs count as 0. */
export function blankAddOn(value: unknown): number {
  if (value == null) return 0
  if (typeof value === 'string' && value.trim() === '') return 0
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export interface JewelleryPart {
  weight: number
  makingCharge: number
  silver: number
  making: number
  taxable: number
  gst: number
  total: number
}

export function jewelleryPart(
  silverRate: unknown,
  weight: unknown,
  makingCharge: unknown,
  gstRate: unknown = SALE_GST_RATE,
): JewelleryPart {
  const rate = Math.max(0, blankAddOn(silverRate))
  const grams = Math.max(0, blankAddOn(weight))
  const makingPerGram = Math.max(0, blankAddOn(makingCharge))
  const gst = Math.max(0, blankAddOn(gstRate))
  const silver = round2(rate * grams)
  const making = round2(makingPerGram * grams)
  const taxable = round2(silver + making)
  const gstAmount = round2((taxable * gst) / 100)
  return {
    weight: grams,
    makingCharge: makingPerGram,
    silver,
    making,
    taxable,
    gst: gstAmount,
    total: round2(taxable + gstAmount),
  }
}

export interface AdditiveSaleInput {
  silverRate: unknown
  gstRate?: unknown
  qty?: unknown
  parentWeight: unknown
  parentMaking: unknown
  variantWeight?: unknown
  variantMaking?: unknown
}

export interface AdditiveSalePrice {
  qty: number
  parent: JewelleryPart
  variant: JewelleryPart
  unitWeight: number
  unitSilver: number
  unitMaking: number
  unitTaxable: number
  unitGst: number
  unitTotal: number
  weight: number
  silver: number
  making: number
  taxable: number
  gst: number
  total: number
}

/** Parent and variant priced separately, then added. Quantity scales the sum. */
export function additiveVariantSalePrice(input: AdditiveSaleInput): AdditiveSalePrice {
  const gstRate = input.gstRate == null || input.gstRate === '' ? SALE_GST_RATE : blankAddOn(input.gstRate)
  const qty = Math.max(1, Math.floor(blankAddOn(input.qty) || 1))
  const parent = jewelleryPart(input.silverRate, input.parentWeight, input.parentMaking, gstRate)
  const variant = jewelleryPart(input.silverRate, input.variantWeight, input.variantMaking, gstRate)
  const unitWeight = round2(parent.weight + variant.weight)
  const unitSilver = round2(parent.silver + variant.silver)
  const unitMaking = round2(parent.making + variant.making)
  const unitTaxable = round2(parent.taxable + variant.taxable)
  const unitGst = round2(parent.gst + variant.gst)
  const unitTotal = round2(parent.total + variant.total)
  return {
    qty,
    parent,
    variant,
    unitWeight,
    unitSilver,
    unitMaking,
    unitTaxable,
    unitGst,
    unitTotal,
    weight: round2(unitWeight * qty),
    silver: round2(unitSilver * qty),
    making: round2(unitMaking * qty),
    taxable: round2(unitTaxable * qty),
    gst: round2(unitGst * qty),
    total: round2(unitTotal * qty),
  }
}

/** GST-inclusive add-on price stored on the variant row (never the combined sale price). */
export function variantAddOnSellingPrice(
  silverRate: unknown,
  variantWeight: unknown,
  variantMaking: unknown,
  gstRate: unknown = SALE_GST_RATE,
): number {
  return jewelleryPart(silverRate, variantWeight, variantMaking, gstRate).total
}

export function shopifyVariantPushWeight(parentWeight: unknown, variantWeight: unknown): number {
  return round2(Math.max(0, blankAddOn(parentWeight)) + Math.max(0, blankAddOn(variantWeight)))
}
