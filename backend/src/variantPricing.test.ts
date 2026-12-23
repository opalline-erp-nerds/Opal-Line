import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SALES_GST_RATE,
  invoiceComponentTotals,
  pieceRateTaxableAmount,
  taxableAddOn,
  weightTaxableAmount,
} from './variantPricing'
import { gstOn, invoiceTotals, roundMoney } from './invoiceTotals'

// Variant add-ons are EX-GST: they enter the taxable subtotal directly and the
// header's GST is charged on top of them. Nothing is divided back out.
test('the default rate is still 3% for callers with no configured rate', () => {
  assert.equal(SALES_GST_RATE, 3)
  assert.equal(taxableAddOn(200, 1), 200)
})

test('the ex-GST add-on scales with quantity and is never divided by a GST rate', () => {
  assert.equal(taxableAddOn(200, 2), 400)
  assert.equal(taxableAddOn(103, 1), 103)
  assert.equal(taxableAddOn(0, 5), 0)
  assert.equal(taxableAddOn(200, 0), 0)
})

test('the verification example: 5g × ₹306 + 5g × ₹20 + ₹200 add-on @ 3%', () => {
  const amount = weightTaxableAmount(5, 306, 20, 200, 1)
  assert.equal(amount, 1830)
  const { gstAmount, grandTotal } = invoiceTotals(amount, 3, 0)
  assert.equal(gstAmount, 54.9)
  assert.equal(grandTotal, 1884.9)
})

test('a weight line adds the ex-GST add-on directly to the taxable amount', () => {
  // 10 g × (₹100 + ₹5) + 2 × ₹105 = 1050 + 210 = 1260.
  const amount = weightTaxableAmount(10, 100, 5, 105, 2)
  assert.equal(amount, 1260)
  assert.equal(gstOn(amount, 5), roundMoney(1260 * 0.05))
})

test('a piece-rate line backs out only the fixed ₹/pc and adds the ex-GST add-on', () => {
  // ₹200 × 3 ÷ 1.03 + ₹100 × 3.
  const pieceLine = pieceRateTaxableAmount(200, 100, 3)
  assert.equal(pieceLine, roundMoney(600 / 1.03 + 300))
})

test('a fixed piece rate is never repriced by the document GST rate', () => {
  assert.equal(pieceRateTaxableAmount(200, 0, 3), roundMoney(600 / 1.03))
})

test('invoice header components reconcile at a non-default rate', () => {
  const amount = weightTaxableAmount(10, 100, 5, 105, 2)
  assert.equal(amount, 1260)
  const totals = invoiceComponentTotals([{ qty: 2, weight: 10, silverRate: 100, makingCharge: 5, priceAdjustment: 105, amount }])
  assert.equal(totals.silverValue + totals.makingCharge, amount)
  assert.equal(totals.makingCharge, 50)
  assert.equal(totals.silverValue, 1210)
})
