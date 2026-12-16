import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSupplierLedger, supplierDeleteError } from './supplierLedger'

test('a bill paid on entry closes at the purchase outstanding', () => {
  const ledger = buildSupplierLedger({
    supplier: 'Amber Craft',
    invoices: [{ id: 'i1', number: 'P-1', supplier: 'Amber Craft', status: 'partial', date: '2026-04-01', total: 1000, tcsAmount: 0, paidAmount: 400 }],
  })
  assert.equal(ledger.outstanding, 600)
  assert.equal(ledger.closing, 600)
  assert.equal(ledger.lines.find((line) => line.particular === 'Paid on bill')?.credit, 400)
  assert.equal(ledger.lines[0]?.debit, 1000)
})

test('an allocated payment is the credit, and the closing balance matches Purchase', () => {
  const ledger = buildSupplierLedger({
    supplier: 'amber craft',
    invoices: [{ id: 'i1', number: 'P-1', supplier: 'Amber Craft', status: 'partial', date: '2026-04-01', total: 1000, paidAmount: 400 }],
    payments: [{ id: 'p1', ref: 'SP-1', supplier: 'Amber Craft', amount: 400, method: 'upi', date: '2026-04-02' }],
    allocations: [{ paymentId: 'p1', invoiceId: 'i1', invoiceNumber: 'P-1', amount: 400 }],
  })
  assert.equal(ledger.paid, 400)
  assert.equal(ledger.outstanding, 600)
  assert.equal(ledger.closing, 600)
  assert.equal(ledger.lines.filter((line) => line.kind === 'payment').length, 1)
  assert.equal(ledger.lines.find((line) => line.ref === 'SP-1')?.credit, 400)
})

test('an accepted return reduces the same balance Purchase reports', () => {
  const ledger = buildSupplierLedger({
    supplier: 'Amber Craft',
    invoices: [{ id: 'i1', number: 'P-1', supplier: 'Amber Craft', status: 'pending', date: '2026-04-01', total: 1000, paidAmount: 0 }],
    returns: [{ id: 'r1', number: 'PR-1', supplier: 'Amber Craft', invoiceId: 'i1', status: 'received', amount: 200, date: '2026-04-03' }],
  })
  assert.equal(ledger.credits, 200)
  assert.equal(ledger.outstanding, 800)
  assert.equal(ledger.closing, 800)
  assert.equal(ledger.lines.find((line) => line.kind === 'return')?.ref, 'PR-1')
})

test('a date window keeps the full purchase outstanding and carries an opening balance', () => {
  const ledger = buildSupplierLedger({
    supplier: 'Amber Craft',
    from: '2026-05-01',
    to: '2026-05-31',
    invoices: [
      { id: 'i1', number: 'P-1', supplier: 'Amber Craft', status: 'pending', date: '2026-04-01', total: 1000, paidAmount: 0 },
      { id: 'i2', number: 'P-2', supplier: 'Amber Craft', status: 'pending', date: '2026-05-10', total: 500, paidAmount: 0 },
    ],
  })
  assert.equal(ledger.outstanding, 1500)
  assert.equal(ledger.opening, 1000)
  assert.equal(ledger.closing, 1500)
  assert.equal(ledger.lines[0]?.particular, 'Opening balance')
  assert.equal(ledger.lines.filter((line) => line.kind === 'invoice').length, 1)
})

test('delete is blocked only when the supplier has purchase documents', () => {
  assert.equal(supplierDeleteError({ invoices: 0, orders: 0, returns: 0, payments: 0 }), null)
  assert.equal(
    supplierDeleteError({ invoices: 1, orders: 0, returns: 0, payments: 0 }),
    'This supplier cannot be deleted because they have 1 purchase invoice.',
  )
  assert.match(
    supplierDeleteError({ invoices: 2, orders: 1, returns: 0, payments: 3 }) ?? '',
    /2 purchase invoices, 1 purchase order and 3 supplier payments/,
  )
})
