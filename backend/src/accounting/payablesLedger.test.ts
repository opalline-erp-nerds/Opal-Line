import test from 'node:test'
import assert from 'node:assert/strict'
import { supplierLedgerPayableFromRows } from './reports'

test('supplier GL payable maps journals to the source supplier', () => {
  const rows = [
    { referenceType: 'purchase-invoice', referenceId: 'I1', credit: 1000 },
    { referenceType: 'purchase-invoice', referenceId: 'I2', credit: 500 },
    { referenceType: 'supplier-payment', referenceId: 'P1', debit: 250 },
    { referenceType: 'purchase-return', referenceId: 'R1', debit: 100 },
    { referenceType: 'sales-invoice', referenceId: 'S1', credit: 50 },
  ]
  const result = supplierLedgerPayableFromRows(
    rows,
    new Map([['I1', 'A'], ['I2', 'A']]),
    new Map([['P1', 'A']]),
    new Map([['R1', 'A']]),
  )

  assert.equal(result.find((row) => row.supplier === 'A')?.balance, 1150)
  assert.equal(result.find((row) => row.supplier === 'Unallocated')?.balance, 50)
  assert.equal(result.reduce((sum, row) => sum + row.balance, 0), 1200)
})

test('supplier GL payable groups unknown references under Unallocated', () => {
  const result = supplierLedgerPayableFromRows([
    { referenceType: 'purchase-invoice', referenceId: 'missing', credit: 100 },
    { referenceType: 'supplier-payment', referenceId: 'missing', debit: 40 },
  ])
  assert.deepEqual(result, [{ supplier: 'Unallocated', balance: 60 }])
})
