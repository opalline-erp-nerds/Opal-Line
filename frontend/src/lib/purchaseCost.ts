import type { Product } from '@/types'

/** Same rounding the purchase routes use. */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function finiteCost(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * Pur base cost for a catalogue product.
 *
 * The Add Product form stores it on setup so a later purchase can update the
 * average without rewriting the base. Older rows still keep that base in
 * `costPrice`.
 */
export function productPurBaseCost(product: Pick<Product, 'costPrice' | 'setup'> | null | undefined): number | null {
  if (!product) return null
  const stored = finiteCost(product.setup?.purBaseCost)
  if (stored != null) return stored
  return finiteCost(product.costPrice)
}

/** Cost text filled onto a purchase line when the product is picked. */
export function purchaseCostAutofill(product: Pick<Product, 'costPrice' | 'setup'> | null | undefined): string {
  const cost = productPurBaseCost(product)
  return cost == null ? '' : String(cost)
}

/**
 * Unit value that feeds the average purchase cost.
 *
 * Average purchase cost includes GST when Charge on tax is on, matching the
 * Add Product form. The bill's Cost stays the pre-tax Pur base cost.
 */
export function averagePurchaseUnitCost(unitCost: number, gst: number, chargeOnTax: boolean): number {
  const cost = Number(unitCost)
  if (!Number.isFinite(cost) || cost <= 0) return 0
  const rate = chargeOnTax && Number(gst) > 0 ? Number(gst) : 0
  return round2(cost * (1 + rate / 100))
}

/**
 * Weighted average after a purchase.
 *
 * newAvg = (oldStock × oldAvg + addedQty × unitAvg) / newStock
 * Stock with no recorded average takes the new unit value outright.
 */
export function nextAveragePurchaseCost(input: {
  oldStock: number
  oldAvg: number
  addedQty: number
  unitCost: number
  gst: number
  chargeOnTax: boolean
}): number {
  const addedQty = Math.floor(Number(input.addedQty) || 0)
  const unitValue = averagePurchaseUnitCost(input.unitCost, input.gst, input.chargeOnTax)
  const oldStock = Math.max(0, Math.floor(Number(input.oldStock) || 0))
  const oldAvg = Number(input.oldAvg) || 0
  if (addedQty <= 0 || unitValue <= 0) return round2(oldAvg)
  const newStock = oldStock + addedQty
  if (newStock <= 0) return unitValue
  return round2(oldStock > 0 && oldAvg > 0 ? (oldStock * oldAvg + addedQty * unitValue) / newStock : unitValue)
}

/** Stock weight on hand: pieces on hand × the product's net weight. */
export function stockWeightOnHand(qty: number, netWeight: number | null | undefined): number {
  const pieces = Math.max(0, Math.floor(Number(qty) || 0))
  const grams = Number(netWeight)
  if (pieces <= 0 || !Number.isFinite(grams) || grams <= 0) return 0
  return round2(pieces * grams)
}
