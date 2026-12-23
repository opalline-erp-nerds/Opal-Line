import { toast, confirmDialog } from '@/components/ui/confirm'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { ColumnDef } from '@/lib/table'
import { BookOpen, Building2, CheckCircle2, Eye, Loader2, MapPin, Pencil, Phone, Plus, Search, Trash2, User, XCircle } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { DataTable } from '@/components/ui/data-table'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { DialogFooter } from '@/components/ui/dialog'
import { AppDialog } from '@/components/ui/app-dialog'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { useAuth } from '@/auth/auth-context'
import { dbApi } from '@/lib/api'
import type { PurchaseInvoiceDetail, Supplier, SupplierBalance, SupplierLedger, SupplierPurchases, SupplierViewPayment, SupplierViewPurchaseLine, SupplierViewReturnLine, SupplierSummary } from '@/types'
import { exportCsv } from '@/lib/export'
import { exportHtmlPdf } from '@/lib/printTemplate'
import { formatCurrency, formatDate, formatWeight } from '@/lib/format'
import { initials } from '@/lib/utils'

type Panel = 'entry' | 'list' | 'ledger' | 'summary'

const EMPTY_FORM = {
  name: '',
  contact: '',
  phone: '',
  alternatePhone: '',
  email: '',
  gstin: '',
  city: '',
  address: '',
  status: 'active' as 'active' | 'inactive',
}

function panelFor(pathname: string): Panel {
  if (pathname.startsWith('/suppliers/ledger')) return 'ledger'
  if (pathname.startsWith('/suppliers/summary')) return 'summary'
  if (pathname.startsWith('/suppliers/entry')) return 'entry'
  return 'list'
}

export default function SuppliersPage() {
  const { pathname } = useLocation()
  const panel = panelFor(pathname)
  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title="Suppliers"
        subtitle="Supplier records, purchase ledger and balances."
        icon={<Building2 className="h-6 w-6" />}
      />
      {panel === 'entry' ? <EntryPanel /> : null}
      {panel === 'list' ? <ListPanel /> : null}
      {panel === 'ledger' ? <LedgerPanel /> : null}
      {panel === 'summary' ? <SummaryPanel /> : null}
    </div>
  )
}

