/**
 * Shared "Add to price (₹)" tax math for every sales document.
 *
 * The add-on is a GST-INCLUSIVE amount on top of the GST-inclusive selling
 * price. It must therefore be backed out of the taxable value exactly once:
 *
 *   weight-rated line: taxable = weight × (silver + making) + addOn × qty ÷ (1 + rate/100)
 *   piece-rate line:   fixed × qty ÷ 1.03 + addOn × qty ÷ (1 + rate/100)
 *
 * The document's rate applies ONLY to the add-on: it is a customer-chosen
 * GST-inclusive top-up and a 5/12/18% invoice must put back exactly what it
 * removed. The fixed ₹/pc of a Piece Rate Product is stored 3%-inclusive and
 * is always backed out at 3% — repricing it at the header rate silently
 * inflates the catalogue price. 3% is also the fallback for legacy callers
 * with no document rate. Header totals then put GST back with `invoiceTotals`
 * (discount off the grand total). Never add the add-on to a stored per-unit
 * `price` a second time: that price already contains it.
 */
import { roundMoney } from './invoiceTotals'

/** Standard GST rate for silver jewellery. */
export const SALES_GST_RATE = 3

function number(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** The add-on's share of a LINE's taxable (ex-GST) value. */
export function taxableAddOn(addOn: unknown, qty: unknown, gstRate: number = SALES_GST_RATE): number {
  const count = Math.max(0, Math.floor(number(qty)))
  if (count === 0) return 0
  return roundMoney((roundMoney(number(addOn)) * count) / (1 + gstRate / 100))
}

/** Taxable total for a weight-rated line, including its GST-inclusive add-on. */
export function weightTaxableAmount(
  weight: unknown,
  silverRatePerGram: unknown,
  makingChargePerGram: unknown,
  addOn: unknown,
  qty: unknown,
  gstRate: number = SALES_GST_RATE,
): number {
  const grams = Math.max(0, number(weight))
  return roundMoney(
    grams * number(silverRatePerGram) +
    grams * number(makingChargePerGram) +
    taxableAddOn(addOn, qty, gstRate),
  )
}

/**
 * Taxable total for a Piece Rate line. The catalogue's fixed ₹/pc is always
 * 3%-inclusive; only the customer-chosen add-on follows the document's rate.
 */
export function pieceRateTaxableAmount(
  fixedRate: unknown,
  addOn: unknown,
  qty: unknown,
  gstRate: number = SALES_GST_RATE,
): number {
  const count = Math.max(0, Math.floor(number(qty)))
  const fixed = roundMoney((number(fixedRate) * count) / 1.03)
  const addOnTaxable = taxableAddOn(addOn, count, gstRate)
  // Keep the historical single-rounding result when the rates agree (the
  // common 3% case), so existing documents stay byte-for-byte identical.
  return gstRate === SALES_GST_RATE
    ? roundMoney((number(fixedRate) + roundMoney(number(addOn))) * count / 1.03)
    : roundMoney(fixed + addOnTaxable)
}

/**
 * Split already-computed line amounts into the invoice header's silver/making
 * components so `silverValue + makingCharge === subtotal` still holds once a
 * GST-inclusive add-on (or a fixed piece rate) is on the line.
 *
 * A weight line whose amount reconciles with `weight × (rate + making) + the
 * taxable add-on` keeps its natural split; everything else (piece-rate and
 * hand-typed fallback lines) is reported wholly as silver value, matching the
 * zero-weight convention in orderPricing.ts.
 */
export function invoiceComponentTotals(items: Array<Record<string, unknown>>, gstRate: number = SALES_GST_RATE) {
  let silverValue = 0
  let makingCharge = 0
  for (const item of items) {
    const qty = Math.max(1, Math.floor(number(item.qty ?? 1)))
    const weight = Math.max(0, number(item.weight))
    const rate = number(item.silverRate)
    const makingPerGram = number(item.makingCharge)
    const addOn = roundMoney(number(item.priceAdjustment))
    const amount = roundMoney(number(item.amount))
    const taxableAddOnValue = taxableAddOn(addOn, qty, gstRate)
    const naturalAmount = roundMoney(weight * rate + weight * makingPerGram + taxableAddOnValue)
    if (Math.abs(amount - naturalAmount) <= 0.02 && (weight > 0 || rate > 0 || makingPerGram > 0)) {
      silverValue = roundMoney(silverValue + weight * rate + taxableAddOnValue)
      makingCharge = roundMoney(makingCharge + weight * makingPerGram)
    } else {
      silverValue = roundMoney(silverValue + amount)
    }
  }
  return { silverValue: roundMoney(silverValue), makingCharge: roundMoney(makingCharge) }
}
