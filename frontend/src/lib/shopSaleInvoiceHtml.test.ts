import test from 'node:test'
import assert from 'node:assert/strict'
import { buildShopSaleA4Html } from './shopSaleInvoiceHtml'
import type { Invoice } from '@/types'

const invoice: Invoice = {
  id: 'inv-1',
  number: 'INV-202701019568',
  shopifyOrder: '#1044',
  orderTags: 'manual-order',
  orderInternalId: 'MO-202701-019568',
  customer: 'Walk-in customer',
  customerEmail: '',
  items: [
    {
      product: 'Twisted Rope Chain 22 inch',
      sku: 'TRC-22',
      hsn: '7113',
      qty: 1,
      weight: 37.55,
      silverRate: 331,
      makingCharge: 12,
      tax: 394.3,
      amount: 13143.2,
      huid: 'HU12AB',
    },
  ],
  silverValue: 12429.05,
  makingCharge: 450.6,
  subtotal: 13143.2,
  gst: 3,
  gstAmount: 394.3,
  discount: 0,
  grandTotal: 13538,
  paymentMethod: 'Cash',
  paymentStatus: 'paid',
  status: 'paid',
  date: '2027-01-01T06:00:00',
  publicToken: 'a'.repeat(36),
}

test('manual-order A4 invoice prints the tax invoice columns and HUID', () => {
  const html = buildShopSaleA4Html(invoice, {
    show: 'both',
    business: { businessName: 'OPAL LINE JEWELS LLP', purity: 92.5 },
  })
  for (const label of ['TAX INVOICE', 'BILLED TO', 'INVOICE DETAILS', 'Purity / HUID', 'HSN', 'Qty', 'Net wt (g)', 'Rate/g', 'Making', 'Taxable value', 'HUID HU12AB', '925']) {
    assert.match(html, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

test('manual-order A4 invoice prints 925 when shop purity is not set', () => {
  const html = buildShopSaleA4Html(invoice, { show: 'none', business: { businessName: 'OPAL LINE JEWELS LLP' } })
  assert.match(html, /925/)
  assert.match(html, /HUID HU12AB/)
})

test('manual-order A4 invoice keeps a small barcode and drops the customer signature', () => {
  const html = buildShopSaleA4Html(invoice, {
    show: 'both',
    business: { businessName: 'OPAL LINE JEWELS LLP', purity: 92.5 },
  })
  assert.match(html, /invoice-barcode svg\{width:168px;height:36px/)
  assert.doesNotMatch(html, /Customer signature/)
  assert.match(html, /Authorised signatory/)
})
