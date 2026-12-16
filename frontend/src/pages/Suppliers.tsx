import { toast, confirmDialog } from '@/components/ui/confirm'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { ColumnDef } from '@/lib/table'
import { BookOpen, Building2, CheckCircle2, Loader2, MapPin, Pencil, Phone, Plus, Search, Trash2, User, XCircle } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { DataTable } from '@/components/ui/data-table'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { DialogFooter } from '@/components/ui/dialog'
import { AppDialog } from '@/components/ui/app-dialog'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { useAuth } from '@/auth/auth-context'
import { dbApi } from '@/lib/api'
import type { Supplier, SupplierBalance, SupplierLedger, SupplierSummary } from '@/types'
import { formatCurrency, formatDate } from '@/lib/format'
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
  const [data, setData] = useState<SupplierSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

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

  const columns = useMemo<ColumnDef<SupplierBalance>[]>(() => [
    { accessorKey: 'name', header: 'Supplier' },
    { accessorKey: 'invoiceCount', header: 'Bills', meta: { align: 'right' as const } },
    { accessorKey: 'invoicedTotal', header: 'Purchase', meta: { align: 'right' as const }, cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.invoicedTotal)}</span> },
    { accessorKey: 'paid', header: 'Paid', meta: { align: 'right' as const }, cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.paid)}</span> },
    { accessorKey: 'credits', header: 'Returns', meta: { align: 'right' as const }, cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.credits)}</span> },
    { accessorKey: 'outstanding', header: 'Outstanding', meta: { align: 'right' as const }, cell: ({ row }) => <span className="font-semibold tabular-nums">{formatCurrency(row.original.outstanding)}</span> },
    { id: 'status', header: 'Status', cell: ({ row }) => <Badge variant={row.original.status === 'active' ? 'success' : 'muted'} dot>{row.original.status}</Badge> },
  ], [])

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <MiniCard icon={Building2} label="Suppliers" value={String(data?.supplierCount ?? 0)} tint="bg-primary-50 text-primary-700" />
        <MiniCard icon={Building2} label="Active" value={String(data?.activeCount ?? 0)} tint="bg-success-50 text-success-700" />
        <MiniCard icon={Building2} label="Purchase" value={formatCurrency(data?.invoicedTotal ?? 0)} tint="bg-primary-50 text-primary-700" />
        <MiniCard icon={Building2} label="Paid" value={formatCurrency(data?.paid ?? 0)} tint="bg-success-50 text-success-700" />
        <MiniCard icon={Building2} label="Returns" value={formatCurrency(data?.credits ?? 0)} tint="bg-info-50 text-info-700" />
        <MiniCard icon={Building2} label="Outstanding" value={formatCurrency(data?.outstanding ?? 0)} tint="bg-warning-50 text-warning-700" />
      </div>
      <Card>
        <CardContent className="space-y-4 p-4 sm:p-5">
          {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
          <DataTable columns={columns} data={data?.suppliers ?? []} loading={loading} stickyHeader emptyMessage="No suppliers found" />
        </CardContent>
      </Card>
    </>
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
