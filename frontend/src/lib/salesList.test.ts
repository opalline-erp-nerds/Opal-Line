import test from 'node:test'
import assert from 'node:assert/strict'
import { customerMissingContact, customerRecordMatches, inDateRange, invoiceBalance, invoiceItemCount, invoiceSource, lookupCustomerValue, orderNetWeight, orderSource } from './salesList'

test('invoice balance is the unpaid remainder, and zero once the bill is paid', () => {
  assert.equal(invoiceBalance({ grandTotal: 10640.74, paidAmount: 0, paymentStatus: 'pending' }), 10640.74)
  assert.equal(invoiceBalance({ grandTotal: 11561.34, paidAmount: 11552, paymentStatus: 'paid' }), 0)
})

test('invoice item count adds the line quantities', () => {
  assert.equal(invoiceItemCount({ items: [{ qty: 1 }, { qty: 2 }] as never }), 3)
  assert.equal(invoiceItemCount({ items: [] }), null)
})

test('a hash order number is Shopify and a blank order is Manual', () => {
  assert.equal(invoiceSource({ shopifyOrder: '#1043' }), 'Shopify')
  assert.equal(invoiceSource({ shopifyOrder: '' }), 'Manual')
  assert.equal(orderSource({ shopifyId: 'MO-684281', internalId: 'MO-684281', tags: null }), 'Manual')
})

test('an ERP manual order stays Manual after it is synced to Shopify', () => {
  assert.equal(orderSource({ shopifyId: '#1044', internalId: 'MO-1', tags: 'manual-order' }), 'Manual')
  assert.equal(invoiceSource({ shopifyOrder: '#1044', orderTags: 'manual-order', orderInternalId: 'MO-1' }), 'Manual')
  assert.equal(invoiceSource({ shopifyOrder: 'MO-684281' }), 'Manual')
})

test('order net weight sums the line weights', () => {
  assert.equal(orderNetWeight({ lineItems: [{ weight: 22.183 }, { weight: 1 }] as never }), 23.183)
  assert.equal(orderNetWeight({ lineItems: [] }), null)
})

test('this month keeps only dates in the current calendar month', () => {
  const now = new Date('2026-12-31T12:00:00')
  assert.equal(inDateRange('2026-12-22', 'month', now), true)
  assert.equal(inDateRange('2026-11-30', 'month', now), false)
  assert.equal(inDateRange('2026-12-22', '', now), true)
})

test('a customer is missing contact details when name, phone or email is blank', () => {
  assert.equal(customerMissingContact({ name: '', phone: '999', email: 'a@b.c' }), true)
  assert.equal(customerMissingContact({ name: 'Asha', phone: '999', email: 'a@b.c' }), false)
})

test('a blank customer name still matches an order by phone', () => {
  const customer = { name: '', phone: '8766769876', email: '' }
  const order = { name: 'p pandi', phone: '+91 8766769876', email: '' }
  assert.equal(customerRecordMatches(customer, order), true)
  const lastOrder = new Map([['p:8766769876', '2026-12-31']])
  assert.equal(lookupCustomerValue(lastOrder, customer), '2026-12-31')
})
