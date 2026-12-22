import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  BookOpen,
  Calculator,
  DollarSign,
  FileSpreadsheet,
  Landmark,
  Loader2,
  Plus,
  RefreshCw,
  Scale,
  TrendingDown,
  TrendingUp,
  Wallet,
  ListFilter,
  ChevronDown,
  ChevronRight,
} from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useAuth } from '@/auth/auth-context'
import { accountingApi } from '@/lib/api'
import type {
  Account,
  TrialBalanceResult,
  ProfitAndLossResult,
  BalanceSheetResult,
  AccountingDashboard,
  ReceivablesSummary,
  UnifiedTransaction,
  LedgerRow,
} from '@/lib/api'
import { formatCurrency, formatDate, todayIST } from '@/lib/format'

const selectClass = 'h-9 rounded-md border border-input bg-background px-3 text-sm'

function ErrorBanner({ message, onRetry }: { message: string | null; onRetry?: () => void }) {
  if (!message) return null
  return (
    <Card className="flex flex-wrap items-center gap-2 border-red-300 bg-red-50/60 p-3 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300">
      <AlertCircle className="h-4 w-4" />
      <span className="flex-1">{message}</span>
      {onRetry && <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>}
    </Card>
  )
}

function RangeFilters({ dateFrom, dateTo, onFrom, onTo }: {
  dateFrom: string
  dateTo: string
  onFrom: (value: string) => void
  onTo: (value: string) => void
}) {
  return (
    <>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">From</Label>
        <Input type="date" value={dateFrom} onChange={(event) => onFrom(event.target.value)} className="w-[160px]" />
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">To</Label>
        <Input type="date" value={dateTo} onChange={(event) => onTo(event.target.value)} className="w-[160px]" />
      </div>
    </>
  )
}

export default function AccountingPage() {
  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title="Double-Entry Accounting"
        subtitle="Unified Shopify + ERP accounting dashboard, ledger, transactions, and reports"
        icon={<Calculator className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />}
        iconTileClassName="bg-primary text-primary-foreground ring-primary dark:bg-primary dark:text-primary-foreground dark:ring-primary"
      />
      <Tabs defaultValue="dashboard">
        <TabsList className="flex flex-wrap h-auto">
          <TabsTrigger value="dashboard"><Wallet className="h-4 w-4" /> Dashboard</TabsTrigger>
          <TabsTrigger value="transactions"><ListFilter className="h-4 w-4" /> Transactions</TabsTrigger>
          <TabsTrigger value="trial-balance"><Scale className="h-4 w-4" /> Trial Balance</TabsTrigger>
          <TabsTrigger value="profit-loss"><TrendingUp className="h-4 w-4" /> Profit & Loss</TabsTrigger>
          <TabsTrigger value="balance-sheet"><Landmark className="h-4 w-4" /> Balance Sheet</TabsTrigger>
          <TabsTrigger value="journal"><BookOpen className="h-4 w-4" /> Journal / Ledger</TabsTrigger>
        </TabsList>
        <TabsContent value="dashboard"><DashboardTab /></TabsContent>
        <TabsContent value="transactions"><TransactionsTab /></TabsContent>
        <TabsContent value="trial-balance"><TrialBalanceTab /></TabsContent>
        <TabsContent value="profit-loss"><ProfitLossTab /></TabsContent>
        <TabsContent value="balance-sheet"><BalanceSheetTab /></TabsContent>
        <TabsContent value="journal"><JournalEntriesTab /></TabsContent>
      </Tabs>
    </div>
  )
}

/** What `POST /accounts/reconcile/shopify` returns (see accounting/shopifyReconcile.ts). */
export interface ShopifyReconcileBreakdown {
  totalShopifyOrders: number
  matched: number
  missingInvoice: number
  mismatched: number
  ordersWithRefunds: number
  /** Net completed refunds inside the window, in shop currency. */
  refundedAmount?: number
  missingJournal: number
  unmatchedRefunds: number
  paymentsChecked?: number
  missingPaymentJournal?: number
  /** Mismatch tolerance the run used (0.01). */
  tolerance?: number
}

/**
 * The reconcile result panel. Exported (and fed the result as a prop) so the
 * breakdown — refunds netted, payments checked, the tolerance — is unit
 * testable without mounting the page.
 */