function EntryPanel() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { hasPagePermission } = useAuth()
  const canSave = hasPagePermission('/suppliers/entry', id ? 'edit' : 'create')
  const [form, setForm] = useState(EMPTY_FORM)
  const [baseline, setBaseline] = useState(EMPTY_FORM)
  const [loading, setLoading] = useState(Boolean(id))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!id) {
      queueMicrotask(() => {
        setForm(EMPTY_FORM)
        setBaseline(EMPTY_FORM)
        setLoading(false)
        setError('')
      })
      return
    }
    let cancelled = false
    queueMicrotask(() => {
      setLoading(true)
      setError('')
    })
    dbApi.getSupplier(id).then((supplier) => {
      if (cancelled) return
      const next = {
        name: supplier.name ?? '',
        contact: supplier.contact ?? '',
        phone: supplier.phone ?? '',
        alternatePhone: supplier.alternatePhone ?? '',
        email: supplier.email ?? '',
        gstin: supplier.gstin ?? '',
        city: supplier.city ?? '',
        address: supplier.address ?? '',
        status: supplier.status === 'inactive' ? 'inactive' as const : 'active' as const,
      }
      setForm(next)
      setBaseline(next)
      setLoading(false)
    }).catch((err: unknown) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : 'Could not load this supplier')
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [id])

  const setField = (key: keyof typeof EMPTY_FORM, value: string) =>
    setForm((current) => ({ ...current, [key]: value }))

  const save = async () => {
    setSaving(true)
    setError('')
    const body = {
      name: form.name.trim(),
      contact: form.contact.trim() || null,
      phone: form.phone.trim() || null,
      alternatePhone: form.alternatePhone.trim() || null,
      email: form.email.trim() || null,
      gstin: form.gstin.trim().toUpperCase() || null,
      city: form.city.trim() || null,
      address: form.address.trim() || null,
      status: form.status,
    }
    try {
      if (id) await dbApi.update('suppliers', id, body)
      else await dbApi.create('suppliers', { ...body, outstanding: 0, status: body.status || 'active' })
      toast.success(id ? 'Supplier updated' : 'Supplier added')
      navigate('/suppliers/list')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this supplier')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardContent className="space-y-4 p-4 sm:p-5">
        {loading ? (
          <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Supplier name">
                <Input value={form.name} onChange={(e) => setField('name', e.target.value)} placeholder="Supplier name" />
              </Field>
              <Field label="Contact person">
                <Input value={form.contact} onChange={(e) => setField('contact', e.target.value)} placeholder="Contact person" />
              </Field>
              <Field label="Phone">
                <Input value={form.phone} onChange={(e) => setField('phone', e.target.value)} placeholder="Phone" />
              </Field>
              <Field label="Alternate phone">
                <Input value={form.alternatePhone} onChange={(e) => setField('alternatePhone', e.target.value)} placeholder="Alternate phone" />
              </Field>
              <Field label="Email">
                <Input type="email" value={form.email} onChange={(e) => setField('email', e.target.value)} placeholder="Email" />
              </Field>
              <Field label="GSTIN">
                <Input value={form.gstin} onChange={(e) => setField('gstin', e.target.value.toUpperCase())} placeholder="GSTIN" className="uppercase" />
              </Field>
              <Field label="City">
                <Input value={form.city} onChange={(e) => setField('city', e.target.value)} placeholder="City" />
              </Field>
              <Field label="Status">
                <Select
                  value={form.status}
                  onValueChange={(value) => setField('status', value === 'inactive' ? 'inactive' : 'active')}
                  options={[{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }]}
                />
              </Field>
            </div>
            <Field label="Address">
              <Textarea value={form.address} onChange={(e) => setField('address', e.target.value)} rows={3} placeholder="Address" />
            </Field>
            {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
            <div className="flex items-center justify-end gap-2">
              <Button variant="outline" onClick={() => setForm(baseline)} disabled={saving}>Clear</Button>
              {canSave ? (
                <Button onClick={save} disabled={saving || !form.name.trim()}>
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                  Save
                </Button>
              ) : null}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

function ListPanel() {
  const navigate = useNavigate()
  const { hasPagePermission } = useAuth()
  const canEdit = hasPagePermission('/suppliers/entry', 'edit')
  const canCreate = hasPagePermission('/suppliers/entry', 'create')
  const canDelete = hasPagePermission('/suppliers/list', 'delete')
  const [rows, setRows] = useState<SupplierBalance[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [view, setView] = useState<SupplierBalance | null>(null)

  const load = useCallback(() => {
    setLoading(true)
    setError('')
    dbApi.getSupplierSummary().then((data) => {
      setRows(data.suppliers)
      setLoading(false)
    }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Could not load suppliers')
      setLoading(false)
    })
  }, [])

  useEffect(() => { queueMicrotask(load) }, [load])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => !q || row.name.toLowerCase().includes(q) || row.contact.toLowerCase().includes(q) || row.city.toLowerCase().includes(q))
  }, [rows, query])

  const remove = useCallback(async (supplier: SupplierBalance) => {
    if (!(await confirmDialog({ title: `Delete ${supplier.name}?`, description: 'This cannot be undone. A supplier with purchases stays on file.', danger: true, confirmLabel: 'Delete' }))) return
    try {
      await dbApi.remove('suppliers', supplier.id)
      toast.success('Supplier deleted')
      load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete this supplier')
    }
  }, [load])

  const setStatus = useCallback(async (supplier: SupplierBalance, status: 'active' | 'inactive') => {
    try {
      await dbApi.update('suppliers', supplier.id, { status })
      load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update this supplier')
    }
  }, [load])

  const columns = useMemo<ColumnDef<SupplierBalance>[]>(() => [
    {
      accessorKey: 'name',
      header: 'Supplier',
      meta: { headerClassName: 'min-w-[220px]' },
      cell: ({ row }) => (
        <div className="flex items-center gap-3">
          <Avatar className="h-8 w-8">
            <AvatarFallback className="bg-primary-100 text-primary-700">{initials(row.original.name)}</AvatarFallback>
          </Avatar>
          <div>
            <p className="font-medium text-foreground">{row.original.name}</p>
            <p className="flex items-center gap-1 text-[11px] text-muted-foreground"><User className="h-2.5 w-2.5" /> {row.original.contact || '—'}</p>
          </div>
        </div>
      ),
    },
    { accessorKey: 'phone', header: 'Phone', cell: ({ row }) => <span className="text-muted-foreground">{row.original.phone || '—'}</span> },
    { accessorKey: 'gstin', header: 'GST No.', cell: ({ row }) => <span className="uppercase text-muted-foreground">{row.original.gstin || '—'}</span> },
    { accessorKey: 'city', header: 'City', cell: ({ row }) => <span className="inline-flex items-center gap-1 text-muted-foreground"><MapPin className="h-3 w-3" /> {row.original.city || '—'}</span> },
    {
      accessorKey: 'outstanding',
      header: 'Outstanding',
      meta: { align: 'right' as const },
      cell: ({ row }) => <span className={`font-semibold tabular-nums ${row.original.outstanding > 0 ? 'text-warning-700' : 'text-foreground'}`}>{formatCurrency(row.original.outstanding)}</span>,
    },
    {
      id: 'status',
      header: 'Status',
      meta: { align: 'center' as const },
      cell: ({ row }) => <Badge variant={row.original.status === 'active' ? 'success' : 'muted'} dot>{row.original.status}</Badge>,
    },
    {
      id: 'actions',
      header: 'Actions',
      meta: { align: 'right' as const },
      cell: ({ row }) => (
        <div className="flex items-center justify-end gap-0.5">
          <TooltipProvider delayDuration={200}>
            {row.original.phone ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" asChild>
                    <a href={`tel:${row.original.phone}`}><Phone className="h-3.5 w-3.5" /></a>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Call supplier</TooltipContent>
              </Tooltip>
            ) : null}
            {canEdit ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={() => navigate(`/suppliers/entry/${row.original.id}`)}><Pencil className="h-3.5 w-3.5" /></Button>
                </TooltipTrigger>
                <TooltipContent>Edit supplier</TooltipContent>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" onClick={() => navigate(`/suppliers/ledger?supplier=${encodeURIComponent(row.original.id)}`)}><BookOpen className="h-3.5 w-3.5" /></Button>
              </TooltipTrigger>
              <TooltipContent>Ledger</TooltipContent>
            </Tooltip>
            {canDelete ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={() => remove(row.original)}><Trash2 className="h-3.5 w-3.5 text-red-600 dark:text-red-400" /></Button>
                </TooltipTrigger>
                <TooltipContent>Delete supplier</TooltipContent>
              </Tooltip>
            ) : null}
            {canEdit && row.original.status === 'active' ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={() => setStatus(row.original, 'inactive')}><XCircle className="h-3.5 w-3.5 text-red-600 dark:text-red-400" /></Button>
                </TooltipTrigger>
                <TooltipContent>Deactivate supplier</TooltipContent>
              </Tooltip>
            ) : null}
            {canEdit && row.original.status !== 'active' ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={() => setStatus(row.original, 'active')}><CheckCircle2 className="h-3.5 w-3.5 text-success-600" /></Button>
                </TooltipTrigger>
                <TooltipContent>Reactivate supplier</TooltipContent>
              </Tooltip>
            ) : null}
          </TooltipProvider>
        </div>
      ),
    },
  ], [canDelete, canEdit, navigate, remove, setStatus])

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MiniCard icon={Building2} label="Suppliers" value={String(rows.length)} tint="bg-primary-50 text-primary-700" />
        <MiniCard icon={Building2} label="Active" value={String(rows.filter((row) => row.status === 'active').length)} tint="bg-success-50 text-success-700" />
        <MiniCard icon={Building2} label="Outstanding" value={formatCurrency(rows.reduce((sum, row) => sum + row.outstanding, 0))} tint="bg-warning-50 text-warning-700" />
        <MiniCard icon={Building2} label="Cities" value={String(new Set(rows.map((row) => row.city).filter(Boolean)).size)} tint="bg-info-50 text-info-700" />
      </div>
      <Card>
        <CardContent className="space-y-4 p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[240px] flex-1 max-w-sm">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input placeholder="Search supplier, contact, city..." value={query} onChange={(e) => setQuery(e.target.value)} className="pl-9" />
            </div>
            {canCreate ? <Button size="sm" className="ml-auto" onClick={() => navigate('/suppliers/entry')}><Plus className="h-4 w-4" /> Add Supplier</Button> : null}
          </div>
          {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
          <DataTable columns={columns} data={filtered} loading={loading} stickyHeader emptyMessage="No suppliers found" onRowClick={setView} />
        </CardContent>
      </Card>
      <AppDialog
        open={view !== null}
        onOpenChange={(open) => { if (!open) setView(null) }}
        size="md"
        title={view?.name ?? 'Supplier'}
        description="Purchase balance for this supplier"
        footer={<DialogFooter><Button onClick={() => setView(null)}>Close</Button></DialogFooter>}
      >
        {view ? (
          <div className="space-y-0.5 text-sm">
            <DetailRow label="Contact" value={view.contact || '—'} />
            <DetailRow label="Phone" value={view.phone || '—'} />
            <DetailRow label="GST No." value={view.gstin || '—'} />
            <DetailRow label="City" value={view.city || '—'} />
            <DetailRow label="Purchase" value={formatCurrency(view.invoicedTotal)} />
            <DetailRow label="Paid" value={formatCurrency(view.paid)} />
            <DetailRow label="Returns" value={formatCurrency(view.credits)} />
            <DetailRow label="Outstanding" value={formatCurrency(view.outstanding)} />
          </div>
        ) : null}
      </AppDialog>
    </>
  )
}

