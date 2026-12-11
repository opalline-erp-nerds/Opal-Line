import test from 'node:test'
import assert from 'node:assert/strict'
import { allocationPaidByInvoice, invoicePayable, paidOnInvoice, supplierPayablesFromRows, type PayableInvoiceLike } from './payables'

const invoice = (overrides: Partial<PayableInvoiceLike> & { id: string }): PayableInvoiceLike => ({ ...overrides })

test('allocation whose invoice id equals its number is counted once', () => {
  const paid = allocationPaidByInvoice([{ invoiceId: 'PI-1', invoiceNumber: 'PI-1', amount: 200 }])
  assert.equal(paid.get('PI-1'), 200)

  const summary = supplierPayablesFromRows(
    [invoice({ id: 'PI-1', number: 'PI-1', supplier: 'A', status: 'partial', total: 500, paidAmount: 0 })],
    paid,
  )
  assert.equal(summary.paid, 200)
  assert.equal(summary.outstanding, 300)
})

test('allocations keyed by different id and number count toward both but once each', () => {
  const paid = allocationPaidByInvoice([{ invoiceId: 'uuid-1', invoiceNumber: 'PI-9', amount: 75 }])
  assert.equal(paid.get('uuid-1'), 75)
  assert.equal(paid.get('PI-9'), 75)
})

test('paid invoice with stale paidAmount stays fully paid', () => {
  const row = invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'paid', total: 1000, paidAmount: 0 })
  assert.equal(paidOnInvoice(row, new Map()), 1000)
  assert.equal(invoicePayable(row), 0)

  const summary = supplierPayablesFromRows([row])
  assert.equal(summary.invoicedTotal, 1000)
  assert.equal(summary.paid, 1000)
  assert.equal(summary.outstanding, 0)
})

test('partial and pending invoices keep only their unpaid balance', () => {
  const summary = supplierPayablesFromRows([
    invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'pending', total: 1000, paidAmount: 0 }),
    invoice({ id: 'I2', number: 'PI-2', supplier: 'A', status: 'partial', total: 500, tcsAmount: 25, paidAmount: 125 }),
  ])

  assert.equal(summary.invoicedTotal, 1525)
  assert.equal(summary.paid, 125)
  assert.equal(summary.outstanding, 1400)
  assert.equal(summary.suppliers[0]?.outstanding, 1400)
})

test('overpaid invoice is clamped to zero without mutating the recorded amount', () => {
  const row = invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'partial', total: 100, paidAmount: 150 })
  assert.equal(paidOnInvoice(row, new Map()), 100)
  assert.equal(invoicePayable(row), 0)

  const summary = supplierPayablesFromRows([row])
  assert.equal(summary.paid, 100)
  assert.equal(summary.outstanding, 0)
})

test('a successful supplier payment reduces payable even when paidAmount is stale', () => {
  const row = invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'pending', total: 1000, paidAmount: 0 })
  const paid = new Map([['I1', 250]])
  assert.equal(invoicePayable(row, paid), 750)

  const summary = supplierPayablesFromRows([row], paid)
  assert.equal(summary.paid, 250)
  assert.equal(summary.outstanding, 750)
})

test('invoice-level returns and supplier credit notes reduce payable once', () => {
  const summary = supplierPayablesFromRows(
    [
      invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'pending', date: '2026-01-01', total: 400 }),
      invoice({ id: 'I2', number: 'PI-2', supplier: 'A', status: 'pending', date: '2026-01-02', total: 600 }),
    ],
    new Map(),
    [
      { id: 'R1', invoiceId: 'I1', supplier: 'A', status: 'received', amount: 100 },
      { id: 'R2', supplier: 'A', status: 'completed', amount: 150 },
      { id: 'R3', invoiceId: 'I2', supplier: 'A', status: 'pending', amount: 500 },
      { id: 'R4', invoiceId: 'I2', supplier: 'A', status: 'approved', amount: 500 },
    ],
  )

  assert.equal(summary.invoicedTotal, 1000)
  assert.equal(summary.credits, 250)
  assert.equal(summary.outstanding, 750)
  assert.deepEqual(summary.suppliers.map((row) => row.outstanding), [750])
})

test('a paid invoice reports its return credit separately instead of as cash paid', () => {
  const summary = supplierPayablesFromRows(
    [invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'paid', total: 1000, paidAmount: 0 })],
    new Map(),
    [{ id: 'R1', invoiceId: 'I1', supplier: 'A', status: 'received', amount: 300 }],
  )
  assert.equal(summary.invoicedTotal, 1000)
  assert.equal(summary.paid, 700)
  assert.equal(summary.credits, 300)
  assert.equal(summary.outstanding, 0)
})

test('cancelled, void and refunded invoices are excluded from payable', () => {
  const summary = supplierPayablesFromRows([
    invoice({ id: 'I1', number: 'PI-1', supplier: 'A', status: 'pending', total: 500 }),
    invoice({ id: 'I2', number: 'PI-2', supplier: 'A', status: 'cancelled', total: 900 }),
    invoice({ id: 'I3', number: 'PI-3', supplier: 'A', status: 'void', total: 400 }),
    invoice({ id: 'I4', number: 'PI-4', supplier: 'A', status: 'refunded', total: 300 }),
  ])

  assert.equal(summary.invoiceCount, 1)
  assert.equal(summary.invoicedTotal, 500)
  assert.equal(summary.outstanding, 500)
})
