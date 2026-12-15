import test from 'node:test'
import assert from 'node:assert/strict'
import { bankBalanceFromMovements } from './reports'
import type { AccountMovement } from './reportMath'

const movement = (overrides: Partial<AccountMovement> & { accountCode: string }): AccountMovement => ({
  accountId: `ACC${overrides.accountCode}`,
  accountName: overrides.accountCode,
  accountType: 'asset',
  openingBalance: 0,
  periodDebit: 0,
  periodCredit: 0,
  ...overrides,
})

test('bank balance uses only bank account opening balance and bank journal movements', () => {
  const summary = bankBalanceFromMovements([
    movement({ accountCode: '1001', accountName: 'Cash in Hand', openingBalance: 5000 }),
    movement({
      accountCode: '1002',
      accountName: 'Bank Account',
      openingBalance: 2547500,
      periodDebit: 74490.26 + 100,
      periodCredit: 53750 + 52525,
    }),
    movement({ accountCode: '1003', accountName: 'Accounts Receivable', openingBalance: 900000, periodDebit: 10000 }),
  ])

  assert.equal(summary.accountCode, '1002')
  assert.equal(summary.openingBalance, 2547500)
  assert.equal(summary.periodDebit, 74590.26)
  assert.equal(summary.periodCredit, 106275)
  assert.equal(summary.balance, 2515815.26)
})

test('bank balance does not fall back to cash when bank account is absent', () => {
  const summary = bankBalanceFromMovements([
    movement({ accountCode: '1001', accountName: 'Cash in Hand', openingBalance: 5000, periodDebit: 1000 }),
  ])

  assert.equal(summary.accountCode, '1002')
  assert.equal(summary.accountName, 'Bank Account')
  assert.equal(summary.openingBalance, 0)
  assert.equal(summary.balance, 0)
})