export function ShopifyReconcilePanel({ result }: { result: ShopifyReconcileBreakdown }) {
  const tolerance = result.tolerance ?? 0.01
  return (
    <div className="rounded-lg border bg-muted/30 p-3 text-xs" data-testid="shopify-reconcile-results">
      <p className="font-medium text-foreground">
        Shopify reconciliation — {formatCurrency(tolerance)} tolerance
      </p>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        <span>Orders: <strong className="text-foreground">{result.totalShopifyOrders}</strong></span>
        <span>Matched: <strong className="text-foreground">{result.matched}</strong></span>
        <span>Mismatched: <strong className={result.mismatched > 0 ? 'text-red-600 dark:text-red-400' : 'text-foreground'}>{result.mismatched}</strong></span>
        <span>Missing invoices: <strong className="text-foreground">{result.missingInvoice}</strong></span>
        <span>Missing journals: <strong className="text-foreground">{result.missingJournal}</strong></span>
        <span>Orders with refunds: <strong className="text-foreground">{result.ordersWithRefunds}</strong></span>
        <span>
          Refunded (net): <strong className="text-foreground">{formatCurrency(result.refundedAmount ?? 0)}</strong>
        </span>
        <span>
          Unmatched refunds: <strong className="text-foreground">{result.unmatchedRefunds}</strong>
        </span>
        {result.paymentsChecked != null && (
          <span>
            Payments checked: <strong className="text-foreground">{result.paymentsChecked}</strong>
          </span>
        )}
        {(result.missingPaymentJournal ?? 0) > 0 && (
          <span className="text-red-600 dark:text-red-400">
            Payments without journal: <strong>{result.missingPaymentJournal}</strong>
          </span>
        )}
      </div>
      {result.mismatched > 0 && (
        <p className="mt-1.5 text-amber-700 dark:text-amber-300">
          {result.mismatched} order(s) differ from their invoice total by more than {formatCurrency(tolerance)}.
        </p>
      )}
      {(result.missingPaymentJournal ?? 0) > 0 && (
        <p className="mt-1 text-red-600 dark:text-red-400">
          {result.missingPaymentJournal} payment(s) have no payment journal — run Repair Journals.
        </p>
      )}
    </div>
  )
}

