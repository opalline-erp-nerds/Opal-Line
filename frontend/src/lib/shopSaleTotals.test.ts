import test from 'node:test'
import assert from 'node:assert/strict'
import { paymentStatusFromPaid, shopSaleTotals } from '@/lib/shopSaleTotals'

test('shop-sale preview matches the counter bill: discount before GST and rupee round-off', () => {
  const totals = shopSaleTotals({ subtotal: 10427.2, discount: 200, oldSilverValue: 0, gstRate: 3 })
  assert.equal(totals.taxable, 10227.2)
  assert.equal(totals.cgst, 153.41)
  assert.equal(totals.sgst, 153.41)
  assert.equal(totals.grandTotal, 10534)
  assert.equal(totals.roundOff, -0.02)
})

test('payment status follows the paid amount', () => {
  assert.equal(paymentStatusFromPaid(10534, 10534), 'Paid')
  assert.equal(paymentStatusFromPaid(500, 10534), 'Partial')
  assert.equal(paymentStatusFromPaid(0, 10534), 'Pending')
})
