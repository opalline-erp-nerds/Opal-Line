import { request } from './core'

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
export interface JournalEntry {
  id: string
  entryNumber: string
  date: string
  description: string | null
  reference: string | null
  referenceType: string | null
  referenceId: string | null
  isAuto: boolean
  branchId: string | null
  createdBy: string | null
  createdAt: string
}
export interface Account {
  id: string
  code: string
  name: string
  type: string
  subType: string | null
  parentId: string | null
  isGroup: boolean
  openingBalance: number
  currentBalance: number
  currency: string
  branchId: string | null
  isActive: boolean
  createdAt: string
}
export interface LedgerLine {
  id: string
  journalEntryId: string
  accountId: string
  accountCode: string | null
  accountName: string | null
  debit: number
  credit: number
  description: string | null
}
export interface LedgerRow extends JournalEntry {
  source: 'shopify' | 'erp' | 'manual' | 'system'
  lines: LedgerLine[]
  totalDebit: number
  totalCredit: number
}
export interface CustomerOutstanding {
  customer: string
  invoiceCount: number
  outstanding: number
  oldestDate: string | null
}
export interface ReceivablesSummary {
  outstanding: number
  paid: number
  credited: number
  invoicedTotal: number
  invoiceCount: number
  customers: CustomerOutstanding[]
}
export interface SupplierPayable {
  supplier: string
  invoiceCount: number
  invoicedTotal: number
  paid: number
  credits: number
  outstanding: number
  oldestDate: string | null
}
export interface SupplierLedgerPayable {
  supplier: string
  balance: number
}
export interface PayablesSummary {
  outstanding: number
  paid: number
  invoicedTotal: number
  invoiceCount: number
  credits: number
  suppliers: SupplierPayable[]
  ledgerPayable: number
  ledgerSuppliers: SupplierLedgerPayable[]
}
export interface BankBalanceSummary {
  accountCode: string
  accountName: string
  openingBalance: number
  periodDebit: number
  periodCredit: number
  balance: number
}
export interface AccountingDashboard {
  revenue: number
  expenses: number
  profit: number
  bankBalance: number
  receivable: number
  payable: number
  payableLedger: number
  receivables: ReceivablesSummary
  payables: PayablesSummary
  counts: { invoices: number; expenses: number; shopifyOrders: number }
}
export interface UnifiedTransaction {
  id: string
  date: string
  type: string
  ref: string | null
  party: string | null
  customer?: string | null
  amount: number
  status: string | null
  source: 'shopify' | 'erp'
  journalPosted: boolean
}

export const accountingApi = {
  getAccounts: () => request<Account[]>('/accounts'),
  createAccount: (body: { code: string; name: string; type: string; subType?: string; parentId?: string; openingBalance?: number }) =>
    request<Account>('/accounts', { method: 'POST', body: JSON.stringify(body) }),
  updateAccount: (id: string, body: Partial<{ name: string; type: string; subType: string; isActive: boolean }>) =>
    request<Account>(`/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  getTrialBalance: (params?: { dateFrom?: string; dateTo?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<TrialBalanceResult>(`/accounts/trial-balance${suffix}`)
  },
  getProfitAndLoss: (params?: { dateFrom?: string; dateTo?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<ProfitAndLossResult>(`/accounts/profit-and-loss${suffix}`)
  },
  getBalanceSheet: (params?: { dateFrom?: string; dateTo?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<BalanceSheetResult>(`/accounts/balance-sheet${suffix}`)
  },
  getJournalEntries: (params?: { dateFrom?: string; dateTo?: string; referenceType?: string; source?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    if (params?.referenceType) q.set('referenceType', params.referenceType)
    if (params?.source) q.set('source', params.source)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<JournalEntry[]>(`/accounts/journal-entries${suffix}`)
  },
  createJournalEntry: (body: { date: string; description?: string; reference?: string; referenceType?: string; referenceId?: string; lines: Array<{ accountId?: string; accountCode?: string; debit: number; credit: number; description?: string }> }) =>
    request<{ id: string; entryNumber: string; created: boolean }>('/accounts/journal-entries', { method: 'POST', body: JSON.stringify(body) }),
  postInvoiceToJournal: (invoiceId: string) =>
    request<{ id: string; entryNumber: string }>(`/accounts/journal-entries/post/${invoiceId}`, { method: 'POST' }),
  getLedger: (params?: { dateFrom?: string; dateTo?: string; source?: string; search?: string; accountId?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    if (params?.source && params.source !== 'all') q.set('source', params.source)
    if (params?.search) q.set('search', params.search)
    if (params?.accountId) q.set('accountId', params.accountId)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<LedgerRow[]>(`/accounts/ledger${suffix}`)
  },
  getLedgerEntry: (id: string) => request<LedgerRow>(`/accounts/ledger/${encodeURIComponent(id)}`),
  getBankBalance: (params?: { dateFrom?: string; dateTo?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<BankBalanceSummary>(`/accounts/bank-balance${suffix}`)
  },
  getDashboard: (params?: { dateFrom?: string; dateTo?: string }) => {
    const q = new URLSearchParams()
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<AccountingDashboard>(`/accounts/dashboard${suffix}`)
  },
  getReceivables: () => request<ReceivablesSummary>('/accounts/receivables'),
  getPayables: () => request<PayablesSummary>('/accounts/payables'),
  getUnifiedTransactions: (params?: { source?: string; limit?: number; dateFrom?: string; dateTo?: string }) => {
    const q = new URLSearchParams()
    if (params?.source && params.source !== 'all') q.set('source', params.source)
    if (params?.limit) q.set('limit', String(params.limit))
    if (params?.dateFrom) q.set('dateFrom', params.dateFrom)
    if (params?.dateTo) q.set('dateTo', params.dateTo)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<UnifiedTransaction[]>(`/accounts/unified-transactions${suffix}`)
  },
  reconcileShopify: (params?: { dateFrom?: string; dateTo?: string }) =>
    request<{
      totalShopifyOrders: number
      matched: number
      missingInvoice: number
      mismatched: number
      ordersWithRefunds: number
      /** Net completed refunds inside the window, in shop currency. */
      refundedAmount: number
      missingJournal: number
      unmatchedRefunds: number
      paymentsChecked: number
      missingPaymentJournal: number
      /** Mismatch tolerance the run used (0.01). */
      tolerance: number
    }>(`/accounts/reconcile/shopify`, {
      method: 'POST',
      body: JSON.stringify({ dateFrom: params?.dateFrom, dateTo: params?.dateTo }),
    }),
  reconcileJournals: () => request<{ scanned: number; changed: number; failed: number }>('/accounts/reconcile/journals', { method: 'POST' }),
  getHsnSummary: (params?: { month?: number; year?: number }) => {
    const q = new URLSearchParams()
    if (params?.month) q.set('month', String(params.month))
    if (params?.year) q.set('year', String(params.year))
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<{ hsn: string; description: string; qty: number; taxableValue: number; cgst: number; sgst: number; igst: number; totalTax: number }[]>(`/db/reports/hsn${suffix}`)
  },
  getGstReconciliation: (params?: { month?: number; year?: number }) => {
    const q = new URLSearchParams()
    if (params?.month) q.set('month', String(params.month))
    if (params?.year) q.set('year', String(params.year))
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<{ outputGst: number; inputGst: number; netPayable: number; b2bTaxable: number; b2cTaxable: number; mismatches: Array<{ invoiceNumber: string; expected: number; actual: number; diff: number }> }>(`/db/reports/gst-reconciliation${suffix}`)
  },
}