function DashboardTab() {
  const { hasPagePermission } = useAuth()
  // POST /accounts/reconcile/* requires `accounts:edit` — a read-only role must
  // not be offered buttons that can only answer 403.
  const canReconcile = hasPagePermission('/accounts/accounting', 'edit')
  const [data, setData] = useState<AccountingDashboard | null>(null)
  const [receivables, setReceivables] = useState<ReceivablesSummary | null>(null)
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [shopifyResult, setShopifyResult] = useState<Awaited<ReturnType<typeof accountingApi.reconcileShopify>> | null>(null)

  const load = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const [dashboard, outstanding] = await Promise.all([
        accountingApi.getDashboard({ dateFrom: dateFrom || undefined, dateTo: dateTo || undefined }),
        accountingApi.getReceivables(),
      ])
      setData(dashboard)
      setReceivables(outstanding)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load accounting dashboard')
    } finally {
      setBusy(false)
    }
  }, [dateFrom, dateTo])
  useEffect(() => { queueMicrotask(load) }, [load])

  const reconcile = async (kind: 'shopify' | 'journals') => {
    setBusy(true)
    setMessage(null)
    try {
      if (kind === 'shopify') {
        const result = await accountingApi.reconcileShopify({ dateFrom: dateFrom || undefined, dateTo: dateTo || undefined })
        setShopifyResult(result)
      } else {
        setShopifyResult(null)
        const result = await accountingApi.reconcileJournals()
        setMessage(`Journals: ${result.scanned} records scanned, ${result.changed} repaired, ${result.failed} failed`)
        await load()
      }
    } catch (err) {
      if (kind === 'shopify') setShopifyResult(null)
      setMessage(err instanceof Error ? err.message : 'Reconciliation failed')
    } finally {
      setBusy(false)
    }
  }

  const cards = data ? [
    { label: 'Revenue', value: data.revenue, icon: TrendingUp, tone: 'text-emerald-400 bg-emerald-500/10' },
    { label: 'Expenses', value: data.expenses, icon: TrendingDown, tone: 'text-red-400 bg-red-500/10' },
    { label: 'Profit', value: data.profit, icon: DollarSign, tone: data.profit >= 0 ? 'text-emerald-400 bg-emerald-500/10' : 'text-red-400 bg-red-500/10' },
    { label: 'Bank Balance', value: data.bankBalance, icon: Landmark, tone: 'text-sky-400 bg-sky-500/10' },
    { label: 'Receivable', value: data.receivable, icon: Wallet, tone: 'text-amber-400 bg-amber-500/10' },
    { label: 'Payable', value: data.payable, icon: FileSpreadsheet, tone: 'text-amber-400 bg-amber-500/10' },
  ] : []
  const glPayableBySupplier = data ? new Map(data.payables.ledgerSuppliers.map((row) => [row.supplier, row.balance])) : new Map<string, number>()

  return (
    <div className="space-y-4">
      <ErrorBanner message={error} onRetry={load} />
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-4">
          <RangeFilters dateFrom={dateFrom} dateTo={dateTo} onFrom={setDateFrom} onTo={setDateTo} />
          <Button variant="outline" size="sm" onClick={load} disabled={busy}><RefreshCw className="h-4 w-4" /> Refresh</Button>
          {canReconcile && (
            <Button variant="outline" size="sm" onClick={() => reconcile('shopify')} disabled={busy}>Reconcile Shopify</Button>
          )}
          {canReconcile && (
            <Button variant="outline" size="sm" onClick={() => reconcile('journals')} disabled={busy}>Repair Journals</Button>
          )}
          {!canReconcile && (
            <span className="text-xs text-muted-foreground">
              Reconciliation needs the Accounts module&apos;s edit permission on this page.
            </span>
          )}
          {message && <span className="text-xs text-muted-foreground">{message}</span>}
          {data && (
            <div className="ml-auto flex gap-2 text-xs text-muted-foreground">
              <Badge variant="outline">Invoices: {data.counts.invoices}</Badge>
              <Badge variant="outline">Expenses: {data.counts.expenses}</Badge>
              <Badge variant="outline">Shopify Orders: {data.counts.shopifyOrders}</Badge>
            </div>
          )}
        </CardContent>
      </Card>
      {shopifyResult && <ShopifyReconcilePanel result={shopifyResult} />}
      {busy && !data ? <Card className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading dashboard...</Card> : null}
      {!data ? null : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {cards.map((card) => (
              <Card key={card.label} className="p-4">
                <div className="flex items-center gap-3">
                  <div className={`flex h-10 w-10 items-center justify-center rounded-lg ${card.tone}`}><card.icon className="h-5 w-5" /></div>
                  <div>
                    <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{card.label}</p>
                    <p className="text-lg font-bold text-foreground">{formatCurrency(card.value)}</p>
                  </div>
                </div>
              </Card>
            ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Customer-wise Outstanding</CardTitle>
              <CardDescription>Actual unpaid invoice balances, net of successful payments</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {!receivables || receivables.customers.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted-foreground">No customer receivables outstanding.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Customer</TableHead><TableHead className="text-right">Open Invoices</TableHead><TableHead>Oldest</TableHead><TableHead className="text-right">Outstanding</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {receivables.customers.map((customer) => (
                      <TableRow key={customer.customer}>
                        <TableCell className="font-medium">{customer.customer}</TableCell>
                        <TableCell className="text-right tabular-nums">{customer.invoiceCount}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">{customer.oldestDate ? String(customer.oldestDate).slice(0, 10) : '—'}</TableCell>
                        <TableCell className="text-right font-semibold tabular-nums">{formatCurrency(customer.outstanding)}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow className="border-t-2 bg-muted/50 font-bold">
                      <TableCell colSpan={3}>Total</TableCell>
                      <TableCell className="text-right tabular-nums">{formatCurrency(receivables.outstanding)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Supplier-wise Outstanding</CardTitle>
              <CardDescription>Unpaid purchase invoices after payments, returns and credit notes</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {data.payables.suppliers.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted-foreground">No supplier payables outstanding.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Supplier</TableHead>
                      <TableHead className="text-right">Open Invoices</TableHead>
                      <TableHead>Oldest</TableHead>
                      <TableHead className="text-right">Outstanding</TableHead>
                      <TableHead className="text-right">GL Payable</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.payables.suppliers.map((supplier) => (
                      <TableRow key={supplier.supplier}>
                        <TableCell className="font-medium">{supplier.supplier}</TableCell>
                        <TableCell className="text-right tabular-nums">{supplier.invoiceCount}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">{supplier.oldestDate ?? '—'}</TableCell>
                        <TableCell className="text-right font-semibold tabular-nums">{formatCurrency(supplier.outstanding)}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatCurrency(glPayableBySupplier.get(supplier.supplier) ?? 0)}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow className="border-t-2 bg-muted/50 font-bold">
                      <TableCell colSpan={3}>Total</TableCell>
                      <TableCell className="text-right tabular-nums">{formatCurrency(data.payables.outstanding)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatCurrency(data.payableLedger)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}

function TransactionsTab() {
  const [rows, setRows] = useState<UnifiedTransaction[]>([])
  const [source, setSource] = useState<'all' | 'shopify' | 'erp'>('all')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setRows(await accountingApi.getUnifiedTransactions({ source, dateFrom: dateFrom || undefined, dateTo: dateTo || undefined, limit: 200 }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load transactions')
    } finally {
      setLoading(false)
    }
  }, [source, dateFrom, dateTo])
  useEffect(() => { queueMicrotask(load) }, [load])

  return (
    <div className="space-y-4">
      <ErrorBanner message={error} onRetry={load} />
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-4">
          <RangeFilters dateFrom={dateFrom} dateTo={dateTo} onFrom={setDateFrom} onTo={setDateTo} />
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Source</Label>
            <Select value={source} onValueChange={(value) => setSource(value as 'all' | 'shopify' | 'erp')} className={selectClass} options={[{ value: 'all', label: 'All' }, { value: 'shopify', label: 'Shopify' }, { value: 'erp', label: 'ERP' }]} />
          </div>
          <Button variant="outline" size="sm" onClick={load}>Refresh</Button>
          <div className="ml-auto text-xs text-muted-foreground">{rows.length} transactions</div>
        </CardContent>
      </Card>
      {loading ? <Card className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading transactions...</Card> :
        rows.length === 0 ? <Card className="p-8 text-center text-sm text-muted-foreground">No transactions found.</Card> :
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type</TableHead><TableHead>Ref</TableHead><TableHead>Party</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Status</TableHead><TableHead>Source</TableHead><TableHead>Journal</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={`${row.type}-${row.id}`}>
                <TableCell className="text-sm">{row.date ? String(row.date).slice(0, 10) : '—'}</TableCell>
                <TableCell className="text-sm">{row.type}</TableCell>
                <TableCell className="font-mono text-xs">{row.ref || '—'}</TableCell>
                <TableCell className="text-sm">{row.party ?? row.customer ?? '—'}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(Number(row.amount || 0))}</TableCell>
                <TableCell><Badge variant="outline" className="text-[10px] capitalize">{row.status || '—'}</Badge></TableCell>
                <TableCell><Badge variant={row.source === 'shopify' ? 'info' : 'outline'} className="text-[10px] uppercase">{row.source}</Badge></TableCell>
                <TableCell><Badge variant={row.journalPosted ? 'success' : 'outline'} className="text-[10px]">{row.journalPosted ? 'Posted' : 'Not posted'}</Badge></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table></CardContent></Card>}
    </div>
  )
}

function TrialBalanceTab() {
  const [data, setData] = useState<TrialBalanceResult | null>(null)
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await accountingApi.getTrialBalance({ dateFrom: dateFrom || undefined, dateTo: dateTo || undefined }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load trial balance')
    } finally {
      setLoading(false)
    }
  }, [dateFrom, dateTo])
  useEffect(() => { queueMicrotask(load) }, [load])

  return (
    <div className="space-y-4">
      <ErrorBanner message={error} onRetry={load} />
      <Card><CardContent className="flex flex-wrap items-end gap-3 p-4">
        <RangeFilters dateFrom={dateFrom} dateTo={dateTo} onFrom={setDateFrom} onTo={setDateTo} />
        <Button variant="outline" size="sm" onClick={load}>Apply Filters</Button>
        {data && <Badge variant={data.isBalanced ? 'success' : 'danger'} className="ml-auto">{data.isBalanced ? 'Balanced' : 'Unbalanced'}</Badge>}
      </CardContent></Card>
      {loading ? <Card className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading trial balance...</Card> :
        !data || data.accounts.length === 0 ? <Card className="p-8 text-center text-sm text-muted-foreground">No accounts found.</Card> :
        <Card>
          <CardHeader><CardTitle className="text-sm">Trial Balance</CardTitle><CardDescription>All accounts with opening balances and period movements</CardDescription></CardHeader>
          <CardContent className="p-0"><Table>
            <TableHeader><TableRow><TableHead>Code</TableHead><TableHead>Account</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead><TableHead className="text-right">Balance</TableHead></TableRow></TableHeader>
            <TableBody>
              {data.accounts.map((row) => (
                <TableRow key={row.accountId}>
                  <TableCell className="font-mono text-xs">{row.accountCode}</TableCell>
                  <TableCell className="font-medium">{row.accountName}</TableCell>
                  <TableCell><Badge variant="outline" className="text-[10px] capitalize">{row.accountType}</Badge></TableCell>
                  <TableCell className="text-right tabular-nums">{row.totalDebit > 0 ? formatCurrency(row.totalDebit) : '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.totalCredit > 0 ? formatCurrency(row.totalCredit) : '—'}</TableCell>
                  <TableCell className={`text-right font-semibold tabular-nums ${row.balance < 0 ? 'text-red-600 dark:text-red-400' : ''}`}>{formatCurrency(row.balance)}</TableCell>
                </TableRow>
              ))}
              <TableRow className="border-t-2 bg-muted/50 font-bold">
                <TableCell colSpan={3}>Totals</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(data.totalDebit)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(data.totalCredit)}</TableCell>
                <TableCell className={`text-right tabular-nums ${data.isBalanced ? 'text-success-700' : 'text-red-600 dark:text-red-400'}`}>{data.isBalanced ? 'Balanced' : `Difference ${formatCurrency(Math.abs(data.totalDebit - data.totalCredit))}`}</TableCell>
              </TableRow>
            </TableBody>
          </Table></CardContent>
        </Card>}
    </div>
  )
}

function ProfitLossTab() {
  const [data, setData] = useState<ProfitAndLossResult | null>(null)
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await accountingApi.getProfitAndLoss({ dateFrom: dateFrom || undefined, dateTo: dateTo || undefined }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load profit and loss')
    } finally {
      setLoading(false)
    }
  }, [dateFrom, dateTo])
  useEffect(() => { queueMicrotask(load) }, [load])

  return (
    <div className="space-y-4">
      <ErrorBanner message={error} onRetry={load} />
      <Card><CardContent className="flex flex-wrap items-end gap-3 p-4">
        <RangeFilters dateFrom={dateFrom} dateTo={dateTo} onFrom={setDateFrom} onTo={setDateTo} />
        <Button variant="outline" size="sm" onClick={load}>Apply Filters</Button>
      </CardContent></Card>
      {loading ? <Card className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading P&L statement...</Card> : !data ? <Card className="p-8 text-center text-sm text-muted-foreground">No financial data available.</Card> : (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <Card className="p-4"><p className="text-[11px] uppercase tracking-wide text-muted-foreground">Total Revenue</p><p className="text-lg font-bold text-success-700">{formatCurrency(data.totalRevenue)}</p></Card>
            <Card className="p-4"><p className="text-[11px] uppercase tracking-wide text-muted-foreground">Total Expenses</p><p className="text-lg font-bold text-red-600 dark:text-red-400">{formatCurrency(data.totalExpenses)}</p></Card>
            <Card className="p-4"><p className="text-[11px] uppercase tracking-wide text-muted-foreground">Net Profit / (Loss)</p><p className={`text-lg font-bold ${data.netProfit >= 0 ? 'text-success-700' : 'text-red-600 dark:text-red-400'}`}>{formatCurrency(data.netProfit)}</p></Card>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {([['Revenue', data.revenue, 'text-success-700'], ['Expenses', data.expenses, 'text-red-600 dark:text-red-400']] as const).map(([title, rows, tone]) => (
              <Card key={title}>
                <CardHeader><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
                <CardContent className="p-0">
                  {rows.length === 0 ? <p className="px-5 py-4 text-xs text-muted-foreground">No accounts</p> : (
                    <Table>
                      <TableHeader><TableRow><TableHead>Account</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {rows.map((row) => (
                          <TableRow key={row.accountId}>
                            <TableCell><span className="mr-2 font-mono text-[10px] text-muted-foreground">{row.accountCode}</span>{row.accountName}</TableCell>
                            <TableCell className={`text-right font-semibold tabular-nums ${tone}`}>{formatCurrency(row.amount)}</TableCell>
                          </TableRow>
                        ))}
                        <TableRow className="bg-muted/50 font-bold"><TableCell>Total {title}</TableCell><TableCell className={`text-right tabular-nums ${tone}`}>{formatCurrency(title === 'Revenue' ? data.totalRevenue : data.totalExpenses)}</TableCell></TableRow>
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function BalanceSheetTab() {
  const [data, setData] = useState<BalanceSheetResult | null>(null)
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await accountingApi.getBalanceSheet({ dateFrom: dateFrom || undefined, dateTo: dateTo || undefined }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load balance sheet')
    } finally {
      setLoading(false)
    }
  }, [dateFrom, dateTo])
  useEffect(() => { queueMicrotask(load) }, [load])

  return (
    <div className="space-y-4">
      <ErrorBanner message={error} onRetry={load} />
      <Card><CardContent className="flex flex-wrap items-end gap-3 p-4">
        <RangeFilters dateFrom={dateFrom} dateTo={dateTo} onFrom={setDateFrom} onTo={setDateTo} />
        <Button variant="outline" size="sm" onClick={load}>Apply Filters</Button>
        {data && <Badge variant={data.isBalanced ? 'success' : 'danger'} className="ml-auto">{data.isBalanced ? 'Balanced' : 'Unbalanced'}</Badge>}
      </CardContent></Card>
      {loading ? <Card className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading balance sheet...</Card> : !data ? <Card className="p-8 text-center text-sm text-muted-foreground">No balance sheet data available.</Card> : (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <Card className="p-4"><p className="text-[11px] uppercase tracking-wide text-muted-foreground">Total Assets</p><p className="text-lg font-bold">{formatCurrency(data.totalAssets)}</p></Card>
            <Card className="p-4"><p className="text-[11px] uppercase tracking-wide text-muted-foreground">Total Liabilities</p><p className="text-lg font-bold">{formatCurrency(data.totalLiabilities)}</p></Card>
            <Card className="p-4"><p className="text-[11px] uppercase tracking-wide text-muted-foreground">Total Equity</p><p className="text-lg font-bold">{formatCurrency(data.totalEquity)}</p></Card>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {([['Assets', data.assets, data.totalAssets], ['Liabilities', data.liabilities, data.totalLiabilities], ['Equity', data.equity, data.totalEquity]] as const).map(([title, rows, total]) => (
              <Card key={title}>
                <CardHeader><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
                <CardContent className="p-0">
                  {rows.length === 0 ? <p className="px-5 py-4 text-xs text-muted-foreground">No accounts</p> : (
                    <Table>
                      <TableHeader><TableRow><TableHead>Account</TableHead><TableHead className="text-right">Balance</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {rows.map((row) => (
                          <TableRow key={row.accountId}>
                            <TableCell><span className="mr-2 font-mono text-[10px] text-muted-foreground">{row.accountCode}</span>{row.accountName}</TableCell>
                            <TableCell className="text-right font-semibold tabular-nums">{formatCurrency(row.balance)}</TableCell>
                          </TableRow>
                        ))}
                        <TableRow className="bg-muted/50 font-bold"><TableCell>Total {title}</TableCell><TableCell className="text-right tabular-nums">{formatCurrency(total)}</TableCell></TableRow>
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
          <Card className="p-5">
            <div className="flex items-center justify-between text-sm"><span className="text-muted-foreground">Liabilities + Equity</span><span className="font-semibold tabular-nums">{formatCurrency(data.totalLiabilities + data.totalEquity)}</span></div>
            <Separator className="my-2" />
            <div className="flex items-center justify-between text-sm"><span className="font-semibold">Assets = Liabilities + Equity</span><Badge variant={data.isBalanced ? 'success' : 'danger'}>{data.isBalanced ? 'Balanced' : `Difference ${formatCurrency(Math.abs(data.totalAssets - data.totalLiabilities - data.totalEquity))}`}</Badge></div>
          </Card>
        </>
      )}
    </div>
  )
}

type ManualLine = { key: string; accountId: string; debit: string; credit: string }
let manualLineSequence = 0

function newManualLine(): ManualLine {
  return { key: `line-${++manualLineSequence}`, accountId: '', debit: '', credit: '' }
}

function JournalEntriesTab() {
  const { hasPagePermission } = useAuth()
  const canPost = hasPagePermission('/accounts/accounting', 'edit')
  const ledgerRequestRef = useRef(0)
  const [entries, setEntries] = useState<LedgerRow[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [source, setSource] = useState<'all' | 'shopify' | 'erp' | 'manual' | 'system'>('all')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [manual, setManual] = useState(() => ({ date: todayIST(), description: '', reference: '', lines: [newManualLine(), newManualLine()] }))
  const [error, setError] = useState<string | null>(null)
  const [accountError, setAccountError] = useState<string | null>(null)
  const [manualError, setManualError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    const requestId = ++ledgerRequestRef.current
    setLoading(true)
    setError(null)
    try {
      const rows = await accountingApi.getLedger({ dateFrom: dateFrom || undefined, dateTo: dateTo || undefined, source, search: search || undefined })
      if (requestId !== ledgerRequestRef.current) return
      setEntries(rows)
    } catch (err) {
      if (requestId !== ledgerRequestRef.current) return
      setError(err instanceof Error ? err.message : 'Failed to load journal entries')
    } finally {
      if (requestId === ledgerRequestRef.current) setLoading(false)
    }
  }, [dateFrom, dateTo, source, search])

  const loadAccounts = useCallback(async () => {
    setAccountError(null)
    try {
      const rows = await accountingApi.getAccounts()
      setAccounts(rows.filter((row) => row.isActive))
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : 'Failed to load accounts')
    }
  }, [])

  useEffect(() => { queueMicrotask(load) }, [load])
  useEffect(() => { queueMicrotask(loadAccounts) }, [loadAccounts])
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 300)
    return () => clearTimeout(timer)
  }, [searchInput])

  const updateLine = (index: number, patch: Partial<ManualLine>) => {
    setManual((current) => ({ ...current, lines: current.lines.map((line, i) => i === index ? { ...line, ...patch } : line) }))
  }

  const createEntry = async () => {
    if (saving || !canPost) return
    const parsed = manual.lines.map((line) => ({
      accountId: line.accountId,
      debit: Number(line.debit || 0),
      credit: Number(line.credit || 0),
    }))
    const totalDebit = parsed.reduce((sum, line) => sum + line.debit, 0)
    const totalCredit = parsed.reduce((sum, line) => sum + line.credit, 0)
    if (!manual.date) {
      setManualError('Select an entry date')
      return
    }
    if (!manual.description.trim()) {
      setManualError('Enter a journal description')
      return
    }
    if (parsed.length < 2 || parsed.some((line) => !line.accountId)) {
      setManualError('Select an account for every line (at least two lines)')
      return
    }
    if (parsed.some((line) => !Number.isFinite(line.debit) || !Number.isFinite(line.credit) || line.debit < 0 || line.credit < 0 || (line.debit > 0 && line.credit > 0) || (line.debit === 0 && line.credit === 0))) {
      setManualError('Each line needs one positive debit or credit, never both')
      return
    }
    if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) > 0.009) {
      setManualError(`Debit ${formatCurrency(totalDebit)} must equal credit ${formatCurrency(totalCredit)}`)
      return
    }
    setManualError(null)
    setSaving(true)
    try {
      await accountingApi.createJournalEntry({
        date: manual.date,
        description: manual.description.trim(),
        reference: manual.reference.trim() || undefined,
        lines: parsed.map((line) => ({ accountId: line.accountId, debit: line.debit, credit: line.credit })),
      })
      setManual((current) => ({ ...current, description: '', reference: '', lines: [newManualLine(), newManualLine()] }))
      await load()
    } catch (err) {
      setManualError(err instanceof Error ? err.message : 'Failed to create journal entry')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      <ErrorBanner message={error} onRetry={load} />
      <ErrorBanner message={accountError} onRetry={loadAccounts} />
      <Card>
        <CardHeader><CardTitle className="text-sm">New Manual Journal Entry</CardTitle><CardDescription>Debits and credits must balance</CardDescription></CardHeader>
        <CardContent className="space-y-3">
          <ErrorBanner message={manualError} />
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1"><Label className="text-xs text-muted-foreground">Date</Label><Input type="date" value={manual.date} onChange={(event) => setManual({ ...manual, date: event.target.value })} className="w-[160px]" /></div>
            <div className="space-y-1 flex-1 min-w-[200px]"><Label className="text-xs text-muted-foreground">Description</Label><Input value={manual.description} onChange={(event) => setManual({ ...manual, description: event.target.value })} placeholder="Journal description" /></div>
            <div className="space-y-1"><Label className="text-xs text-muted-foreground">Reference</Label><Input value={manual.reference} onChange={(event) => setManual({ ...manual, reference: event.target.value })} placeholder="Optional" className="w-[160px]" /></div>
          </div>
          {manual.lines.map((line, index) => (
            <div key={line.key} className="flex flex-wrap items-end gap-3">
              <div className="space-y-1 flex-1 min-w-[220px]">
                <Label className="text-xs text-muted-foreground">Account</Label>
                <Select value={line.accountId} onValueChange={(value) => updateLine(index, { accountId: value })} placeholder="Select account" options={accounts.map((account) => ({ value: account.id, label: `${account.code} — ${account.name}` }))} className={`${selectClass} w-full`} />
              </div>
              <div className="space-y-1"><Label className="text-xs text-muted-foreground">Debit</Label><Input type="number" min="0" step="0.01" value={line.debit} onChange={(event) => updateLine(index, { debit: event.target.value })} className="w-[130px]" /></div>
              <div className="space-y-1"><Label className="text-xs text-muted-foreground">Credit</Label><Input type="number" min="0" step="0.01" value={line.credit} onChange={(event) => updateLine(index, { credit: event.target.value })} className="w-[130px]" /></div>
              {manual.lines.length > 2 && <Button variant="ghost" size="sm" onClick={() => setManual((current) => ({ ...current, lines: current.lines.filter((_, i) => i !== index) }))}>Remove</Button>}
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" size="sm" onClick={() => setManual((current) => ({ ...current, lines: [...current.lines, newManualLine()] }))}><Plus className="h-4 w-4" /> Add Line</Button>
            <Button size="sm" onClick={createEntry} disabled={saving || !canPost}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Post Entry</Button>
            {!canPost && <span className="text-xs text-muted-foreground">Accounts edit permission is required to post journals.</span>}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-4">
          <RangeFilters dateFrom={dateFrom} dateTo={dateTo} onFrom={setDateFrom} onTo={setDateTo} />
          <div className="space-y-1"><Label className="text-xs text-muted-foreground">Source</Label><Select value={source} onValueChange={(value) => setSource(value as typeof source)} className={selectClass} options={[{ value: 'all', label: 'All' }, { value: 'shopify', label: 'Shopify' }, { value: 'erp', label: 'ERP' }, { value: 'manual', label: 'Manual' }, { value: 'system', label: 'System' }]} /></div>
          <div className="space-y-1"><Label className="text-xs text-muted-foreground">Search</Label><Input value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="ref / entry / account" className="w-[180px]" /></div>
          <Button variant="outline" size="sm" onClick={load}>Apply</Button>
          <div className="ml-auto text-xs text-muted-foreground">{entries.length} entries</div>
        </CardContent>
      </Card>
      {loading ? <Card className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading ledger...</Card> :
        entries.length === 0 ? <Card className="p-8 text-center text-sm text-muted-foreground">No journal/ledger entries found.</Card> :
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow><TableHead /> <TableHead>Entry #</TableHead><TableHead>Date</TableHead><TableHead>Description</TableHead><TableHead>Reference</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead><TableHead>Type</TableHead><TableHead>Source</TableHead></TableRow></TableHeader>
          <TableBody>
            {entries.map((entry) => {
              const isOpen = expanded.has(entry.id)
              return (
                <Fragment key={entry.id}>
                  <TableRow className="cursor-pointer" onClick={() => setExpanded((current) => { const next = new Set(current); if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id); return next })}>
                    <TableCell>{isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}</TableCell>
                    <TableCell className="font-mono text-xs font-medium">{entry.entryNumber}</TableCell>
                    <TableCell className="text-sm">{formatDate(entry.date)}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{entry.description || '—'}</TableCell>
                    <TableCell className="font-mono text-xs">{entry.reference || '—'}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(entry.totalDebit)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(entry.totalCredit)}</TableCell>
                    <TableCell><Badge variant={entry.isAuto ? 'info' : 'outline'} className="text-[10px]">{entry.isAuto ? 'Auto' : 'Manual'}</Badge></TableCell>
                    <TableCell><Badge variant={entry.source === 'shopify' ? 'info' : 'outline'} className="text-[10px] uppercase">{entry.source}</Badge></TableCell>
                  </TableRow>
                  {isOpen && entry.lines.map((line) => (
                    <TableRow key={line.id} className="bg-muted/30">
                      <TableCell />
                      <TableCell colSpan={3} className="pl-8 text-xs"><span className="mr-2 font-mono text-muted-foreground">{line.accountCode}</span>{line.accountName || line.accountId}{line.description ? ` — ${line.description}` : ''}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{line.debit > 0 ? formatCurrency(line.debit) : '—'}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{line.credit > 0 ? formatCurrency(line.credit) : '—'}</TableCell>
                      <TableCell colSpan={2} />
                    </TableRow>
                  ))}
                </Fragment>
              )
            })}
          </TableBody>
        </Table></CardContent></Card>}
    </div>
  )
}
