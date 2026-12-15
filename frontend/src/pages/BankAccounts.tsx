import { confirmDialog, toast } from '@/components/ui/confirm'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, ArrowDownRight, ArrowUpRight, Building, Landmark, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DialogFooter } from '@/components/ui/dialog'
import { AppDialog } from '@/components/ui/app-dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAuth } from '@/auth/auth-context'
import { accountingApi, dbApi } from '@/lib/api'
import type { BankAccount } from '@/types'
import { formatCurrency, istMonthBounds, todayIST } from '@/lib/format'

function stringValue(raw: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function finiteValue(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function plainAccountNumber(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!/^[0-9\s-]{4,32}$/.test(text)) return ''
  const digits = text.replace(/\D/g, '')
  return digits.length >= 4 ? digits : ''
}

function maskedAccountNumber(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  const masked = /^[•*xX]{2,}\s*(\d{3,4})$/.exec(text)
  if (masked) return `•••• ${masked[1]}`
  const digits = plainAccountNumber(text)
  return digits ? `•••• ${digits.slice(-4)}` : ''
}

function normalizeAccount(value: BankAccount): BankAccount {
  const raw = value as unknown as Record<string, unknown>
  return {
    id: stringValue(raw, 'id'),
    name: stringValue(raw, 'name') || 'Unnamed account',
    bank: stringValue(raw, 'bank') || '—',
    accountNumber: maskedAccountNumber(raw.maskedAccountNumber ?? raw.accountNumber ?? raw.account_number ?? raw.accountNo),
    ifsc: stringValue(raw, 'ifsc', 'IFSC'),
    balance: finiteValue(raw.balance),
  }
}

export default function BankAccountsPage() {
  const { hasPagePermission } = useAuth()
  const canCreate = hasPagePermission('/accounts/bank', 'create')
  const canEdit = hasPagePermission('/accounts/bank', 'edit')
  const canDelete = hasPagePermission('/accounts/bank', 'delete')
  const [accounts, setAccounts] = useState<BankAccount[]>([])
  // null means "not loaded" — showing ₹0 there would be a false balance.
  const [bankBalance, setBankBalance] = useState<number | null>(null)
  const [monthInflows, setMonthInflows] = useState<number | null>(null)
  const [monthOutflows, setMonthOutflows] = useState<number | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<BankAccount | null>(null)
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [accountsFailed, setAccountsFailed] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState({ name: '', bank: '', accountNumber: '', balance: '', ifsc: '' })
  const [baseline, setBaseline] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      // Each request fails on its own: a totals error must not hide the
      // accounts (the previous Promise.all blanked the whole page).
      const month = istMonthBounds(todayIST().slice(0, 7))
      const [accountsResult, summaryResult, monthResult] = await Promise.allSettled([
        dbApi.getBankAccounts(),
        accountingApi.getBankBalance(),
        accountingApi.getBankBalance(month ?? undefined),
      ])
      const issues: string[] = []

      if (accountsResult.status === 'fulfilled') {
        setAccounts(accountsResult.value.map(normalizeAccount))
        setAccountsFailed(false)
      } else {
        setAccountsFailed(true)
        issues.push(accountsResult.reason instanceof Error ? accountsResult.reason.message : 'Could not load bank accounts')
      }

      if (summaryResult.status === 'fulfilled') {
        setBankBalance(summaryResult.value.balance)
      } else {
        setBankBalance(null)
        issues.push(summaryResult.reason instanceof Error ? summaryResult.reason.message : 'Could not load bank balance')
      }

      if (monthResult.status === 'fulfilled') {
        setMonthInflows(monthResult.value.periodDebit)
        setMonthOutflows(monthResult.value.periodCredit)
      } else {
        setMonthInflows(null)
        setMonthOutflows(null)
        issues.push('Could not load this month’s bank movements')
      }

      if (issues.length > 0) setLoadError([...new Set(issues)].join(' · '))
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load bank accounts')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { queueMicrotask(() => { void load() }) }, [load])

  const openDialog = (account?: BankAccount) => {
    const next = account
      ? { name: account.name, bank: account.bank, accountNumber: '', balance: String(account.balance || ''), ifsc: account.ifsc }
      : { name: '', bank: '', accountNumber: '', balance: '', ifsc: '' }
    setEditing(account ?? null)
    setForm(next)
    setBaseline(JSON.stringify(next))
    setError('')
    setDialogOpen(true)
  }

  const submit = async () => {
    if (inFlight.current) return
    if (!form.name.trim() || !form.bank.trim()) {
      setError('Account name and bank are required')
      return
    }
    inFlight.current = true
    setSaving(true)
    setError('')
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        bank: form.bank.trim(),
        balance: finiteValue(form.balance),
      }
      if (form.accountNumber.trim()) payload.accountNumber = form.accountNumber.trim()
      if (form.ifsc.trim()) payload.ifsc = form.ifsc.trim()
      if (editing) await dbApi.update('bank-accounts', editing.id, payload)
      else await dbApi.create('bank-accounts', payload)
      setDialogOpen(false)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : editing ? 'Failed to update account' : 'Failed to add account')
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title="Bank Accounts"
        subtitle="Bank and settlement accounts used for business transactions and reconciliation."
        icon={<Landmark className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />}
        iconTileClassName="bg-primary text-primary-foreground ring-primary dark:bg-primary dark:text-primary-foreground dark:ring-primary"
        actions={canCreate ? <Button size="sm" onClick={() => openDialog()}><Plus className="h-4 w-4" /> Add Account</Button> : null}
      />

      {loadError ? (
        <Card className="flex flex-wrap items-center gap-3 border-red-300 bg-red-50/60 p-3 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="h-4 w-4" /> <span className="flex-1">{loadError}</span>
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>Retry</Button>
        </Card>
      ) : null}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MiniCard icon={Landmark} label="Total Balance" value={formatCurrency(bankBalance)} sub={bankBalance === null ? 'Unavailable' : 'From accounting journal'} tint="bg-primary-50 text-primary-700 dark:bg-primary-50/60 dark:text-primary-300" />
        <MiniCard icon={Building} label="Accounts" value={loading && accounts.length === 0 ? '—' : String(accounts.length)} sub="Active accounts" tint="bg-info-50 text-info-700" />
        <MiniCard icon={ArrowUpRight} label="Bank In (Month)" value={formatCurrency(monthInflows)} sub={monthInflows === null ? 'Unavailable' : 'Journal debits this month'} tint="bg-success-50 text-success-700" />
        <MiniCard icon={ArrowDownRight} label="Bank Out (Month)" value={formatCurrency(monthOutflows)} sub={monthOutflows === null ? 'Unavailable' : 'Journal credits this month'} tint="bg-warning-50 text-warning-700" />
      </div>

      {loading && accounts.length === 0 ? (
        <Card className="flex h-40 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading bank accounts...</Card>
      ) : accounts.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          {accountsFailed ? 'Bank accounts could not be loaded. Use Retry above.' : 'No bank accounts recorded yet.'}
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {accounts.map((account) => (
            <Card key={account.id} className="p-5">
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary-50 text-primary-700 dark:bg-primary-50/60 dark:text-primary-300">
                    <Landmark className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="font-semibold text-foreground">{account.name}</p>
                    <p className="text-[11px] text-muted-foreground">{account.bank}</p>
                  </div>
                </div>
                {(canEdit || canDelete) && (
                  <TooltipProvider delayDuration={200}>
                    <div className="flex items-center gap-0.5">
                      {canEdit && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button variant="ghost" size="icon-sm" onClick={() => openDialog(account)}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Edit account</TooltipContent>
                        </Tooltip>
                      )}
                      {canDelete && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button variant="ghost" size="icon-sm" onClick={async () => {
                              if (!(await confirmDialog({ title: `Delete bank account "${account.name}"?`, danger: true, confirmLabel: 'Delete' }))) return
                              try {
                                const { undoToken } = await dbApi.remove('bank-accounts', account.id)
                                await load()
                                toast.undoable('Bank account deleted', async () => {
                                  try {
                                    if (!undoToken) throw new Error('Undo token unavailable')
                                    await dbApi.restoreBankAccount(account.id, undoToken)
                                    await load()
                                    toast.success('Delete undone — account restored')
                                  } catch {
                                    toast.error('Could not restore account')
                                  }
                                })
                              } catch {
                                toast.error('Failed to delete account')
                              }
                            }}>
                              <Trash2 className="h-3.5 w-3.5 text-red-600 dark:text-red-400" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Delete account</TooltipContent>
                        </Tooltip>
                      )}
                    </div>
                  </TooltipProvider>
                )}
              </div>

              <div className="mt-5">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Opening Balance</p>
                <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">{formatCurrency(account.balance)}</p>
              </div>

              <div className="mt-4 flex items-center gap-2">
                <span className="font-mono text-[11px] text-muted-foreground">{account.ifsc || 'IFSC not set'}</span>
              </div>

              <div className="mt-4 space-y-1.5 border-t pt-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">Account Number</span>
                  <span className="font-mono text-foreground">{account.accountNumber || '—'}</span>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      <AppDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        size="sm"
        isDirty={dialogOpen && JSON.stringify(form) !== baseline}
        title={editing ? 'Edit Bank Account' : 'Add Bank Account'}
        description={editing ? 'Update the bank or settlement account details.' : 'Register a bank or settlement account for reconciliation.'}
        footer={
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button onClick={submit} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {editing ? 'Save Changes' : 'Add Account'}
            </Button>
          </DialogFooter>
        }
      >
        <div className="grid gap-4">
          <Field label="Account Name">
            <Input placeholder="e.g. HDFC Current" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Bank">
              <Input placeholder="e.g. HDFC Bank" value={form.bank} onChange={(e) => setForm((f) => ({ ...f, bank: e.target.value }))} />
            </Field>
            <Field label="Opening Balance (₹)">
              <Input type="number" min="0" step="0.01" placeholder="0.00" value={form.balance} onChange={(e) => setForm((f) => ({ ...f, balance: e.target.value }))} />
            </Field>
          </div>
          <Field label="Account Number">
            <Input placeholder={editing ? 'Enter a new number to replace the stored one' : 'e.g. 5010 0234 5678'} value={form.accountNumber} onChange={(e) => setForm((f) => ({ ...f, accountNumber: e.target.value }))} />
            {editing && <p className="text-[11px] text-muted-foreground">Stored: {editing.accountNumber || '—'} (masked)</p>}
          </Field>
          <Field label="IFSC Code">
            <Input placeholder="e.g. HDFC0001234" value={form.ifsc} onChange={(e) => setForm((f) => ({ ...f, ifsc: e.target.value }))} />
          </Field>
          {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
        </div>
      </AppDialog>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  )
}

function MiniCard({ icon: Icon, label, value, sub, tint }: { icon: React.ComponentType<{ className?: string }>; label: string; value: string; sub?: string; tint: string }) {
  return (
    <Card className="p-3 sm:p-4">
      <div className="flex items-center gap-3">
        <div className={`flex h-10 w-10 items-center justify-center rounded-lg ${tint}`}>
          <Icon className="h-5 w-5" />
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
          <p className="text-lg font-bold text-foreground">{value}</p>
          {sub ? <p className="text-[11px] text-muted-foreground">{sub}</p> : null}
        </div>
      </div>
    </Card>
  )
}
