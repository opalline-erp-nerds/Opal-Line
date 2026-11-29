import test from 'node:test'
import assert from 'node:assert/strict'
import { expectedInvoiceGst, gstr1ExportSummary, hsnGstBreakup, reportTaxableValue } from './gstReports'

test('a discounted invoice reports its subtotal as taxable value, not subtotal minus discount', () => {
  // invoiceTotals(1000, 3, 100) => GST 30, grand total 930.
  assert.equal(reportTaxableValue({ subtotal: 1000, discount: 100 }), 1000)
  const summary = gstr1ExportSummary([
    { subtotal: 1000, discount: 100, gstAmount: 30, grandTotal: 930, status: 'paid' },
  ])
  assert.equal(summary.taxable, 1000)
  assert.equal(summary.gst, 30)
  assert.equal(summary.grandTotal, 930, 'the invoice-value column is the stored grand total')
  assert.equal(summary.taxable + summary.gst - 100, summary.grandTotal)
})

test('GSTR-1 totals skip cancelled/refunded invoices and split odd-paisa GST cleanly', () => {
  const summary = gstr1ExportSummary([
    { subtotal: 10.1, gstAmount: 0.5, grandTotal: 10.6, status: 'paid' },
    { subtotal: 9.9, gstAmount: 0.51, grandTotal: 10.41, status: 'issued' },
    { subtotal: 9999, gstAmount: 999, grandTotal: 10998, status: 'cancelled' },
    { subtotal: 9999, gstAmount: 999, grandTotal: 10998, status: 'refunded' },
  ])
  assert.equal(summary.taxable, 20)
  assert.equal(summary.gst, 1.01)
  assert.equal(summary.grandTotal, 21.01)
  assert.equal(summary.cgst, 0.51)
  assert.equal(summary.sgst, 0.5)
  assert.equal(summary.cgst + summary.sgst, summary.gst)
})

test('GST reconciliation checks expected GST against the discount-free taxable base', () => {
  assert.equal(expectedInvoiceGst({ subtotal: 1000, discount: 100, gst: 3 }), 30)
  assert.equal(expectedInvoiceGst({ subtotal: 1000, discount: 100, gst: 12 }), 120)
  assert.equal(expectedInvoiceGst({ subtotal: 1000, discount: 100 }), 30, '3% fallback when no rate is stored')
})

test('HSN CGST/SGST reconciles on odd paisa while IGST stays separate', () => {
  assert.deepEqual(hsnGstBreakup(1.01, 2.5), { cgst: 0.51, sgst: 0.5, igst: 2.5, totalTax: 3.51 })
  assert.deepEqual(hsnGstBreakup(0, 7.77), { cgst: 0, sgst: 0, igst: 7.77, totalTax: 7.77 })
})