function LedgerPanel() {
  const [params, setParams] = useSearchParams()
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [supplierId, setSupplierId] = useState(params.get('supplier') ?? '')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [ledger, setLedger] = useState<SupplierLedger | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    dbApi.getSuppliers().then((rows) => { if (!cancelled) setSuppliers(rows) }).catch(() => { if (!cancelled) setSuppliers([]) })
    return () => { cancelled = true }
  }, [])

  const show = useCallback(async (id: string, range: { from?: string; to?: string }) => {
    if (!id) {
      setLedger(null)
      setError('Choose a supplier')
      return
    }
    setLoading(true)
    setError('')
    try {
      setLedger(await dbApi.getSupplierLedger(id, range))
    } catch (err) {
      setLedger(null)
      setError(err instanceof Error ? err.message : 'Could not load the ledger')
    } finally {
      setLoading(false)
    }
  }, [])

  const opened = useRef(false)
  useEffect(() => {
    if (opened.current) return
    opened.current = true
    const id = params.get('supplier') ?? ''
    if (id) queueMicrotask(() => { void show(id, {}) })
  }, [params, show])

  return (
    <Card>
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Supplier">
            <Select
              value={supplierId}
              placeholder="Select supplier"
              onValueChange={setSupplierId}
              options={suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name }))}
            />
          </Field>
          <Field label="From">
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To">
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <div className="flex items-end">
            <Button onClick={() => {
              const next = new URLSearchParams()
              if (supplierId) next.set('supplier', supplierId)
              setParams(next, { replace: true })
              void show(supplierId, { from, to })
            }} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Show
            </Button>
          </div>
        </div>
        {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
        {ledger ? (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <MiniCard icon={Building2} label="Purchase" value={formatCurrency(ledger.invoicedTotal)} tint="bg-primary-50 text-primary-700" />
              <MiniCard icon={Building2} label="Paid" value={formatCurrency(ledger.paid)} tint="bg-success-50 text-success-700" />
              <MiniCard icon={Building2} label="Returns" value={formatCurrency(ledger.credits)} tint="bg-info-50 text-info-700" />
              <MiniCard icon={Building2} label="Outstanding" value={formatCurrency(ledger.outstanding)} tint="bg-warning-50 text-warning-700" />
            </div>
            <div className="max-h-[420px] overflow-auto rounded-lg border">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="bg-muted text-left text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted">
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Particular</th>
                    <th className="px-3 py-2">Ref</th>
                    <th className="px-3 py-2 text-right">Debit</th>
                    <th className="px-3 py-2 text-right">Credit</th>
                    <th className="px-3 py-2 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.lines.length === 0 ? (
                    <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">No purchase bills in this range.</td></tr>
                  ) : ledger.lines.map((line, index) => (
                    <tr key={`${line.kind}-${line.ref}-${index}`} className="border-t">
                      <td className="px-3 py-2 text-muted-foreground">{line.date ? formatDate(line.date) : '—'}</td>
                      <td className="px-3 py-2">{line.particular}</td>
                      <td className="px-3 py-2 text-muted-foreground">{line.ref || '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{line.debit ? formatCurrency(line.debit) : '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{line.credit ? formatCurrency(line.credit) : '—'}</td>
                      <td className="px-3 py-2 text-right font-medium tabular-nums">{formatCurrency(line.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}

function SummaryPanel() {
  const { hasPagePermission } = useAuth()
  const canPay = hasPagePermission('/suppliers/summary', 'edit')
  const [data, setData] = useState<SupplierSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [viewFor, setViewFor] = useState<SupplierBalance | null>(null)
  const [viewData, setViewData] = useState<SupplierPurchases | null>(null)
  const [viewLoading, setViewLoading] = useState(false)
  const [viewError, setViewError] = useState('')

  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => { setLoading(true); setError('') })
    dbApi.getSupplierSummary().then((summary) => {
      if (cancelled) return
      setData(summary)
      setLoading(false)
    }).catch((err: unknown) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : 'Could not load the summary')
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [])

  const selected = useMemo(
    () => (supplierId ? data?.suppliers.find((row) => row.id === supplierId) ?? null : null),
    [data, supplierId],
  )
  const rows = selected ? [selected] : (data?.suppliers ?? [])

  const openView = useCallback(async (supplier: SupplierBalance) => {
    setViewFor(supplier)
    setViewData(null)
    setViewError('')
    setViewLoading(true)
    try {
      setViewData(await dbApi.getSupplierPurchases(supplier.id))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not load supplier bills'
      setViewError(message)
      toast.error(message)
    } finally {
      setViewLoading(false)
    }
  }, [])

  const columns = useMemo<ColumnDef<SupplierBalance>[]>(() => [
    { accessorKey: 'name', header: 'Supplier' },
    { accessorKey: 'invoiceCount', header: 'Bills', meta: { align: 'right' as const } },
    { accessorKey: 'invoicedTotal', header: 'Purchase', meta: { align: 'right' as const }, cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.invoicedTotal)}</span> },
    { accessorKey: 'paid', header: 'Paid', meta: { align: 'right' as const }, cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.paid)}</span> },
    { accessorKey: 'credits', header: 'Returns', meta: { align: 'right' as const }, cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.credits)}</span> },
    { accessorKey: 'outstanding', header: 'Outstanding', meta: { align: 'right' as const }, cell: ({ row }) => <span className="font-semibold tabular-nums">{formatCurrency(row.original.outstanding)}</span> },
    { id: 'status', header: 'Status', cell: ({ row }) => <Badge variant={row.original.status === 'active' ? 'success' : 'muted'} dot>{row.original.status}</Badge> },
    {
      id: 'view',
      header: 'View',
      meta: { align: 'right' as const },
      cell: ({ row }) => (
        <Button variant="outline" size="sm" onClick={() => void openView(row.original)}>
          <Eye className="h-3.5 w-3.5" /> View
        </Button>
      ),
    },
  ], [openView])

  const supplierOptions = useMemo(
    () => (data?.suppliers ?? []).map((row) => ({
      value: row.id,
      label: row.name,
      keywords: `${row.contact} ${row.phone} ${row.city} ${row.gstin ?? ''}`,
    })),
    [data],
  )

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <MiniCard icon={Building2} label={selected ? 'Bills' : 'Suppliers'} value={String(selected ? selected.invoiceCount : (data?.supplierCount ?? 0))} tint="bg-primary-50 text-primary-700" />
        <MiniCard icon={Building2} label={selected ? 'Status' : 'Active'} value={selected ? selected.status : String(data?.activeCount ?? 0)} tint="bg-success-50 text-success-700" />
        <MiniCard icon={Building2} label="Purchase" value={formatCurrency(selected ? selected.invoicedTotal : (data?.invoicedTotal ?? 0))} tint="bg-primary-50 text-primary-700" />
        <MiniCard icon={Building2} label="Paid" value={formatCurrency(selected ? selected.paid : (data?.paid ?? 0))} tint="bg-success-50 text-success-700" />
        <MiniCard icon={Building2} label="Returns" value={formatCurrency(selected ? selected.credits : (data?.credits ?? 0))} tint="bg-info-50 text-info-700" />
        <MiniCard icon={Building2} label="Outstanding" value={formatCurrency(selected ? selected.outstanding : (data?.outstanding ?? 0))} tint="bg-warning-50 text-warning-700" />
      </div>
      <Card>
        <CardContent className="space-y-4 p-4 sm:p-5">
          <div className="flex flex-col gap-2 sm:max-w-md">
            <Label className="text-xs text-muted-foreground">Supplier</Label>
            <SearchableSelect
              options={supplierOptions}
              value={supplierId}
              onValueChange={setSupplierId}
              placeholder="Search or select a supplier"
              searchPlaceholder="Type a supplier name…"
              emptyText="No supplier with that name"
            />
            {supplierId ? (
              <Button variant="ghost" size="sm" className="self-start px-0" onClick={() => setSupplierId('')}>
                Show all suppliers
              </Button>
            ) : null}
          </div>
          {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
          <DataTable columns={columns} data={rows} loading={loading} stickyHeader emptyMessage="No suppliers found" />
        </CardContent>
      </Card>
      <SupplierViewDialog
        open={viewFor !== null}
        supplierName={viewFor?.name ?? ''}
        data={viewData}
        loading={viewLoading}
        error={viewError}
        canPay={canPay}
        onOpenChange={(open) => { if (!open) setViewFor(null) }}
        onPaid={async () => {
          if (!viewFor) return
          const [summary, detail] = await Promise.all([
            dbApi.getSupplierSummary(),
            dbApi.getSupplierPurchases(viewFor.id),
          ])
          setData(summary)
          setViewData(detail)
        }}
      />
    </>
  )
}

