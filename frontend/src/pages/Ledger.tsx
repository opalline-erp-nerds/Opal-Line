import { confirmDialog, toast } from '@/components/ui/confirm'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ColumnDef } from '@/lib/table'
import { AlertCircle, ArrowDownRight, ArrowUpRight, BookOpen, Download, Loader2, Lock, Pencil, Plus, Trash2 } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DataTable } from '@/components/ui/data-table'
import { Badge } from '@/components/ui/badge'
import { useAuth } from '@/auth/auth-context'
import { accountingApi, dbApi } from '@/lib/api'
import type { LedgerRow } from '@/lib/api'
import { exportTable } from '@/lib/export'
import { DialogFooter } from '@/components/ui/dialog'
import { AppDialog } from '@/components/ui/app-dialog'
import type { LedgerEntry } from '@/types'
import { formatCurrency, formatDate, todayIST } from '@/lib/format'
import { Search } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

type LedgerViewRow = LedgerEntry & { source: 'journal' | 'legacy'; legacyId?: string }
const numberOrZero = (value: number | null | undefined) => {
  const amount = Number(value)
  return Number.isFinite(amount) ? amount : 0
}
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const normalizeRef = (value: unknown) => String(value ?? '').trim().toLowerCase()
const normalizeDate = (value: unknown) => String(value ?? '').slice(0, 10)
const mirrorKey = (date: unknown, ref: unknown, side: 'debit' | 'credit', amount: number) =>
  `${normalizeDate(date)}|${normalizeRef(ref)}|${side}|${round2(amount).toFixed(2)}`

function journalMirrorKeys(entries: LedgerRow[]) {
  const keys = new Set<string>()
  for (const entry of entries) {
    const refs = [entry.reference, entry.referenceId].filter((value): value is string => Boolean(value?.trim()))
    if (refs.length === 0) continue
    const debit = numberOrZero(entry.totalDebit)
    const credit = numberOrZero(entry.totalCredit)
    for (const ref of refs) {
      if (debit > 0) keys.add(mirrorKey(entry.date, ref, 'debit', debit))
      if (credit > 0) keys.add(mirrorKey(entry.date, ref, 'credit', credit))
    }
  }
  return keys
}

function isMirroredLegacyEntry(entry: LedgerEntry, keys: Set<string>) {
  if (!entry.ref?.trim()) return false
  const debit = numberOrZero(entry.debit)
  const credit = numberOrZero(entry.credit)
  if (debit <= 0 && credit <= 0) return false
  const side = debit > 0 ? 'debit' : 'credit'
  return keys.has(mirrorKey(entry.date, entry.ref, side, side === 'debit' ? debit : credit))
}

