import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SALES_GST_RATE,
  invoiceComponentTotals,
  pieceRateTaxableAmount,
  taxableAddOn,
  weightTaxableAmount,
} from './variantPricing'
import { gstOn, roundMoney } from './invoiceTotals'

// Variant add-ons are GST-inclusive. Back them out at the DOCUMENT's rate, not
// a hardcoded 3%, so the GST added by the header returns exactly the add-on.
const rates = [3, 5, 12, 18]

test('the default rate is still 3% for callers with no configured rate', () => {
  assert.equal(SALES_GST_RATE, 3)
  assert.equal(taxableAddOn(103, 1), 100)
})

for (const rate of rates) {
  const inclusive = 100 + rate // ₹100 of add-on plus GST at rate%

  test(`a ${rate}% GST add-on is backed out once and put back exactly once`, () => {
    const taxable = taxableAddOn(inclusive, 1, rate)
    assert.equal(taxable, roundMoney(inclusive / (1 + rate / 100)))
    assert.equal(gstOn(taxable, rate), roundMoney(inclusive - taxable))

    const weightLine = weightTaxableAmount(10, 100, 0, inclusive, 2, rate)
    assert.equal(weightLine, roundMoney(1000 + (inclusive * 2) / (1 + rate / 100)))

    // The catalogue's fixed ₹/pc stays 3%-inclusive; only the add-on follows
    // the document's rate.
    const pieceLine = pieceRateTaxableAmount(200, inclusive, 3, rate)
    assert.equal(pieceLine, roundMoney((600 / 1.03) + (inclusive * 3) / (1 + rate / 100)))
  })
}

test('a fixed piece rate is never repriced by the document GST rate', () => {
  assert.equal(pieceRateTaxableAmount(200, 0, 3, 5), roundMoney(600 / 1.03))
})

test('invoice header components reconcile at a non-default rate', () => {
  const amount = weightTaxableAmount(10, 100, 5, 105, 2, 5)
  assert.equal(amount, 1250) // 10 × (100 + 5) + 2 × (105 ÷ 1.05)
  const totals = invoiceComponentTotals([{ qty: 2, weight: 10, silverRate: 100, makingCharge: 5, priceAdjustment: 105, amount }], 5)
  assert.equal(totals.silverValue + totals.makingCharge, amount)
  assert.equal(totals.makingCharge, 50)
  assert.equal(totals.silverValue, 1200)
})
