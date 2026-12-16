import { and, eq, gte, inArray, isNotNull, lt, lte, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { accountIdForCode, ensureDefaultAccounts, syncBankOpeningBalance, ACCOUNT_CODES, ACCOUNT_ID_BY_CODE } from './journal'
import { receivableSummary } from '../outstanding'
import { payableSummary, supplierName } from '../payables'
import { normalizeReportDate } from '../lib/reportDate'
import {
  buildBalanceSheet,
  buildProfitAndLoss,
  buildTrialBalance,
  type AccountMovement,
  type BalanceSheetResult,
  type ProfitAndLossResult,
  type TrialBalanceResult,
} from './reportMath'

const round2 = (value: number) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100

/** Accounts whose normal balance is a debit (everything else is credit-normal). */
const debitNormalTypes = new Set(['asset', 'expense'])

export interface ReportRange {
  dateFrom?: string
  dateTo?: string
}

export function reportConditions(range: ReportRange = {}) {
  const conditions = []
  // Normalize first: an impossible month-end date must not reach Postgres.
  const dateFrom = normalizeReportDate(range.dateFrom)
  const dateTo = normalizeReportDate(range.dateTo)
  if (dateFrom) conditions.push(gte(schema.journalEntries.date, dateFrom))
  if (dateTo) conditions.push(lte(schema.journalEntries.date, dateTo))
  return conditions
}

export async function accountMovements(range: ReportRange = {}): Promise<AccountMovement[]> {
  if (!db) return []
  await ensureDefaultAccounts(db)
  await syncBankOpeningBalance(db)
  const conditions = reportConditions(range)
  const dateFrom = normalizeReportDate(range.dateFrom)
  const [rows, priorRows] = await Promise.all([
    db
      .select({
        accountId: schema.accounts.id,
        accountCode: schema.accounts.code,
        accountName: schema.accounts.name,
        accountType: schema.accounts.type,
        openingBalance: schema.accounts.openingBalance,
        periodDebit: sql<number>`coalesce(sum(case when ${schema.journalEntries.id} is not null then ${schema.journalEntryLines.debit} else 0 end), 0)`,
        periodCredit: sql<number>`coalesce(sum(case when ${schema.journalEntries.id} is not null then ${schema.journalEntryLines.credit} else 0 end), 0)`,
      })
      .from(schema.accounts)
      .leftJoin(schema.journalEntryLines, eq(schema.journalEntryLines.accountId, schema.accounts.id))
      .leftJoin(
        schema.journalEntries,
        and(eq(schema.journalEntries.id, schema.journalEntryLines.journalEntryId), ...conditions),
      )
      .groupBy(schema.accounts.id, schema.accounts.code, schema.accounts.name, schema.accounts.type, schema.accounts.openingBalance)
      .orderBy(schema.accounts.code),
    // A ranged trial balance / balance sheet needs the opening balance AS OF
    // the range start, not the company's first-ever opening. Everything posted
    // before `dateFrom` is folded into each account's opening here.
    dateFrom
      ? db
        .select({
          accountId: schema.journalEntryLines.accountId,
          debit: sql<number>`coalesce(sum(${schema.journalEntryLines.debit}), 0)`,
          credit: sql<number>`coalesce(sum(${schema.journalEntryLines.credit}), 0)`,
        })
        .from(schema.journalEntryLines)
        .innerJoin(schema.journalEntries, eq(schema.journalEntries.id, schema.journalEntryLines.journalEntryId))
        .where(lt(schema.journalEntries.date, dateFrom))
        .groupBy(schema.journalEntryLines.accountId)
      : Promise.resolve([] as Array<{ accountId: string; debit: number; credit: number }>),
  ])
  const priorByAccount = new Map(
    priorRows.map((row) => [row.accountId, { debit: round2(Number(row.debit ?? 0)), credit: round2(Number(row.credit ?? 0)) }]),
  )
  return rows.map((row) => {
    const opening = round2(Number(row.openingBalance ?? 0))
    const prior = priorByAccount.get(row.accountId)
    // Stored openings are on the account's NORMAL side (a positive liability
    // opening is a credit), while journal debits/credits are raw sides. Convert
    // the pre-range movement onto that same normal side before folding it in.
    const priorMovement = prior ? round2(prior.debit - prior.credit) : 0
    const normalMovement = debitNormalTypes.has(row.accountType) ? priorMovement : -priorMovement
    return {
      accountId: row.accountId,
      accountCode: row.accountCode,
      accountName: row.accountName,
      accountType: row.accountType,
      openingBalance: round2(opening + (prior ? normalMovement : 0)),
      periodDebit: round2(Number(row.periodDebit ?? 0)),
      periodCredit: round2(Number(row.periodCredit ?? 0)),
    }
  })
}

export function bankBalanceFromMovements(movements: AccountMovement[]) {
  const bank = movements.find((row) => row.accountCode === ACCOUNT_CODES.bank)
  const openingBalance = round2(bank?.openingBalance ?? 0)
  const periodDebit = round2(bank?.periodDebit ?? 0)
  const periodCredit = round2(bank?.periodCredit ?? 0)
  return {
    accountCode: ACCOUNT_CODES.bank,
    accountName: bank?.accountName ?? 'Bank Account',
    openingBalance,
    periodDebit,
    periodCredit,
    balance: round2(openingBalance + periodDebit - periodCredit),
  }
}

export async function bankBalanceReport(range: ReportRange = {}) {
  return bankBalanceFromMovements(await accountMovements(range))
}

export interface LedgerPayableLine {
  referenceType?: unknown
  referenceId?: unknown
  debit?: unknown
  credit?: unknown
}

export interface SupplierLedgerPayable {
  supplier: string
  balance: number
}

export function supplierLedgerPayableFromRows(
  rows: LedgerPayableLine[],
  invoiceSuppliers: Map<string, string> = new Map(),
  paymentSuppliers: Map<string, string> = new Map(),
  returnSuppliers: Map<string, string> = new Map(),
): SupplierLedgerPayable[] {
  const totals = new Map<string, number>()
  for (const row of rows) {
    const type = String(row.referenceType ?? '')
    const id = String(row.referenceId ?? '')
    let supplier = 'Unallocated'
    if (type === 'purchase-invoice') supplier = invoiceSuppliers.has(id) ? supplierName(invoiceSuppliers.get(id)) : 'Unallocated'
    else if (type === 'supplier-payment') supplier = paymentSuppliers.has(id) ? supplierName(paymentSuppliers.get(id)) : 'Unallocated'
    else if (type === 'purchase-return') supplier = returnSuppliers.has(id) ? supplierName(returnSuppliers.get(id)) : 'Unallocated'
    const liability = round2(Number(row.credit ?? 0) - Number(row.debit ?? 0))
    totals.set(supplier, round2((totals.get(supplier) ?? 0) + liability))
  }
  return [...totals.entries()]
    .filter(([, balance]) => Math.abs(balance) > 0.005)
    .map(([supplier, balance]) => ({ supplier, balance }))
    .sort((a, b) => b.balance - a.balance || a.supplier.localeCompare(b.supplier))
}

export async function supplierLedgerPayable(): Promise<SupplierLedgerPayable[]> {
  if (!db) return []
  const payableAccountId = await accountIdForCode(ACCOUNT_CODES.payable, db)
  const payableAccountIds = [...new Set([payableAccountId, ACCOUNT_ID_BY_CODE[ACCOUNT_CODES.payable]])]
  const [lines, invoices, payments, returns, account] = await Promise.all([
    db
      .select({
        referenceType: schema.journalEntries.referenceType,
        referenceId: schema.journalEntries.referenceId,
        debit: schema.journalEntryLines.debit,
        credit: schema.journalEntryLines.credit,
      })
      .from(schema.journalEntryLines)
      .innerJoin(schema.journalEntries, eq(schema.journalEntries.id, schema.journalEntryLines.journalEntryId))
      .where(inArray(schema.journalEntryLines.accountId, payableAccountIds)),
    db.select({ id: schema.purchaseInvoices.id, supplier: schema.purchaseInvoices.supplier }).from(schema.purchaseInvoices),
    db.select({ id: schema.supplierPayments.id, supplier: schema.supplierPayments.supplier }).from(schema.supplierPayments),
    db.select({ id: schema.purchaseReturns.id, supplier: schema.purchaseReturns.supplier }).from(schema.purchaseReturns),
    db.select({ openingBalance: schema.accounts.openingBalance }).from(schema.accounts).where(eq(schema.accounts.code, ACCOUNT_CODES.payable)).limit(1),
  ])
  const result = supplierLedgerPayableFromRows(
    lines,
    new Map(invoices.map((row) => [String(row.id), supplierName(row.supplier)])),
    new Map(payments.map((row) => [String(row.id), supplierName(row.supplier)])),
    new Map(returns.map((row) => [String(row.id), supplierName(row.supplier)])),
  )
  const opening = round2(Number(account[0]?.openingBalance ?? 0))
  if (Math.abs(opening) > 0.005) {
    const unallocated = result.find((row) => row.supplier === 'Unallocated')
    if (unallocated) unallocated.balance = round2(unallocated.balance + opening)
    else result.push({ supplier: 'Unallocated', balance: opening })
    result.sort((a, b) => b.balance - a.balance || a.supplier.localeCompare(b.supplier))
  }
  return result
}

export async function payablesReport() {
  const [summary, ledgerSuppliers] = await Promise.all([payableSummary(), supplierLedgerPayable()])
  return {
    ...summary,
    ledgerPayable: round2(ledgerSuppliers.reduce((sum, row) => sum + row.balance, 0)),
    ledgerSuppliers,
  }
}

export async function trialBalanceReport(range: ReportRange = {}): Promise<TrialBalanceResult> {
  return buildTrialBalance(await accountMovements(range))
}

export async function profitAndLossReport(range: ReportRange = {}): Promise<ProfitAndLossResult> {
  return buildProfitAndLoss(await accountMovements(range))
}

export async function balanceSheetReport(range: ReportRange = {}): Promise<BalanceSheetResult> {
  // The balance sheet is a point-in-time statement: it must reflect every
  // opening and every movement through `dateTo`. Honouring `dateFrom` here
  // would show only the window's movement and understate every balance.
  return buildBalanceSheet(await accountMovements({ dateTo: range.dateTo }))
}

export async function accountingDashboardReport(range: ReportRange = {}) {
  const [movements, receivables, payables, invoiceCount, expenseCount, shopifyOrders] = await Promise.all([
    accountMovements(range),
    receivableSummary(),
    payablesReport(),
    countRows(schema.salesInvoices),
    countRows(schema.expenses),
    countRows(schema.salesOrders, isNotNull(schema.salesOrders.shopifyId)),
  ])
  const pnl = buildProfitAndLoss(movements)
  const bank = bankBalanceFromMovements(movements)
  return {
    revenue: pnl.totalRevenue,
    expenses: pnl.totalExpenses,
    profit: pnl.netProfit,
    bankBalance: bank.balance,
    receivable: receivables.outstanding,
    payable: payables.outstanding,
    payableLedger: payables.ledgerPayable,
    receivables,
    payables,
    counts: {
      invoices: invoiceCount,
      expenses: expenseCount,
      shopifyOrders: Number(shopifyOrders ?? 0),
    },
  }
}

async function countRows(table: any, condition?: any) {
  if (!db) return 0
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(table)
    .where(condition)
  return Number(row?.count ?? 0)
}
