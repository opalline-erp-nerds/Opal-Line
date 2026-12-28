/**
 * Pricing maths for the Add Product form.
 *
 * Average purchase cost = purchase base cost + GST when "Charge on tax" is on.
 * Selling price and M.R.P are entered GST-inclusive, so the same tax basis is
 * used on both sides of the margin formulas:
 *
 *   - Sales margin % = (Selling price − Avg pur cost) ÷ Avg pur cost × 100
 *   - M.R.P margin % = (M.R.P − Selling price) ÷ M.R.P × 100
 *
 * Negative margins are valid business information, not a save blocker: the
 * helper returns warnings for selling below cost or M.R.P below selling price
 * instead of throwing.
 */

export interface ProductPricingInput {
  /** Purchase base cost, excluding GST (₹). */
  purBaseCost: string | number | null | undefined
  /** GST percentage. */
  gst: string | number | null | undefined
  /** Selling price, GST-inclusive when tax is charged (₹). */
  sellingPrice: string | number | null | undefined
  /** M.R.P, GST-inclusive when tax is charged (₹). */
  mrp: string | number | null | undefined
  /** When false the product is not taxable (Shopify "charge tax" = off). */
  chargeOnTax: boolean
}

export interface ProductPricingResult {
  /** GST percentage applied to cost/selling (0 when tax is not charged). */
  taxRate: number
  /** Average purchase cost, tax-inclusive when tax is charged. */
  avgPurchaseCost: number | null
  /** Selling price with GST backed out (same as entered when tax is off). */
  sellingPriceExGst: number | null
  /** Selling price minus average purchase cost (tax-inclusive basis). */
  grossProfit: number | null
  /** Sales margin % = (Selling price − Avg pur cost) ÷ Avg pur cost × 100. */
  grossProfitMargin: number | null
  /** Kept for compatibility: same return-on-cost ratio as the sales margin. */
  markup: number | null
  /** M.R.P margin % = (M.R.P − Selling price) ÷ M.R.P × 100. */
  mrpMargin: number | null
  /** Non-blocking messages for negative profit / negative margin. */
  warnings: string[]
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function optionalNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && value.trim() === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function computeProductFormPricing(input: ProductPricingInput): ProductPricingResult {
  const costRaw = optionalNumber(input.purBaseCost)
  const cost = costRaw != null && costRaw > 0 ? costRaw : null
  const gstRaw = optionalNumber(input.gst)
  const taxRate = input.chargeOnTax && gstRaw != null && gstRaw > 0 ? gstRaw : 0
  const taxFactor = 1 + taxRate / 100

  const sellingRaw = optionalNumber(input.sellingPrice)
  const selling = sellingRaw != null && sellingRaw > 0 ? sellingRaw : null
  const sellingPriceExGst = selling != null ? selling / taxFactor : null

  const mrpRaw = optionalNumber(input.mrp)
  const mrp = mrpRaw != null && mrpRaw > 0 ? mrpRaw : null

  const avgPurchaseCost = cost != null ? round2(cost * taxFactor) : null
  const grossProfit =
    avgPurchaseCost != null && selling != null ? round2(selling - avgPurchaseCost) : null
  const grossProfitMargin =
    avgPurchaseCost != null && avgPurchaseCost > 0 && selling != null
      ? round2(((selling - avgPurchaseCost) / avgPurchaseCost) * 100)
      : null
  const markup = grossProfitMargin
  const mrpMargin =
    mrp != null && mrp > 0 && selling != null
      ? round2(((mrp - selling) / mrp) * 100)
      : null

  const warnings: string[] = []
  if (grossProfit != null && grossProfit < 0 && grossProfitMargin != null) {
    warnings.push(
      `Selling price is below average purchase cost — loss of ₹${Math.abs(grossProfit).toFixed(2)} per unit (sales margin ${grossProfitMargin.toFixed(2)}%). Saving is still allowed.`,
    )
  }
  if (mrpMargin != null && mrpMargin < 0) {
    warnings.push(
      `M.R.P is below selling price — M.R.P margin is ${mrpMargin.toFixed(2)}%. Saving is still allowed.`,
    )
  }

  return {
    taxRate,
    avgPurchaseCost,
    sellingPriceExGst,
    grossProfit,
    grossProfitMargin,
    markup,
    mrpMargin,
    warnings,
  }
}

/** Percent text for an input, or '' when the value is unavailable. */
export function pricingPercentText(value: number | null): string {
  return value == null ? '' : String(value)
}

/** Money/number text for the read-only average purchase cost input. */
export function pricingMoneyText(value: number | null): string {
  return value == null ? '' : String(value)
}