function money(value: number) {
  return formatCurrency(value, { decimals: true })
}

function gstText(line: SupplierViewPurchaseLine) {
  if (line.igst > 0) return `IGST ${money(line.igst)}`
  if (line.cgst > 0 || line.sgst > 0) return `CGST ${money(line.cgst)} + SGST ${money(line.sgst)}`
  return '—'
}

function inDateRange(value: string | null, from: string, to: string) {
  if (!from && !to) return true
  const day = (value ?? '').slice(0, 10)
  if (!day) return false
  if (from && day < from) return false
  if (to && day > to) return false
  return true
}

function includesQuery(query: string, parts: Array<string | null | undefined>) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return parts.join(' ').toLowerCase().includes(q)
}

function htmlEscape(value: string) {
  return value.replace(/[&<>]/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;'))
}

function SupplierViewDialog({
  open,
  supplierName,
  data,
  loading,
  error,
  canPay,
  onOpenChange,
  onPaid,
}: {
  open: boolean
  supplierName: string
  data: SupplierPurchases | null
  loading: boolean
  error: string
  canPay: boolean
  onOpenChange: (open: boolean) => void
  onPaid: () => Promise<void>
}) {
  const [tab, setTab] = useState('all')
  const [query, setQuery] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [payFor, setPayFor] = useState<SupplierViewPurchaseLine | null>(null)
  const [payAmount, setPayAmount] = useState('')
  const [payMethod, setPayMethod] = useState('bank-transfer')
  const [paying, setPaying] = useState(false)
  const [bill, setBill] = useState<PurchaseInvoiceDetail | null>(null)
  const [billLoading, setBillLoading] = useState(false)
  const [billError, setBillError] = useState('')

  const purchases = useMemo(() => (data?.purchases ?? []).filter((line) => (
    inDateRange(line.date, from, to) && includesQuery(query, [line.billNo, line.sku, line.product])
  )), [data, from, to, query])
  const returns = useMemo(() => (data?.returns ?? []).filter((line) => (
    inDateRange(line.date, from, to) && includesQuery(query, [line.returnNo, line.invoiceNumber, line.sku, line.product])
  )), [data, from, to, query])
  const payments = useMemo(() => (data?.payments ?? []).filter((line) => (
    inDateRange(line.date, from, to) && includesQuery(query, [line.invoiceNumber, line.reference, line.mode])
  )), [data, from, to, query])

  const openBill = async (invoiceId: string) => {
    setBill(null)
    setBillError('')
    setBillLoading(true)
    try {
      setBill(await dbApi.getPurchaseInvoiceWithItems(invoiceId))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not open the bill'
      setBillError(message)
      toast.error(message)
    } finally {
      setBillLoading(false)
    }
  }

  const submitPayment = async () => {
    if (!data || !payFor || paying) return
    const amount = Number(payAmount)
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error('Enter a valid amount')
      return
    }
    if (amount > payFor.balance + 0.01) {
      toast.error(`This bill only has ${money(payFor.balance)} left`)
      return
    }
    setPaying(true)
    try {
      const res = await dbApi.recordSupplierPayment({
        supplier: data.supplier.name,
        amount,
        method: payMethod,
        allocate: [payFor.invoiceId],
      })
      toast.success(`Payment ${res.ref} recorded. Outstanding ${formatCurrency(res.outstanding)}`)
      setPayFor(null)
      await onPaid()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Payment failed')
    } finally {
      setPaying(false)
    }
  }

  const exportRows = () => {
    const name = (data?.supplier.name || supplierName || 'supplier').replace(/\s+/g, '-').toLowerCase()
    if (tab === 'returns') {
      exportCsv(`${name}-returns.csv`, returns.map((line) => ({
        'Return no': line.returnNo,
        Date: line.date ? formatDate(line.date) : '',
        Invoice: line.invoiceNumber,
        Product: line.product,
        SKU: line.sku,
        Qty: line.qty,
        Weight: line.weight,
        Reason: '',
        Amount: line.amount,
        Status: line.status,
      })))
      return
    }
    if (tab === 'payments') {
      exportCsv(`${name}-payments.csv`, payments.map((line) => ({
        Date: line.date ? formatDate(line.date) : '',
        Invoice: line.invoiceNumber,
        Mode: line.mode,
        Reference: line.reference,
        Amount: line.amount,
      })))
      return
    }
    exportCsv(`${name}-purchases.csv`, purchases.map((line) => ({
      'Bill no': line.billNo,
      Date: line.date ? formatDate(line.date) : '',
      Product: line.product,
      SKU: line.sku,
      Qty: line.qty,
      'Rate/gm': line.rate,
      Taxable: line.taxable,
      GST: gstText(line),
      Total: line.total,
      'Returned qty': line.returnedQty,
      Paid: line.paid,
      Balance: line.balance,
      Status: line.status,
    })))
  }

  const exportPdf = () => {
    if (!data) return
    const summary = data.summary
    const due = summary.supplierCredit
      ? `Supplier credit ${money(Math.abs(summary.outstanding))}`
      : `Outstanding ${money(summary.outstanding)}`
    const body = tab === 'returns'
      ? tableHtml(['Return no', 'Date', 'Invoice', 'Product', 'Qty', 'Weight', 'Amount'], returns.map((line) => [
        line.returnNo, line.date ? formatDate(line.date) : '', line.invoiceNumber, line.product, String(line.qty), String(line.weight), money(line.amount),
      ]))
      : tab === 'payments'
        ? tableHtml(['Date', 'Invoice', 'Mode', 'Reference', 'Amount'], payments.map((line) => [
          line.date ? formatDate(line.date) : '', line.invoiceNumber, line.mode, line.reference, money(line.amount),
        ]))
        : tableHtml(['Bill', 'Product', 'Qty', 'Rate/gm', 'Taxable', 'GST', 'Total', 'Paid', 'Balance'], purchases.map((line) => [
          line.billNo, line.product, String(line.qty), String(line.rate), money(line.taxable), gstText(line), money(line.total), money(line.paid), money(line.balance),
        ]))
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${htmlEscape(data.supplier.name)}</title>
      <style>body{font-family:sans-serif;font-size:12px;color:#111}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:4px 6px;text-align:left}th{background:#f3f3f3}</style></head>
      <body><h1>${htmlEscape(data.supplier.name)}</h1>
      <p>${htmlEscape(data.supplier.phone || '—')} · ${htmlEscape(data.supplier.gstin || 'No GSTIN')}<br>${htmlEscape(data.supplier.address || '—')}</p>
      <p>Purchase ${money(summary.totalPurchase)} · Return ${money(summary.totalReturn)} · Net ${money(summary.netPurchase)} · Paid ${money(summary.totalPaid)} · ${htmlEscape(due)}</p>
      ${body}</body></html>`
    void exportHtmlPdf(html, `${data.supplier.name} statement`)
  }

  const summary = data?.summary
  const firstBillRow = useMemo(() => {
    const first = new Map<string, number>()
    purchases.forEach((line, index) => {
      if (!first.has(line.invoiceId)) first.set(line.invoiceId, index)
    })
    return first
  }, [purchases])

  return (
    <>
      <AppDialog
        open={open}
        onOpenChange={onOpenChange}
        size="xl"
        className="max-w-[min(95vw,123.75rem)]"
        title={data?.supplier.name || supplierName || 'Supplier'}
        description={summary ? `${summary.purchasedQty} pcs · ${formatWeight(summary.purchasedWeight)} bought` : undefined}
        headerActions={data ? (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={exportRows}>Excel</Button>
            <Button variant="outline" size="sm" onClick={exportPdf}>PDF</Button>
          </div>
        ) : null}
      >
        {loading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading supplier…
          </div>
        ) : error ? (
          <p className="py-6 text-sm text-red-600 dark:text-red-400">{error}</p>
        ) : data && summary ? (
          <div className="space-y-4">
            <div className="grid gap-1 text-sm text-muted-foreground sm:grid-cols-3">
              <p><span className="text-foreground">Phone</span> {data.supplier.phone || '—'}</p>
              <p><span className="text-foreground">GSTIN</span> {data.supplier.gstin || '—'}</p>
              <p><span className="text-foreground">Address</span> {data.supplier.address || '—'}</p>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              <Stat label="Total purchase" value={money(summary.totalPurchase)} />
              <Stat label="Total return" value={money(summary.totalReturn)} />
              <Stat label="Net purchase" value={money(summary.netPurchase)} />
              <Stat label="Total paid" value={money(summary.totalPaid)} />
              <Stat
                label={summary.supplierCredit ? 'Supplier credit' : 'Outstanding'}
                value={money(Math.abs(summary.outstanding))}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Bought {summary.purchasedQty} pcs, {summary.purchasedWeight ? formatWeight(summary.purchasedWeight) : '0.00 gm'}. Returned {summary.returnedQty} pcs, {summary.returnedWeight ? formatWeight(summary.returnedWeight) : '0.00 gm'}.
              Purity, making charge and return reason are not stored on the bill.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field label="From"><Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></Field>
              <Field label="To"><Input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></Field>
              <Field label="Invoice or SKU">
                <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Bill no, return no, SKU" />
              </Field>
            </div>
            {payFor ? (
              <div className="grid gap-2 rounded-md border p-3 sm:grid-cols-[1fr_140px_160px_auto] sm:items-end">
                <Field label={`Pay ${payFor.billNo}`}>
                  <Input value={payAmount} onChange={(event) => setPayAmount(event.target.value)} inputMode="decimal" />
                </Field>
                <Field label="Mode">
                  <Select
                    value={payMethod}
                    onValueChange={setPayMethod}
                    options={[
                      { value: 'cash', label: 'Cash' },
                      { value: 'upi', label: 'UPI' },
                      { value: 'bank-transfer', label: 'Bank' },
                    ]}
                  />
                </Field>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => void submitPayment()} disabled={paying}>
                    {paying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Record
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setPayFor(null)}>Cancel</Button>
                </div>
              </div>
            ) : null}
            <Tabs value={tab} onValueChange={setTab}>
              <TabsList>
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="purchase">Purchase</TabsTrigger>
                <TabsTrigger value="returns">Returns</TabsTrigger>
                <TabsTrigger value="payments">Payments</TabsTrigger>
              </TabsList>
              <TabsContent value="all" className="space-y-4">
                <PurchaseTable lines={purchases} canPay={canPay} firstRow={firstBillRow} onOpen={openBill} onPay={(line) => { setPayFor(line); setPayAmount(String(line.balance)); setPayMethod('bank-transfer') }} />
                <ReturnTable lines={returns} />
                <PaymentTable lines={payments} />
              </TabsContent>
              <TabsContent value="purchase">
                <PurchaseTable lines={purchases} canPay={canPay} firstRow={firstBillRow} onOpen={openBill} onPay={(line) => { setPayFor(line); setPayAmount(String(line.balance)); setPayMethod('bank-transfer') }} />
              </TabsContent>
              <TabsContent value="returns"><ReturnTable lines={returns} /></TabsContent>
              <TabsContent value="payments"><PaymentTable lines={payments} /></TabsContent>
            </Tabs>
          </div>
        ) : null}
      </AppDialog>
      <AppDialog
        open={billLoading || bill !== null || billError !== ''}
        onOpenChange={(next) => { if (!next) { setBill(null); setBillError('') } }}
        size="lg"
        title={bill ? bill.number : 'Bill'}
        description={bill ? `${bill.supplier ?? ''} · ${bill.date ? formatDate(bill.date) : ''}` : undefined}
      >
        {billLoading ? <p className="py-6 text-sm text-muted-foreground">Loading bill…</p> : null}
        {billError ? <p className="py-6 text-sm text-red-600 dark:text-red-400">{billError}</p> : null}
        {bill ? (
          <div className="space-y-3 text-sm">
            <div className="flex justify-between"><span className="text-muted-foreground">Status</span><span className="capitalize">{bill.status}</span></div>
            <div className="overflow-auto rounded-md border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted text-left text-[10.5px] uppercase text-muted-foreground">
                    <th className="px-3 py-2">Product</th>
                    <th className="px-3 py-2 text-right">Qty</th>
                    <th className="px-3 py-2 text-right">Weight</th>
                    <th className="px-3 py-2 text-right">Rate</th>
                    <th className="px-3 py-2 text-right">GST</th>
                    <th className="px-3 py-2 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {bill.lines.map((line, index) => (
                    <tr key={`${line.sku}-${index}`} className="border-t">
                      <td className="px-3 py-2">{line.product || '—'}<span className="block font-mono text-[11px] text-muted-foreground">{line.sku}</span></td>
                      <td className="px-3 py-2 text-right tabular-nums">{line.qty}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{line.weight > 0 ? formatWeight(line.weight) : '—'}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(line.rate)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(line.tax)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(line.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="space-y-1">
              <div className="flex justify-between"><span className="text-muted-foreground">GST</span><span>{bill.igst > 0 ? `IGST ${money(bill.igst)}` : `CGST ${money(bill.cgst)} + SGST ${money(bill.sgst)}`}</span></div>
              <div className="flex justify-between font-medium"><span>Total</span><span>{money(bill.total)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Paid</span><span>{money(bill.paidAmount)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Balance</span><span>{money(bill.balance)}</span></div>
            </div>
          </div>
        ) : null}
      </AppDialog>
    </>
  )
}

function tableHtml(headers: string[], rows: string[][]) {
  const head = headers.map((cell) => `<th>${htmlEscape(cell)}</th>`).join('')
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${htmlEscape(cell)}</td>`).join('')}</tr>`).join('')
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border px-3 py-2">
      <p className="text-[10.5px] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="text-sm font-semibold tabular-nums">{value}</p>
    </div>
  )
}

const PURCHASE_HEAD: Array<{ label: string; align: 'left' | 'right' }> = [
  { label: 'Bill no', align: 'left' },
  { label: 'Product', align: 'left' },
  { label: 'Qty', align: 'right' },
  { label: 'Purity', align: 'right' },
  { label: 'Rate/gm', align: 'right' },
  { label: 'Making', align: 'right' },
  { label: 'Taxable', align: 'right' },
  { label: 'GST', align: 'left' },
  { label: 'Total', align: 'right' },
  { label: 'Returned', align: 'right' },
  { label: 'Paid', align: 'right' },
  { label: 'Balance', align: 'right' },
  { label: 'Status', align: 'left' },
  { label: '', align: 'left' },
]

function headClass(align: 'left' | 'right') {
  return `sticky top-0 z-10 bg-muted px-2 py-2 font-medium whitespace-nowrap ${align === 'right' ? 'text-right' : 'text-left'}`
}

function PurchaseTable({
  lines,
  canPay,
  firstRow,
  onOpen,
  onPay,
}: {
  lines: SupplierViewPurchaseLine[]
  canPay: boolean
  firstRow: Map<string, number>
  onOpen: (invoiceId: string) => void
  onPay: (line: SupplierViewPurchaseLine) => void
}) {
  if (lines.length === 0) return <p className="py-4 text-sm text-muted-foreground">No purchase bills in this filter.</p>
  return (
    <div className="max-h-[17rem] overflow-auto rounded-md border">
      <table className="w-full min-w-[980px] border-separate border-spacing-0 text-xs">
        <thead>
          <tr className="uppercase tracking-wide text-muted-foreground">
            {PURCHASE_HEAD.map((col) => (
              <th key={col.label || 'act'} className={headClass(col.align)}>{col.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => {
            const first = firstRow.get(line.invoiceId) === index
            const payable = first && canPay && line.balance > 0.01 && !['cancelled', 'void', 'draft', 'refunded', 'paid'].includes(line.status)
            return (
              <tr key={`${line.invoiceId}-${line.sku}-${index}`}>
                <td className="border-t px-2 py-2 align-top whitespace-nowrap">
                  <button type="button" className="font-medium text-primary-700 underline-offset-2 hover:underline" onClick={() => onOpen(line.invoiceId)}>{line.billNo || '—'}</button>
                  <span className="block text-[11px] text-muted-foreground">{line.date ? formatDate(line.date) : '—'}</span>
                </td>
                <td className="border-t px-2 py-2 align-top">
                  <span className="block max-w-[10rem] truncate">{line.product || '—'}</span>
                  <span className="block font-mono text-[11px] text-muted-foreground">{line.sku}</span>
                </td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{line.qty || '—'}</td>
                <td className="border-t px-2 py-2 text-right align-top text-muted-foreground whitespace-nowrap" title="Not stored on the bill">—</td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{line.rate ? money(line.rate) : '—'}</td>
                <td className="border-t px-2 py-2 text-right align-top text-muted-foreground whitespace-nowrap" title="Not stored on the bill">—</td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{money(line.taxable)}</td>
                <td className="border-t px-2 py-2 align-top whitespace-nowrap">{gstText(line)}</td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{money(line.total)}</td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{line.returnedQty || '—'}</td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{first ? money(line.paid) : '—'}</td>
                <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{first ? money(line.balance) : '—'}</td>
                <td className="border-t px-2 py-2 align-top capitalize whitespace-nowrap">{first ? line.status || '—' : ''}</td>
                <td className="border-t px-2 py-2 align-top whitespace-nowrap">{payable ? <Button size="sm" variant="outline" onClick={() => onPay(line)}>Pay</Button> : null}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function ReturnTable({ lines }: { lines: SupplierViewReturnLine[] }) {
  if (lines.length === 0) return <p className="py-4 text-sm text-muted-foreground">No returns in this filter.</p>
  return (
    <div className="max-h-[17rem] overflow-auto rounded-md border">
      <table className="w-full min-w-[760px] border-separate border-spacing-0 text-xs">
        <thead>
          <tr className="uppercase tracking-wide text-muted-foreground">
            {(['Return no', 'Date', 'Invoice', 'Product'] as const).map((label) => (
              <th key={label} className={headClass('left')}>{label}</th>
            ))}
            <th className={headClass('right')}>Qty</th>
            <th className={headClass('right')}>Weight</th>
            <th className={headClass('left')}>Reason</th>
            <th className={headClass('right')}>Amount</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => (
            <tr key={`${line.returnId}-${line.sku}-${index}`}>
              <td className="border-t px-2 py-2 align-top font-medium whitespace-nowrap">{line.returnNo || '—'}{!line.counts ? <span className="block text-[11px] capitalize text-muted-foreground">{line.status || 'pending'} — not in the total</span> : null}</td>
              <td className="border-t px-2 py-2 align-top whitespace-nowrap">{line.date ? formatDate(line.date) : '—'}</td>
              <td className="border-t px-2 py-2 align-top whitespace-nowrap">{line.invoiceNumber || '—'}</td>
              <td className="border-t px-2 py-2 align-top">{line.product || '—'}<span className="block font-mono text-[11px] text-muted-foreground">{line.sku}</span></td>
              <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{line.qty || '—'}</td>
              <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{line.weight > 0 ? formatWeight(line.weight) : '—'}</td>
              <td className="border-t px-2 py-2 align-top text-muted-foreground whitespace-nowrap" title="Not stored on the return">—</td>
              <td className="border-t px-2 py-2 text-right align-top tabular-nums whitespace-nowrap">{money(line.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PaymentTable({ lines }: { lines: SupplierViewPayment[] }) {
  if (lines.length === 0) return <p className="py-4 text-sm text-muted-foreground">No payments in this filter.</p>
  return (
    <div className="max-h-[17rem] overflow-auto rounded-md border">
      <table className="w-full min-w-[640px] border-separate border-spacing-0 text-xs">
        <thead>
          <tr className="uppercase tracking-wide text-muted-foreground">
            {(['Date', 'Invoice', 'Mode', 'Reference'] as const).map((label) => (
              <th key={label} className={headClass('left')}>{label}</th>
            ))}
            <th className={headClass('right')}>Amount</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => (
            <tr key={`${line.paymentId}-${line.invoiceNumber}-${index}`}>
              <td className="border-t px-2 py-2 whitespace-nowrap">{line.date ? formatDate(line.date) : '—'}</td>
              <td className="border-t px-2 py-2 whitespace-nowrap">{line.invoiceNumber || '—'}</td>
              <td className="border-t px-2 py-2 whitespace-nowrap">{line.mode || '—'}</td>
              <td className="border-t px-2 py-2 whitespace-nowrap">{line.reference || '—'}</td>
              <td className="border-t px-2 py-2 text-right font-medium tabular-nums whitespace-nowrap">{money(line.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  )
}

function MiniCard({ icon: Icon, label, value, tint }: { icon: ComponentType<{ className?: string }>; label: string; value: string; tint: string }) {
  return (
    <Card className="p-3 sm:p-4">
      <div className="flex items-center gap-3">
        <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${tint}`}><Icon className="h-5 w-5" /></div>
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
          <p className="truncate text-lg font-bold text-foreground">{value}</p>
        </div>
      </div>
    </Card>
  )
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between border-b border-border/60 py-2 last:border-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium text-foreground">{value}</span>
    </div>
  )
}