export default function LedgerPage() {
  const { hasPagePermission } = useAuth()
  const canEdit = hasPagePermission('/accounts/ledger', 'edit')
  const canDelete = hasPagePermission('/accounts/ledger', 'delete')
  const [entries, setEntries] = useState<LedgerViewRow[]>([])
  const [accounts, setAccounts] = useState<Array<{ id: string; code: string; name: string }>>([])
  const [bankBalance, setBankBalance] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<LedgerViewRow | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [accountError, setAccountError] = useState('')
  const [form, setForm] = useState({ date: '', description: '', ref: '', debit: '', credit: '', debitAccount: '', creditAccount: '' })
  const [baseline, setBaseline] = useState('')
  const formInFlight = useRef(false)
  const actionInFlight = useRef(false)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    const [journalResult, legacyResult, balanceResult] = await Promise.allSettled([
      accountingApi.getLedger(),
      dbApi.getLedgerEntries(),
      accountingApi.getBankBalance(),
    ])
    const issues: string[] = []
    const journals: LedgerRow[] = journalResult.status === 'fulfilled' ? journalResult.value : []
    const legacy = legacyResult.status === 'fulfilled' ? legacyResult.value : []
    if (journalResult.status === 'rejected') {
      issues.push(journalResult.reason instanceof Error ? journalResult.reason.message : 'Could not load journal entries')
    }
    if (legacyResult.status === 'rejected') {
      issues.push(legacyResult.reason instanceof Error ? legacyResult.reason.message : 'Could not load legacy entries')
    }
    if (balanceResult.status === 'rejected') {
      issues.push(balanceResult.reason instanceof Error ? balanceResult.reason.message : 'Could not load bank balance')
      setBankBalance(null)
    } else {
      setBankBalance(balanceResult.value.balance)
    }
    const journalRows: LedgerViewRow[] = journals.map((entry) => ({
      id: `journal:${entry.id}`,
      source: 'journal',
      date: entry.date,
      description: entry.description || entry.reference || entry.entryNumber,
      ref: entry.reference || entry.entryNumber,
      debit: numberOrZero(entry.totalDebit),
      credit: numberOrZero(entry.totalCredit),
    }))
    const mirrorKeys = journalMirrorKeys(journals)
    const legacyRows: LedgerViewRow[] = legacy.filter((entry) => !isMirroredLegacyEntry(entry, mirrorKeys)).map((entry) => ({
      ...entry,
      id: `legacy:${entry.id}`,
      legacyId: entry.id,
      source: 'legacy',
      debit: numberOrZero(entry.debit),
      credit: numberOrZero(entry.credit),
    }))
    setEntries([...journalRows, ...legacyRows])
    if (issues.length) setLoadError(issues.join(' · '))
    setLoading(false)
  }, [])

  const loadAccounts = useCallback(async () => {
    setAccountError('')
    try {
      const rows = await accountingApi.getAccounts()
      setAccounts(rows.filter((row) => row.isActive).map((row) => ({ id: row.id, code: row.code, name: row.name })))
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : 'Could not load accounts')
    }
  }, [])

  useEffect(() => { queueMicrotask(load) }, [load])
  useEffect(() => { queueMicrotask(loadAccounts) }, [loadAccounts])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return entries.filter(
      (e) =>
        !q ||
        (e.description ?? '').toLowerCase().includes(q) ||
        (e.ref ?? '').toLowerCase().includes(q) ||
        e.source.includes(q),
    )
  }, [entries, query])

  const totalDebit = entries.reduce((total, e) => total + numberOrZero(e.debit), 0)
  const totalCredit = entries.reduce((total, e) => total + numberOrZero(e.credit), 0)

  const openDialog = useCallback((entry?: LedgerViewRow) => {
    if (entry?.source === 'journal' || (entry && !canEdit)) return
    const next = entry
      ? {
          date: String(entry.date || '').slice(0, 10),
          description: entry.description || '',
          ref: entry.ref || '',
          debit: String(numberOrZero(entry.debit) || ''),
          credit: String(numberOrZero(entry.credit) || ''),
          debitAccount: '',
          creditAccount: '',
        }
      : { date: todayIST(), description: '', ref: '', debit: '', credit: '', debitAccount: '', creditAccount: '' }
    setEditing(entry ?? null)
    setForm(next)
    setBaseline(JSON.stringify(next))
    setError('')
    setDialogOpen(true)
  }, [canEdit])

  const submit = async () => {
    if (formInFlight.current) return
    if (!form.date) {
      setError('Date is required')
      return
    }
    if (!form.description.trim()) {
      setError('Description is required')
      return
    }
    const debit = Number(form.debit || 0)
    const credit = Number(form.credit || 0)
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
      setError('Enter valid debit and credit amounts')
      return
    }
    if (editing) {
      if (debit <= 0 && credit <= 0) {
        setError('Either debit or credit amount is required')
        return
      }
    } else if (debit <= 0 || credit <= 0) {
      setError('A balanced entry needs both a debit and a credit')
      return
    }
    if (!editing && (!form.debitAccount || !form.creditAccount)) {
      setError('Select both a debit account and a credit account')
      return
    }
    if (!editing && form.debitAccount === form.creditAccount) {
      setError('Select different debit and credit accounts')
      return
    }
    formInFlight.current = true
    setSaving(true)
    setError('')
    try {
      if (editing) {
        await dbApi.update('ledger', editing.legacyId ?? editing.id, {
          date: form.date,
          description: form.description.trim(),
          ref: form.ref.trim() || null,
          debit,
          credit,
        })
      } else {
        await accountingApi.createJournalEntry({
          date: form.date,
          description: form.description.trim(),
          reference: form.ref.trim() || undefined,
          lines: [
            { accountId: form.debitAccount, debit, credit: 0 },
            { accountId: form.creditAccount, debit: 0, credit },
          ],
        })
      }
      setDialogOpen(false)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : editing ? 'Failed to update entry' : 'Failed to add entry')
    } finally {
      formInFlight.current = false
      setSaving(false)
    }
  }

  const handleDelete = useCallback(async (row: LedgerViewRow) => {
    if (row.source !== 'legacy' || !canDelete || actionInFlight.current) return
    if (!(await confirmDialog({ title: 'Delete this legacy ledger entry?', danger: true, confirmLabel: 'Delete' }))) return
    const id = row.legacyId ?? row.id
    actionInFlight.current = true
    try {
      await dbApi.remove('ledger', id)
      await load()
      toast.undoable('Ledger entry deleted', async () => {
        try {
          await dbApi.create('ledger', {
            date: row.date,
            description: row.description,
            ref: row.ref,
            debit: numberOrZero(row.debit),
            credit: numberOrZero(row.credit),
          })
          await load()
          toast.success('Delete undone — entry restored')
        } catch {
          toast.error('Could not restore entry')
        }
      })
    } catch {
      toast.error('Failed to delete entry')
    } finally {
      actionInFlight.current = false
    }
  }, [load, canDelete])

  const columns = useMemo<ColumnDef<LedgerViewRow>[]>(
    () => [
      {
        accessorKey: 'date',
        header: 'Date',
        cell: ({ row }) => <span className="whitespace-nowrap text-muted-foreground">{formatDate(row.original.date)}</span>,
      },
      {
        accessorKey: 'description',
        header: 'Particulars',
        cell: ({ row }) => (
          <div>
            <p className="font-medium">{row.original.description}</p>
            {row.original.ref && <p className="text-[11px] text-muted-foreground">Ref: {row.original.ref}</p>}
          </div>
        ),
      },
      {
        accessorKey: 'source',
        header: 'Source',
        cell: ({ row }) => <Badge variant={row.original.source === 'journal' ? 'info' : 'outline'} className="text-[10px] uppercase">{row.original.source}</Badge>,
      },
      {
        accessorKey: 'debit',
        header: 'Debit',
        cell: ({ row }) => <span className="text-red-600 dark:text-red-400 font-mono tabular-nums flex items-center gap-1"><ArrowUpRight className="h-3 w-3" /> {formatCurrency(row.original.debit)}</span>,
      },
      {
        accessorKey: 'credit',
        header: 'Credit',
        cell: ({ row }) => <span className="text-green-600 dark:text-green-400 font-mono tabular-nums flex items-center gap-1"><ArrowDownRight className="h-3 w-3" /> {formatCurrency(row.original.credit)}</span>,
      },
      {
        id: 'actions',
        header: 'Actions',
        meta: { align: 'right' as const, headerClassName: 'w-10' },
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-0.5">
            {row.original.source === 'journal' ? (
              <TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button variant="ghost" size="icon-sm" disabled>
                      <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Authoritative journal — read only</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : canEdit || canDelete ? (
              <TooltipProvider delayDuration={200}>
                {canEdit && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button variant="ghost" size="icon-sm" onClick={() => openDialog(row.original)}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Edit legacy entry</TooltipContent>
                  </Tooltip>
                )}
                {canDelete && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button variant="ghost" size="icon-sm" onClick={() => handleDelete(row.original)}>
                        <Trash2 className="h-3.5 w-3.5 text-red-600 dark:text-red-400" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Delete legacy entry</TooltipContent>
                  </Tooltip>
                )}
              </TooltipProvider>
            ) : null}
          </div>
        ),
      },
    ],
    [canDelete, canEdit, handleDelete, openDialog]
  )

  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title="General Ledger"
        subtitle="All debit and credit entries across accounts."
        icon={<BookOpen className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />}
        iconTileClassName="bg-primary text-primary-foreground ring-primary dark:bg-primary dark:text-primary-foreground dark:ring-primary"
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => exportTable('ledger-entries', columns.filter(c => 'accessorKey' in c && typeof c.accessorKey === 'string'), filtered)}>
              <Download className="h-4 w-4" /> Export CSV
            </Button>
            {canEdit ? (
              <Button size="sm" onClick={() => openDialog()}>
                <Plus className="h-4 w-4" /> Add Entry
              </Button>
            ) : null}
          </>
        }
      />

      {loadError ? (
        <Card className="flex flex-wrap items-center gap-3 border-red-300 bg-red-50/60 p-3 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="h-4 w-4" /> <span className="flex-1">{loadError}</span>
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>Retry</Button>
        </Card>
      ) : null}
      {accountError ? (
        <Card className="flex flex-wrap items-center gap-3 border-red-300 bg-red-50/60 p-3 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="h-4 w-4" /> <span className="flex-1">{accountError}</span>
          <Button variant="outline" size="sm" onClick={loadAccounts}>Retry</Button>
        </Card>
      ) : null}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardContent className="p-5">
            <p className="text-sm text-muted-foreground">Total Debit</p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-red-600 dark:text-red-400 flex items-center gap-1"><ArrowUpRight className="h-5 w-5" /> {formatCurrency(totalDebit)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-5">
            <p className="text-sm text-muted-foreground">Total Credit</p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-green-600 dark:text-green-400 flex items-center gap-1"><ArrowDownRight className="h-5 w-5" /> {formatCurrency(totalCredit)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-5">
            <p className="text-sm text-muted-foreground">Entries</p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">{entries.length}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-5">
            <p className="text-sm text-muted-foreground">Bank Balance (GL)</p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">{bankBalance === null ? '—' : formatCurrency(bankBalance)}</p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="p-3 sm:p-4">
          <div className="flex flex-col sm:flex-row gap-3 mb-4">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search description or reference..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-9"
              />
            </div>
          </div>

          {loading ? (
            <div className="flex h-60 items-center justify-center text-muted-foreground">Loading ledger entries...</div>
          ) : loadError ? (
            <div className="py-12 text-center text-muted-foreground">Ledger entries could not be loaded.</div>
          ) : filtered.length === 0 ? (
            <div className="text-center py-12 text-muted-foreground">No ledger entries found</div>
          ) : (
            <DataTable columns={columns} data={filtered} />
          )}
        </CardContent>
      </Card>

      <AppDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        size="md"
        isDirty={dialogOpen && JSON.stringify(form) !== baseline}
        title={editing ? 'Edit Legacy Ledger Entry' : 'Add Ledger Entry'}
        description={editing ? 'Update the legacy entry details.' : 'Post a balanced debit and credit journal entry.'}
        footer={
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button onClick={submit} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? 'Update' : 'Create'}
            </Button>
          </DialogFooter>
        }
      >
          {error && <div className="mb-4 p-3 text-sm text-red-600 dark:text-red-400 bg-red-50 rounded-lg">{error}</div>}
          <div className="grid gap-4 py-4">
            <div>
              <Label htmlFor="date">Date</Label>
              <Input id="date" type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} required />
            </div>
            <div>
              <Label htmlFor="description">Description</Label>
              <Input id="description" placeholder="e.g. Payment to supplier, Sale invoice, Bank charge" value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} required />
            </div>
            <div>
              <Label htmlFor="ref">Reference (optional)</Label>
              <Input id="ref" placeholder="e.g. INV-001, PAY-002, BC-003" value={form.ref} onChange={(e) => setForm((f) => ({ ...f, ref: e.target.value }))} />
            </div>
            {!editing && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="debitAccount">Debit Account</Label>
                  <select id="debitAccount" value={form.debitAccount} onChange={(e) => setForm((f) => ({ ...f, debitAccount: e.target.value }))} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" required>
                    <option value="">Select account</option>
                    {accounts.map((account) => <option key={account.id} value={account.id}>{account.code} — {account.name}</option>)}
                  </select>
                </div>
                <div>
                  <Label htmlFor="creditAccount">Credit Account</Label>
                  <select id="creditAccount" value={form.creditAccount} onChange={(e) => setForm((f) => ({ ...f, creditAccount: e.target.value }))} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" required>
                    <option value="">Select account</option>
                    {accounts.map((account) => <option key={account.id} value={account.id}>{account.code} — {account.name}</option>)}
                  </select>
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="debit">Debit (₹)</Label>
                <Input id="debit" type="number" min="0" step="0.01" placeholder="0.00" value={form.debit} onChange={(e) => setForm((f) => ({ ...f, debit: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="credit">Credit (₹)</Label>
                <Input id="credit" type="number" min="0" step="0.01" placeholder="0.00" value={form.credit} onChange={(e) => setForm((f) => ({ ...f, credit: e.target.value }))} />
              </div>
            </div>
          </div>
      </AppDialog>
    </div>
  )
}