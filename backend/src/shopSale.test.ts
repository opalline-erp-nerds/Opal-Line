import test from 'node:test'
import assert from 'node:assert/strict'
import { paymentStatusFromPaid, shopSaleTotals } from './shopSale'

test('shop sale takes discount and old silver off before GST, then rounds to the rupee', () => {
  // 25 g × (148 + 60) + 26.4 g × (148 + 50) = 10,427.20
  const totals = shopSaleTotals({ subtotal: 10427.2, discount: 200, oldSilverValue: 0, gstRate: 3 })
  assert.equal(totals.taxable, 10227.2)
  assert.equal(totals.gstAmount, 306.82)
  assert.equal(totals.grandTotal, 10534)
  assert.equal(totals.roundOff, -0.02)
  assert.equal(totals.storedDiscount, 200)
})

test('an estimate bills no GST', () => {
  const totals = shopSaleTotals({ subtotal: 1000, discount: 0, oldSilverValue: 0, gstRate: 0 })
  assert.equal(totals.gstAmount, 0)
  assert.equal(totals.grandTotal, 1000)
})

test('paid amount decides the payment status', () => {
  assert.equal(paymentStatusFromPaid(10534, 10534), 'paid')
  assert.equal(paymentStatusFromPaid(100, 10534), 'partial')
  assert.equal(paymentStatusFromPaid(0, 10534), 'pending')
})
