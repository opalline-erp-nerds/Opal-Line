/**
 * Shared "Add to price (₹)" tax math for every sales document.
 *
 * The add-on is EX-GST: it is added directly to the taxable subtotal and the
 * document's GST is charged on top of it. It must never be divided back out:
 *
 *   weight-rated line: taxable = weight × (silver + making) + addOn × qty
 *   piece-rate line:   taxable = fixed × qty ÷ 1.03 + addOn × qty
 *
 * The fixed ₹/pc of a Piece Rate Product is stored 3%-inclusive and is always
 * backed out at 3% — repricing it at the header rate silently inflates the
 * catalogue price. 3% is also the fallback for legacy callers with no document
 * rate. Header totals then put GST back with `invoiceTotals` (discount off the
 * grand total). Never add the add-on to a stored per-unit `price` a second
 * time: that price already contains the GST-inclusive base plus the GST-inclusive
 * add-on.
 */
import { roundMoney } from './invoiceTotals'

/** Standard GST rate for silver jewellery. */
export const SALES_GST_RATE = 3

function number(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** The add-on's share of a LINE's taxable (ex-GST) value. */
export function taxableAddOn(addOn: unknown, qty: unknown): number {
  const count = Math.max(0, Math.floor(number(qty)))
  if (count === 0) return 0
  return roundMoney(roundMoney(number(addOn)) * count)
}

/** Taxable total for a weight-rated line, including its ex-GST add-on. */
export function weightTaxableAmount(
  weight: unknown,
  silverRatePerGram: unknown,
  makingChargePerGram: unknown,
  addOn: unknown,
  qty: unknown,
): number {
  const grams = Math.max(0, number(weight))
  return roundMoney(
    grams * number(silverRatePerGram) +
    grams * number(makingChargePerGram) +
    taxableAddOn(addOn, qty),
  )
}

/**
 * Taxable total for a Piece Rate line. The catalogue's fixed ₹/pc is always
 * 3%-inclusive; the variant add-on is ex-GST and rides on top of that backed-out
 * base.
 */
export function pieceRateTaxableAmount(
  fixedRate: unknown,
  addOn: unknown,
  qty: unknown,
): number {
  const count = Math.max(0, Math.floor(number(qty)))
  const fixed = roundMoney((number(fixedRate) * count) / 1.03)
  return roundMoney(fixed + taxableAddOn(addOn, count))
}

/**
 * Split already-computed line amounts into the invoice header's silver/making
 * components so `silverValue + makingCharge === subtotal` still holds once an
 * ex-GST add-on (or a fixed piece rate) is on the line.
 *
 * A weight line whose amount reconciles with `weight × (rate + making) + the
 * taxable add-on` keeps its natural split; everything else (piece-rate and
 * hand-typed fallback lines) is reported wholly as silver value, matching the
 * zero-weight convention in orderPricing.ts.
 */
export function invoiceComponentTotals(items: Array<Record<string, unknown>>) {
  let silverValue = 0
  let makingCharge = 0
  for (const item of items) {
    const qty = Math.max(1, Math.floor(number(item.qty ?? 1)))
    const weight = Math.max(0, number(item.weight))
    const rate = number(item.silverRate)
    const makingPerGram = number(item.makingCharge)
    const addOn = roundMoney(number(item.priceAdjustment))
    const amount = roundMoney(number(item.amount))
    const taxableAddOnValue = taxableAddOn(addOn, qty)
    const storedMaking = item.makingValue != null && item.makingValue !== '' ? number(item.makingValue) : NaN
    const storedSilver = item.silverValue != null && item.silverValue !== '' ? number(item.silverValue) : NaN
    if (Number.isFinite(storedMaking) && Number.isFinite(storedSilver)) {
      silverValue = roundMoney(silverValue + storedSilver + taxableAddOnValue)
      makingCharge = roundMoney(makingCharge + storedMaking)
      continue
    }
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
