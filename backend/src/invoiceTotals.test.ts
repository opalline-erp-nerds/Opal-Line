import test from 'node:test'
import assert from 'node:assert/strict'
import { gstOn, invoiceDiscountTotal, invoiceTotals, roundMoney, splitGstEvenly } from './invoiceTotals'

// Canonical money path for every sales invoice (order-raised, manual,
// duplicated and edited) and every quotation: GST on the subtotal, discount
// off the grand total. The invoice screen, the printable HTML and the PDF all
// render these STORED fields, so these pins are what keep them agreeing with
// each other.

test('line discounts add to the header discount and never reduce the taxable subtotal', () => {
  assert.equal(invoiceDiscountTotal(100, [40, -5, 0]), 140)
  const { gstAmount, grandTotal } = invoiceTotals(1000, 3, invoiceDiscountTotal(100, [40]))
  assert.equal(gstAmount, 30)
  assert.equal(grandTotal, 890)
})

test('GST is charged on the subtotal and the discount comes off the grand total', () => {
  const { gstAmount, grandTotal } = invoiceTotals(2000, 3, 100)
  assert.equal(gstAmount, 60)
  assert.equal(grandTotal, 1960)
})

test('decimal subtotals round to the paisa instead of leaking float noise', () => {
  // 333.33 × 3% = 9.9999 → 10.00; grand total keeps the arithmetic visible.
  const { gstAmount, grandTotal } = invoiceTotals(333.33, 3, 0)
  assert.equal(gstAmount, 10)
  assert.equal(grandTotal, 343.33)
})

test('per-line GST rounding lands on the same paisa the invoice stores', () => {
  // 105 × 3% = 3.15 exactly, 101 × 3% = 3.03 exactly, 101.01 × 3% = 3.0303.
  assert.equal(invoiceTotals(105, 3, 0).gstAmount, 3.15)
  assert.equal(invoiceTotals(101, 3, 0).gstAmount, 3.03)
  assert.equal(invoiceTotals(101.01, 3, 0).gstAmount, 3.03)
})

test('a 0% invoice keeps grand total equal to the subtotal', () => {
  const { gstAmount, grandTotal } = invoiceTotals(999.99, 0, 0)
  assert.equal(gstAmount, 0)
  assert.equal(grandTotal, 999.99)
})

test('grand total = subtotal + GST - discount for every combination', () => {
  for (const subtotal of [0, 1, 99.99, 1234.56, 2000]) {
    for (const gst of [0, 3, 5, 18]) {
      for (const discount of [0, 10, 123.45]) {
        const { gstAmount, grandTotal } = invoiceTotals(subtotal, gst, discount)
        assert.equal(roundMoney(subtotal + gstAmount - discount), grandTotal)
        assert.ok(gstAmount >= 0)
      }
    }
  }
})

test('a discount larger than the invoice is kept as recorded, not silently clamped', () => {
  const { grandTotal } = invoiceTotals(100, 3, 500)
  assert.equal(grandTotal, -397)
})

test('gstOn is the same paisa formula for a header and a single line', () => {
  for (const [amount, rate] of [[105, 3], [101.01, 3], [1000, 5], [1000, 12], [1000, 18], [0, 18]]) {
    assert.equal(gstOn(amount, rate), invoiceTotals(amount, rate, 0).gstAmount)
  }
  assert.equal(gstOn(105, 3), 3.15)
  assert.equal(gstOn(1000, 18), 180)
})

test('splitGstEvenly gives the odd paisa to SGST and always reconciles', () => {
  assert.deepEqual(splitGstEvenly(1.01), { cgst: 0.51, sgst: 0.5 })
  assert.deepEqual(splitGstEvenly(3.33), { cgst: 1.67, sgst: 1.66 })
  assert.deepEqual(splitGstEvenly(0), { cgst: 0, sgst: 0 })
  for (const total of [1.01, 2.02, 3.33, 10, 30.01, 123.45]) {
    const { cgst, sgst } = splitGstEvenly(total)
    assert.equal(roundMoney(cgst + sgst), total, `${cgst} + ${sgst} must equal ${total}`)
  }
})
