export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'

export interface AccountMovement {
  accountId: string
  accountCode: string
  accountName: string
  accountType: string
  openingBalance: number
  periodDebit: number
  periodCredit: number
}

export interface TrialBalanceRow {
  accountId: string
  accountCode: string
  accountName: string
  accountType: string
  totalDebit: number
  totalCredit: number
  balance: number
}

export interface TrialBalanceResult {
  accounts: TrialBalanceRow[]
  totalDebit: number
  totalCredit: number
  isBalanced: boolean
}

export interface PnlRow {
  accountId: string
  accountCode: string
  accountName: string
  accountType: string
  totalDebit: number
  totalCredit: number
  amount: number
}

export interface ProfitAndLossResult {
  revenue: PnlRow[]
  expenses: PnlRow[]
  totalRevenue: number
  totalExpenses: number
  netProfit: number
}

export interface BalanceSheetRow {
  accountId: string
  accountCode: string
  accountName: string
  accountType: string
  totalDebit: number
  totalCredit: number
  balance: number
}

export interface BalanceSheetResult {
  assets: BalanceSheetRow[]
  liabilities: BalanceSheetRow[]
  equity: BalanceSheetRow[]
  totalAssets: number
  totalLiabilities: number
  totalEquity: number
  isBalanced: boolean
}

const round2 = (value: number) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100
const debitTypes = new Set<AccountType>(['asset', 'expense'])

export function openingSides(accountType: string, openingBalance: number) {
  const value = round2(Math.abs(openingBalance))
  const debitNormal = debitTypes.has(accountType as AccountType)
  const negative = Number(openingBalance || 0) < 0
  return debitNormal !== negative
    ? { debit: value, credit: 0 }
    : { debit: 0, credit: value }
}

export function trialRow(row: AccountMovement): TrialBalanceRow {
  const opening = openingSides(row.accountType, row.openingBalance)
  const totalDebit = round2(opening.debit + row.periodDebit)
  const totalCredit = round2(opening.credit + row.periodCredit)
  return {
    accountId: row.accountId,
    accountCode: row.accountCode,
    accountName: row.accountName,
    accountType: row.accountType,
    totalDebit,
    totalCredit,
    balance: round2(totalDebit - totalCredit),
  }
}

export function buildTrialBalance(rows: AccountMovement[]): TrialBalanceResult {
  const accounts = rows.map(trialRow).sort((a, b) => a.accountCode.localeCompare(b.accountCode))
  const totalDebit = round2(accounts.reduce((sum, row) => sum + row.totalDebit, 0))
  const totalCredit = round2(accounts.reduce((sum, row) => sum + row.totalCredit, 0))
  return { accounts, totalDebit, totalCredit, isBalanced: Math.abs(totalDebit - totalCredit) < 0.01 }
}

export function buildProfitAndLoss(rows: AccountMovement[]): ProfitAndLossResult {
  const pnlRows = rows
    .filter((row) => row.accountType === 'revenue' || row.accountType === 'expense')
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode))
    .map((row) => ({
      accountId: row.accountId,
      accountCode: row.accountCode,
      accountName: row.accountName,
      accountType: row.accountType,
      totalDebit: round2(row.periodDebit),
      totalCredit: round2(row.periodCredit),
      amount: row.accountType === 'revenue'
        ? round2(row.periodCredit - row.periodDebit)
        : round2(row.periodDebit - row.periodCredit),
    }))
  const revenue = pnlRows.filter((row) => row.accountType === 'revenue')
  const expenses = pnlRows.filter((row) => row.accountType === 'expense')
  const totalRevenue = round2(revenue.reduce((sum, row) => sum + row.amount, 0))
  const totalExpenses = round2(expenses.reduce((sum, row) => sum + row.amount, 0))
  return { revenue, expenses, totalRevenue, totalExpenses, netProfit: round2(totalRevenue - totalExpenses) }
}

export function buildBalanceSheet(rows: AccountMovement[]): BalanceSheetResult {
  const trial = buildTrialBalance(rows)
  const pick = (types: string[]) => trial.accounts
    .filter((row) => types.includes(row.accountType))
    .map((row) => ({
      ...row,
      balance: types.includes('asset') ? row.balance : round2(-row.balance),
    }))
  const assets = pick(['asset'])
  const liabilities = pick(['liability'])
  const equity = pick(['equity'])
  const pnl = buildProfitAndLoss(rows)
  equity.push({
    accountId: '__current_period_profit__',
    accountCode: 'NET',
    accountName: 'Current Period Profit / (Loss)',
    accountType: 'equity',
    totalDebit: 0,
    totalCredit: 0,
    balance: pnl.netProfit,
  })
  const totalAssets = round2(assets.reduce((sum, row) => sum + row.balance, 0))
  const totalLiabilities = round2(liabilities.reduce((sum, row) => sum + row.balance, 0))
  const totalEquity = round2(equity.reduce((sum, row) => sum + row.balance, 0))
  return {
    assets,
    liabilities,
    equity,
    totalAssets,
    totalLiabilities,
    totalEquity,
    isBalanced: Math.abs(totalAssets - totalLiabilities - totalEquity) < 0.01,
  }
}
