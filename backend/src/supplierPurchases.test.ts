import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSupplierStatement } from './supplierPurchases'

const bill = {
  id: 'i1',
  number: 'P-2026-001',
  status: 'partial',
  date: '2026-04-01',
  total: 1000,
  tcsAmount: 0,
  paidAmount: 400,
  cgst: 15,
  sgst: 15,
  igst: 0,
}

const line = {
  invoiceId: 'i1',
  product: 'Silver chain',
  sku: 'CH-1',
  qty: 2,
  weight: 10,
  rate: 80,
  cost: 800,
  tax: 200,
  amount: 1000,
}

test('one purchase, a partial return and a part payment reconcile', () => {
  const statement = buildSupplierStatement({
    invoices: [bill],
    items: [line],
    returns: [{ id: 'r1', number: 'PR-2026-001', status: 'received', date: '2026-04-03', amount: 200, invoiceId: 'i1' }],
    returnItems: [{ returnId: 'r1', product: 'Silver chain', sku: 'CH-1', qty: 1, weight: 4, amount: 200 }],
    payments: [{ id: 'p1', ref: 'SP-1', amount: 400, method: 'upi', date: '2026-04-02' }],
    allocations: [{ paymentId: 'p1', invoiceId: 'i1', invoiceNumber: 'P-2026-001', amount: 400 }],
  })

  assert.equal(statement.summary.totalPurchase, 1000)
  assert.equal(statement.summary.totalReturn, 200)
  assert.equal(statement.summary.netPurchase, 800)
  assert.equal(statement.summary.totalPaid, 400)
  assert.equal(statement.summary.outstanding, 400)
  assert.equal(statement.summary.supplierCredit, false)
  assert.equal(statement.summary.purchasedQty, 2)
  assert.equal(statement.summary.purchasedWeight, 10)
  assert.equal(statement.summary.returnedQty, 1)
  assert.equal(statement.summary.returnedWeight, 4)
  assert.equal(statement.purchases[0]?.returnedQty, 1)
  assert.equal(statement.purchases[0]?.balance, 400)
  assert.equal(statement.purchases[0]?.cgst, 100)
  assert.equal(statement.purchases[0]?.sgst, 100)
  assert.equal(statement.purchases[0]?.purity, null)
  assert.equal(statement.purchases[0]?.makingCharge, null)
  assert.equal(statement.returns[0]?.invoiceNumber, 'P-2026-001')
  assert.equal(statement.returns[0]?.reason, null)
  assert.equal(statement.payments[0]?.mode, 'UPI')
  assert.equal(statement.payments[0]?.invoiceNumber, 'P-2026-001')
  assert.equal(statement.payments[0]?.amount, 400)
})

test('a payment stored on the bill and in the ledger is counted once', () => {
  const statement = buildSupplierStatement({
    invoices: [bill],
    items: [line],
    returns: [],
    returnItems: [],
    payments: [{ id: 'p1', ref: 'SP-1', amount: 400, method: 'cash', date: '2026-04-02' }],
    allocations: [{ paymentId: 'p1', invoiceId: 'i1', invoiceNumber: 'i1', amount: 400 }],
  })
  assert.equal(statement.summary.totalPaid, 400)
  assert.equal(statement.summary.outstanding, 600)
})

test('paying the whole bill and then returning part of it is supplier credit', () => {
  const statement = buildSupplierStatement({
    invoices: [{ ...bill, status: 'paid', paidAmount: 1000 }],
    items: [line],
    returns: [{ id: 'r1', number: 'PR-1', status: 'received', date: '2026-04-04', amount: 200, invoiceId: 'i1' }],
    returnItems: [{ returnId: 'r1', sku: 'CH-1', qty: 1, weight: 4, amount: 200 }],
    payments: [{ id: 'p1', ref: 'SP-1', amount: 1000, method: 'bank-transfer', date: '2026-04-02' }],
    allocations: [{ paymentId: 'p1', invoiceId: 'i1', invoiceNumber: 'P-2026-001', amount: 1000 }],
  })
  assert.equal(statement.summary.outstanding, -200)
  assert.equal(statement.summary.supplierCredit, true)
  assert.equal(statement.payments[0]?.mode, 'Bank')
})

test('money saved on the bill is listed as paid on bill and is not doubled', () => {
  const statement = buildSupplierStatement({
    invoices: [{ ...bill, status: 'partial', paidAmount: 400 }],
    items: [line],
    returns: [],
    returnItems: [],
    payments: [],
    allocations: [],
  })
  assert.equal(statement.summary.totalPaid, 400)
  assert.equal(statement.summary.outstanding, 600)
  assert.equal(statement.payments.length, 1)
  assert.equal(statement.payments[0]?.mode, 'Paid on bill')
  assert.equal(statement.payments[0]?.amount, 400)
  assert.equal(statement.payments[0]?.invoiceNumber, 'P-2026-001')
})

test('a pending return is listed and does not change outstanding', () => {
  const statement = buildSupplierStatement({
    invoices: [{ ...bill, status: 'pending', paidAmount: 0 }],
    items: [line],
    returns: [{ id: 'r1', number: 'PR-1', status: 'pending', date: '2026-04-03', amount: 200, invoiceId: 'i1' }],
    returnItems: [{ returnId: 'r1', sku: 'CH-1', qty: 1, weight: 4, amount: 200 }],
    payments: [],
    allocations: [],
  })
  assert.equal(statement.summary.totalReturn, 0)
  assert.equal(statement.summary.outstanding, 1000)
  assert.equal(statement.returns[0]?.counts, false)
  assert.equal(statement.purchases[0]?.returnedQty, 0)
})
