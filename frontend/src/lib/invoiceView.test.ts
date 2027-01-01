import test from 'node:test'
import assert from 'node:assert/strict'
import { invoiceHistory, invoiceLineMaking, invoicePaidAmount, invoicePaymentDate, invoiceTaxSplit } from './invoiceView'

test('intra-state GST splits the stored amount into CGST and SGST', () => {
  const split = invoiceTaxSplit({ gst: 3, gstAmount: 336.74, buyerGstin: null }, null)
  assert.equal(split.kind, 'cgst-sgst')
  assert.equal(split.cgst, 168.37)
  assert.equal(split.sgst, 168.37)
  assert.equal(split.igst, 0)
})

test('different GSTIN state codes show the stored GST as IGST', () => {
  const split = invoiceTaxSplit({ gst: 3, gstAmount: 90, buyerGstin: '29ABCDE1234F1Z5' }, '33ABCDE1234F1Z5')
  assert.equal(split.kind, 'igst')
  assert.equal(split.igst, 90)
  assert.equal(split.cgst, 0)
})

test('paid amount stays blank when the invoice never stored one', () => {
  assert.equal(invoicePaidAmount({ paidAmount: null, paymentStatus: 'paid', grandTotal: 100 }), null)
  assert.equal(invoicePaidAmount({ paidAmount: 11552, paymentStatus: 'paid', grandTotal: 11561.34 }), 11552)
})

test('payment date comes from the payment row for that invoice number', () => {
  const date = invoicePaymentDate('INV-1', [
    { id: '1', ref: 'P', invoice: 'INV-1', customer: 'A', amount: 10, method: 'cash', gateway: 'Manual', status: 'success', date: '2026-12-31', reconciled: true },
  ])
  assert.equal(date, '2026-12-31')
  assert.equal(invoicePaymentDate('INV-2', []), null)
})

test('line making uses the stored making value, otherwise snapshot weight times rate', () => {
  assert.equal(invoiceLineMaking({ makingValue: 340, weight: 6, makingCharge: 20, qty: 1 }), 340)
  assert.equal(invoiceLineMaking({ makingValue: null, weight: 22.183, makingCharge: 200, qty: 1 }), 4436.6)
  assert.equal(invoiceLineMaking({ makingValue: null, weight: 0, makingCharge: 0, qty: 1 }), null)
})

test('history keeps only activity rows that name the invoice', () => {
  const rows = invoiceHistory('INV-202612227435', [
    { id: '1', timestamp: '2026-12-22', user: 'ragul', action: 'Created', module: 'Sales', entity: 'Invoice INV-202612227435' },
    { id: '2', timestamp: '2026-12-22', user: 'ragul', action: 'Created', module: 'Purchase', entity: 'Purchase Invoice PI-1' },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].entity, 'Invoice INV-202612227435')
})
