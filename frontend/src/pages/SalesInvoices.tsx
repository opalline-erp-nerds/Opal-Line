import { confirmDialog, toast } from '@/components/ui/confirm'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import type { ColumnDef } from '@/lib/table'
import { ChevronDown, Copy, Download, Eye, FileText, Loader2, Mail, MessageCircle, MoreHorizontal, Pencil, Plus, Printer, Receipt, RefreshCw, Search, Trash2, Undo2, X } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { DataTable } from '@/components/ui/data-table'
import { invoicePrintDoc, mergePrintConfig, printDocument, reservePrintWindow } from '@/lib/printTemplate'
import { hydrateInvoiceForPrint, printInvoiceThermalReceipt } from '@/lib/thermalReceipt'
import { AppDialog } from '@/components/ui/app-dialog'
import { DialogFooter } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { dbApi, printTemplatesApi } from '@/lib/api'
import { ManualInvoiceDialog } from '@/components/manual-invoice-dialog'
import { InvoiceReturnDialog } from '@/components/invoice-return-dialog'
import { SalesKpiStrip, salesActionsMeta } from '@/components/sales/sales-kpi-strip'
import { exportTable } from '@/lib/export'
import { isSplitFulfilledInvoice } from '@/lib/invoiceFulfilment'
import { inDateRange, invoiceBalance, invoiceItemCount, invoiceSource, type DateRangeFilter } from '@/lib/salesList'
import {
  invoiceBuyerGstin,
  invoiceHistory,
  invoiceLineMaking,
  invoicePaidAmount,
  invoicePaymentDate,
  invoiceTaxSplit,
  invoiceViewBalance,
  invoiceViewSource,
} from '@/lib/invoiceView'
import type { ActivityLogEntry, Invoice, InvoiceItem, Payment } from '@/types'
import { formatCurrency, formatDate, formatDateTime, formatWeight } from '@/lib/format'

const paymentBadge: Record<Invoice['paymentStatus'], { label: string; variant: 'success' | 'warning' | 'danger' | 'muted' }> = {
  paid: { label: 'Paid', variant: 'success' },
  partial: { label: 'Partial', variant: 'warning' },
  pending: { label: 'Pending', variant: 'warning' },
  failed: { label: 'Failed', variant: 'danger' },
  refunded: { label: 'Refunded', variant: 'muted' },
}

const statusBadge: Record<Invoice['status'], { label: string; variant: 'success' | 'warning' | 'danger' | 'muted' | 'info' }> = {
  paid: { label: 'Paid', variant: 'success' },
  draft: { label: 'Draft', variant: 'muted' },
  issued: { label: 'Issued', variant: 'info' },
  overdue: { label: 'Overdue', variant: 'danger' },
  cancelled: { label: 'Cancelled', variant: 'muted' },
  refunded: { label: 'Refunded', variant: 'warning' },
  partially_returned: { label: 'Partially Returned', variant: 'warning' },
  fully_returned: { label: 'Fully Returned', variant: 'muted' },
}

export default function SalesInvoicesPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null)
  const [reinvoiceId, setReinvoiceId] = useState<string | null>(null)
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [paymentFilter, setPaymentFilter] = useState('')
  const [methodFilter, setMethodFilter] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const [dateRange, setDateRange] = useState<DateRangeFilter>('')
  const [columnsHost, setColumnsHost] = useState<HTMLDivElement | null>(null)
  const [viewInvoice, setViewInvoice] = useState<Invoice | null>(null)
  const [invoiceItems, setInvoiceItems] = useState<InvoiceItem[]>([])
  const [viewPayments, setViewPayments] = useState<Payment[]>([])
  const [viewHistory, setViewHistory] = useState<ActivityLogEntry[]>([])
  const [sellerGstin, setSellerGstin] = useState<string | null>(null)
  const [sellerPurity, setSellerPurity] = useState<number>(92.5)
  const [customers, setCustomers] = useState<Array<{ name: string; email?: string | null; phone?: string | null }>>([])

  // Header-field edit state (customer, payment, dates, discount, GST).
  // Line items are intentionally not editable here — the backend PATCH keeps
  // totals in sync when discount/GST change without touching stock.
  const [editTarget, setEditTarget] = useState<Invoice | null>(null)
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState('')
  // True when the invoice being edited was fulfilled from MULTIPLE stores —
  // the dialog then explains that fulfilment lines/stores are not editable
  // here (see openEdit; detected from the items' location_ids).
  const [editSplit, setEditSplit] = useState(false)
  const editSplitToken = useRef(0)
  const [editForm, setEditForm] = useState({
    customer: '', customerEmail: '', customerPhone: '', customerAddress: '',
    customerCity: '', customerState: '', customerPincode: '', buyerGstin: '',
    date: '', dueDate: '', paymentMethod: '', paymentStatus: 'pending', status: 'issued',
    discount: '0', gst: '3',
  })
  // Snapshot of the edit form as it opened, for the unsaved-changes close guard.
  const [editBaseline, setEditBaseline] = useState('')

  const [deletingId, setDeletingId] = useState<string | null>(null)

  // Manual invoice creation — a walk-in / phone sale billed straight to an
  // invoice, no sales order involved. The dialog owns its own draft state; this
  // page only tracks whether it is open and what it produced.
  const [createOpen, setCreateOpen] = useState(false)

  // Shared quantity-aware return dialog (same component the invoice detail
  // page uses): it loads per-line sold/returned/remaining quantities and
  // submits an idempotent request. After a return lands the derived status is
  // written straight onto the row so the badge updates without a refetch.
  const [returnTarget, setReturnTarget] = useState<Invoice | null>(null)
  const onReturnProcessed = (opts: { returnStatus: Invoice['status'] | null }) => {
    const next = opts.returnStatus
    if (next !== 'partially_returned' && next !== 'fully_returned' || returnTarget === null) return
    setInvoices((prev) => prev.map((x) => (x.id === returnTarget.id ? { ...x, status: next } : x)))
    setViewInvoice((v) => (v && v.id === returnTarget.id ? { ...v, status: next } : v))
    setReturnTarget(null)
  }

  // Permanent delete: the backend reverses the invoice's stock in the same
  // transaction, and the loyalty points it earned are reversed right after.
  const deleteInvoice = async (inv: Invoice) => {
    if (!(await confirmDialog({
      title: `Delete invoice ${inv.number}?`,
      description: 'This permanently removes the invoice. The stock it sold comes back into inventory and the loyalty points it earned are reversed.',
      confirmLabel: 'Delete',
      danger: true,
    }))) return
    setDeletingId(inv.id)
    try {
      await dbApi.remove('invoices', inv.id)
      setInvoices((prev) => prev.filter((x) => x.id !== inv.id))
      setViewInvoice((v) => (v?.id === inv.id ? null : v))
      toast.success(`Invoice ${inv.number} deleted — stock and loyalty points reversed`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeletingId(null)
    }
  }

  const openEdit = useCallback((inv: Invoice) => {
    const toDateInput = (v?: string | null) => (v ? new Date(v).toISOString().slice(0, 10) : '')
    const next = {
      customer: inv.customer ?? '',
      customerEmail: inv.customerEmail ?? '',
      customerPhone: inv.customerPhone ?? '',
      customerAddress: inv.customerAddress ?? '',
      customerCity: inv.customerCity ?? '',
      customerState: inv.customerState ?? '',
      customerPincode: inv.customerPincode ?? '',
      buyerGstin: inv.buyerGstin ?? '',
      date: toDateInput(inv.date),
      dueDate: toDateInput(inv.dueDate),
      paymentMethod: inv.paymentMethod ?? '',
      paymentStatus: inv.paymentStatus,
      status: inv.status,
      discount: String(inv.discount ?? 0),
      gst: String(inv.gst ?? 3),
    }
    setEditTarget(inv)
    setEditError('')
    setEditForm(next)
    setEditBaseline(JSON.stringify(next))
    setViewInvoice(null)
    // Is this invoice fulfilled from MULTIPLE stores? The items carry each
    // line's store; when they span more than one, the dialog explains up
    // front that fulfilment lines are not editable here (the API requires
    // every replacement line to name its store) instead of letting the user
    // meet a refusal after the fact. Token-guarded so a stale response can
    // never annotate a newer dialog.
    setEditSplit(false)
    const token = ++editSplitToken.current
    dbApi
      .getInvoiceById(inv.id)
      .then((full) => {
        if (editSplitToken.current !== token) return
        if (isSplitFulfilledInvoice(full?.items)) setEditSplit(true)
      })
      .catch(() => undefined)
  }, [])

  // The invoice detail page links here with { state: { editInvoiceId } } so
  // its Edit button can reuse this page's edit dialog.
  useEffect(() => {
    // Defer the setState out of the effect body (react/set-state-in-effect)
    // — same queueMicrotask pattern the other pages use. The router state is
    // cleared after it is consumed so a later invoices reload (e.g. right
    // after saving) cannot pop the edit dialog back open.
    const editId = (location.state as { editInvoiceId?: string } | null)?.editInvoiceId
    if (!editId) return
    queueMicrotask(() => {
      const inv = invoices.find((x) => x.id === editId)
      if (inv) {
        openEdit(inv)
        navigate(location.pathname, { replace: true, state: null })
      }
    })
  }, [location.state, location.pathname, invoices, openEdit, navigate])

  const submitEdit = async () => {
    if (!editTarget) return
    if (!editForm.customer.trim()) { setEditError('Customer name is required'); return }
    setEditSaving(true)
    setEditError('')
    try {
      const patch: Record<string, unknown> = {
        customer: editForm.customer.trim(),
        customerEmail: editForm.customerEmail.trim() || null,
        customerPhone: editForm.customerPhone.trim() || null,
        customerAddress: editForm.customerAddress.trim() || null,
        customerCity: editForm.customerCity.trim() || null,
        customerState: editForm.customerState.trim() || null,
        customerPincode: editForm.customerPincode.trim() || null,
        buyerGstin: editForm.buyerGstin.trim() || null,
        paymentMethod: editForm.paymentMethod.trim() || null,
        paymentStatus: editForm.paymentStatus,
        status: editForm.status,
        discount: parseFloat(editForm.discount) || 0,
        gst: parseFloat(editForm.gst) || 0,
      }
      if (editForm.date) patch.date = new Date(`${editForm.date}T00:00:00`).toISOString()
      if (editForm.dueDate) patch.dueDate = new Date(`${editForm.dueDate}T00:00:00`).toISOString()
      const updated = await dbApi.update<Invoice>('invoices', editTarget.id, patch)
      setInvoices((prev) => prev.map((x) => (x.id === editTarget.id ? { ...x, ...updated } : x)))
      toast.success(`Invoice ${editTarget.number} updated`)
      setEditTarget(null)
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to update invoice')
    } finally {
      setEditSaving(false)
    }
  }

  const setInvoiceStatus = async (inv: Invoice, status: Invoice['status']) => {
    if (!(await confirmDialog({ title: `Mark invoice ${inv.number} as ${status}?` }))) return
    try {
      const patch: Record<string, unknown> = { status }
      if (status === 'refunded') patch.paymentStatus = 'refunded'
      await dbApi.update('invoices', inv.id, patch)
      setInvoices((prev) => prev.map((x) => (x.id === inv.id ? { ...x, ...patch } : x)))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed')
    }
  }

  // Cancel the invoice and immediately raise a fresh one from the same order.
  // Cancel restores the sold stock and reverses the loyalty points, so the
  // reissued invoice deducts stock again — no double-count either way.
  const reinvoice = useCallback(async (inv: Invoice) => {
    if (!(await confirmDialog({
      title: `Cancel and reissue ${inv.number}?`,
      description: 'The current invoice is cancelled, its stock and loyalty points are reversed, and a fresh invoice is raised from the same order line items.',
      confirmLabel: 'Cancel & reissue',
    }))) return
    setReinvoiceId(inv.id)
    try {
      const r = await dbApi.reinvoiceOrder(inv.number)
      setInvoices((prev) => prev.filter((x) => x.id !== inv.id))
      toast.success(`Invoice ${r.cancelled} cancelled and reissued as ${r.invoiceNumber}`)
      // Pull the fresh invoice in so it shows immediately.
      dbApi.getInvoices().then(setInvoices).catch(() => undefined)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Reissue failed')
    } finally {
      setReinvoiceId(null)
    }
  }, [])

  useEffect(() => {
    dbApi.getInvoices().then((d) => {
      setInvoices(d)
      setLoading(false)
      dbApi.getInvoicesWithItems().then((full) => {
        const itemsById = new Map(full.map((inv) => [inv.id, inv.items ?? []]))
        setInvoices((prev) => prev.map((inv) => ({ ...inv, items: itemsById.get(inv.id) ?? inv.items })))
      }).catch(() => undefined)
    }).catch(() => setLoading(false))
    dbApi.getCustomers().then((d) => setCustomers(d)).catch(() => undefined)
    dbApi.getSettings().then((settings) => {
      setSellerGstin(settings?.gstin ?? null)
      setSellerPurity(Number(settings?.defaultPurity) > 0 ? Number(settings?.defaultPurity) : 92.5)
    }).catch(() => undefined)
  }, [])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return invoices.filter((i) => {
      const matchQ =
        !q ||
        i.number.toLowerCase().includes(q) ||
        (i.shopifyOrder ?? '').toLowerCase().includes(q) ||
        i.customer.toLowerCase().includes(q) ||
        (i.customerPhone ?? '').toLowerCase().includes(q)
      const matchPay = !paymentFilter || i.paymentStatus === paymentFilter
      const matchMethod = !methodFilter || (i.paymentMethod ?? '') === methodFilter
      const matchSource = !sourceFilter || invoiceSource(i) === sourceFilter
      const matchDate = inDateRange(i.date, dateRange)
      return matchQ && matchPay && matchMethod && matchSource && matchDate
    })
  }, [invoices, query, paymentFilter, methodFilter, sourceFilter, dateRange])

  const methodOptions = useMemo(() => {
    const methods = [...new Set(invoices.map((i) => i.paymentMethod).filter(Boolean))]
    return [{ value: '', label: 'Method' }, ...methods.map((method) => ({ value: method, label: method }))]
  }, [invoices])

  const invoiceKpis = useMemo(() => {
    const month = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
    const billed = invoices
      .filter((inv) => String(inv.date ?? '').slice(0, 7) === month && inv.status !== 'cancelled')
      .reduce((sum, inv) => sum + Number(inv.grandTotal ?? 0), 0)
    const collected = invoices.reduce((sum, inv) => sum + Number(inv.paidAmount ?? 0), 0)
    const balance = invoices.reduce((sum, inv) => sum + invoiceBalance(inv), 0)
    return { count: invoices.length, billed, collected, balance }
  }, [invoices])

  // Emails the bill PDF to the customer's mail through the same backend
  // chain the detail page uses (POST /db/invoices/:id/email): the recipient
  // resolves server-side from the request body, the invoice row, then the
  // customer record. A missing address is a clear toast, not a silent no-op.
  const [emailingId, setEmailingId] = useState<string | null>(null)
  const emailInvoice = useCallback(async (inv: Invoice) => {
    setEmailingId(inv.id)
    try {
      const r = await dbApi.emailInvoice(inv.id, inv.customerEmail || undefined)
      if (r.ok) toast.success(`Invoice ${inv.number} emailed to ${r.to}`)
      else toast.error(r.error || 'Email send failed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Email send failed')
    } finally {
      setEmailingId(null)
    }
  }, [])

  const duplicateInvoice = async (inv: Invoice) => {
    if (!(await confirmDialog({ title: `Create a draft copy of ${inv.number}?`, description: "The draft gets a new number, today's date, and pending payment.", confirmLabel: 'Duplicate' }))) return
    setDuplicatingId(inv.id)
    try {
      const created = await dbApi.duplicateInvoice(inv.id)
      setInvoices((prev) => [created as unknown as Invoice, ...prev])
      setViewInvoice(created as unknown as Invoice)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Duplicate failed')
    } finally {
      setDuplicatingId(null)
    }
  }

  // Stable DataTable row handlers: inline lambdas would change identity every
  // render and defeat the table memo, re-rendering all rows on each keystroke
  // in the view dialog (felt as input lag).
  // The ref remembers which invoice the dialog is showing so a slower item
  // fetch for a previously opened invoice can never overwrite it.
  const openInvoiceIdRef = useRef<string | null>(null)
  const openInvoice = useCallback((inv: Invoice) => {
    openInvoiceIdRef.current = inv.id
    setViewInvoice(inv)
    setInvoiceItems(inv.items ?? [])
    setViewPayments([])
    setViewHistory([])
    // Always reload the item snapshot. The popup must show the stored bill,
    // never a later product master lookup.
    dbApi.getInvoiceById(inv.id).then((full) => {
      if (openInvoiceIdRef.current !== inv.id) return
      setInvoiceItems(full?.items ?? [])
      if (full) setViewInvoice(full)
    }).catch(() => {})
    dbApi.getPayments().then((rows) => {
      if (openInvoiceIdRef.current !== inv.id) return
      setViewPayments(rows)
    }).catch(() => undefined)
    dbApi.getActivityLogs().then((rows) => {
      if (openInvoiceIdRef.current !== inv.id) return
      setViewHistory(invoiceHistory(inv.number, rows))
    }).catch(() => undefined)
  }, [])

  const openInvoicePage = useCallback((inv: Invoice) => navigate(`/sales/invoices/${inv.id}`), [navigate])

  /**
   * The view / post-create dialog's Print button.
   *
   * It used to print whatever happened to be on screen — the modal with its
   * buttons and page chrome — instead of a Sales Invoice. This builds the real
   * document through the same pipeline the Detail page uses (hydrated lines +
   * Settings + the saved print template).
   *
   * The window is reserved BEFORE the first await: a popup blocker only
   * honours `window.open()` while the click gesture is still live, and
   * everything below it is a network round trip.
   */
  const printViewInvoice = async () => {
    const inv = viewInvoice
    if (!inv) return
    const reserved = reservePrintWindow()
    try {
      const [full, settings, template] = await Promise.all([
        hydrateInvoiceForPrint(inv, dbApi.getInvoiceById),
        dbApi.getSettings(),
        printTemplatesApi.getDefault('invoice').catch(() => null),
      ])
      const doc = invoicePrintDoc(full, {
        business: {
          businessName: settings?.businessName || full.businessName,
          businessGstin: settings?.gstin || full.businessGstin || null,
          businessAddress: settings?.address || full.businessAddress || null,
          businessPhone: settings?.phone || full.businessPhone || null,
          businessEmail: settings?.email || full.businessEmail || null,
          purity: Number(settings?.defaultPurity) > 0 ? Number(settings?.defaultPurity) : 92.5,
        },
      })
      printDocument(
        doc,
        mergePrintConfig(template?.config),
        { docType: 'invoice', tagline: '92.5 Sterling Silver Jewellery', showImages: false },
        undefined,
        reserved,
      )
    } catch (err) {
      reserved?.close()
      toast.error(err instanceof Error ? err.message : 'Could not print this invoice')
    }
  }

  const columns = useMemo<ColumnDef<Invoice>[]>(
    () => [
      {
        accessorKey: 'number',
        header: 'Invoice',
        meta: { headerClassName: 'min-w-[120px]' },
        cell: ({ row }) => (
          <Link to={`/sales/invoices/${row.original.id}`} className="group">
            <div className="flex items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary-50 text-primary-700 dark:bg-primary-50/60 dark:text-primary-300">
                <FileText className="h-3.5 w-3.5" />
              </div>
              <div>
                <p className="whitespace-nowrap font-medium text-foreground group-hover:text-primary-700">{row.original.number}</p>
                <p className="text-[11px] text-muted-foreground">{formatDate(row.original.date)}</p>
              </div>
            </div>
          </Link>
        ),
      },
      {
        accessorKey: 'shopifyOrder',
        header: 'Order',
        cell: ({ row }) => <span className="whitespace-nowrap font-mono text-[12.5px] text-muted-foreground">{row.original.shopifyOrder || 'No order'}</span>,
      },
      {
        accessorKey: 'customer',
        header: 'Customer / phone',
        cell: ({ row }) => (
          <div>
            <p className="font-medium text-foreground">{row.original.customer}</p>
            {row.original.customerPhone ? <p className="text-[11px] text-muted-foreground">{row.original.customerPhone}</p> : null}
          </div>
        ),
      },
      {
        id: 'items',
        header: 'Items',
        meta: { align: 'right' as const },
        cell: ({ row }) => {
          const count = invoiceItemCount(row.original)
          return <span className="tabular-nums text-muted-foreground">{count == null ? '—' : count}</span>
        },
      },
      {
        accessorKey: 'subtotal',
        header: 'Taxable',
        meta: { align: 'right' as const },
        cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.subtotal, { decimals: true })}</span>,
      },
      {
        accessorKey: 'gstAmount',
        header: 'GST 3%',
        meta: { align: 'right' as const },
        cell: ({ row }) => <span className="tabular-nums">{formatCurrency(row.original.gstAmount, { decimals: true })}</span>,
      },
      {
        accessorKey: 'grandTotal',
        header: 'Total',
        meta: { align: 'right' as const },
        cell: ({ row }) => <span className="font-semibold tabular-nums text-foreground">{formatCurrency(row.original.grandTotal, { decimals: true })}</span>,
      },
      {
        id: 'balance',
        header: 'Balance',
        meta: { align: 'right' as const },
        cell: ({ row }) => <span className="tabular-nums">{formatCurrency(invoiceBalance(row.original), { decimals: true })}</span>,
      },
      {
        id: 'payment',
        header: 'Payment',
        meta: { align: 'center' as const },
        cell: ({ row }) => {
          const p = paymentBadge[row.original.paymentStatus] ?? { label: String(row.original.paymentStatus ?? 'Unknown'), variant: 'muted' as const }
          return <Badge variant={p.variant} dot>{p.label}</Badge>
        },
      },
      {
        accessorKey: 'paymentMethod',
        header: 'Method',
        cell: ({ row }) => <span className="text-muted-foreground">{row.original.paymentMethod}</span>,
      },
      {
        id: 'actions',
        header: 'Actions',
        meta: salesActionsMeta,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" aria-label={`View ${row.original.number}`}>
                  View <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => openInvoice(row.original)}>
                  <Eye className="h-3.5 w-3.5" /> View popup
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => navigate(`/sales/invoices/${row.original.id}`)}>
                  <FileText className="h-3.5 w-3.5" /> View invoice bill
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${row.original.number}`}>
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>              <DropdownMenuContent align="end">
              <DropdownMenuLabel className="text-xs text-muted-foreground">More actions</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => openEdit(row.original)}><Pencil className="h-3.5 w-3.5" /> Edit invoice</DropdownMenuItem>
              <DropdownMenuItem onClick={() => navigate(`/sales/invoices/${row.original.id}`)}><Printer className="h-3.5 w-3.5" /> Print / PDF</DropdownMenuItem>
              <DropdownMenuItem disabled={duplicatingId === row.original.id} onClick={() => duplicateInvoice(row.original)}>
                {duplicatingId === row.original.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Copy className="h-3.5 w-3.5" />} Duplicate as draft
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={emailingId === row.original.id}
                onClick={() => void emailInvoice(row.original)}
              >
                {emailingId === row.original.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Mail className="h-3.5 w-3.5" />} Email bill
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => navigate(`/sales/invoices/${row.original.id}`)}><Download className="h-3.5 w-3.5" /> Download PDF</DropdownMenuItem>
              <DropdownMenuItem onClick={() => void printInvoiceThermalReceipt(row.original)}>
                <Receipt className="h-3.5 w-3.5" /> Thermal Print (80mm)
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={row.original.status === 'refunded' || row.original.status === 'cancelled' || row.original.status === 'fully_returned'}
                onClick={() => setReturnTarget(row.original)}
              >
                <Undo2 className="h-3.5 w-3.5" /> Return items
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setInvoiceStatus(row.original, 'refunded')}><Undo2 className="h-3.5 w-3.5" /> Refund</DropdownMenuItem>
              <DropdownMenuItem onClick={() => setInvoiceStatus(row.original, 'cancelled')}><X className="h-3.5 w-3.5" /> Cancel</DropdownMenuItem>
              <DropdownMenuItem
                disabled={reinvoiceId === row.original.id}
                onClick={() => void reinvoice(row.original)}
              >
                {reinvoiceId === row.original.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Cancel & reissue
              </DropdownMenuItem>
              <DropdownMenuItem
                className="text-red-600 dark:text-red-400 focus:text-red-600 dark:text-red-400"
                disabled={deletingId === row.original.id}
                onClick={() => void deleteInvoice(row.original)}
              >
                {deletingId === row.original.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />} Delete invoice
              </DropdownMenuItem>
            </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ),
      },
    ],
    [navigate, duplicatingId, deletingId, emailingId, emailInvoice, openEdit, openInvoice, reinvoiceId, reinvoice],
  )

  return (
    <div className="w-full space-y-3 px-1 py-2 sm:space-y-4 sm:py-3">
      <PageHeader
        title="Sales Invoices"
        subtitle="Cashier invoices with GST and balance."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => exportTable('sales-invoices.csv', columns, filtered)}>
              <Download className="h-3.5 w-3.5" /> Export
            </Button>
            <Button variant="outline" size="sm" onClick={() => navigate('/reports/gst')}>
              GST report
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="h-4 w-4" /> <span className="hidden sm:inline">New Invoice</span><span className="sm:hidden">New</span>
            </Button>
          </div>
        }
      />

      <SalesKpiStrip
        items={[
          { label: 'Invoices', value: String(invoiceKpis.count) },
          { label: 'Billed this month', value: formatCurrency(invoiceKpis.billed, { decimals: true }) },
          { label: 'Collected', value: formatCurrency(invoiceKpis.collected, { decimals: true }) },
          { label: 'Balance due', value: formatCurrency(invoiceKpis.balance, { decimals: true }) },
        ]}
      />

      <Card>
        <CardContent className="space-y-4 p-3 sm:p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2.5">
            <div className="relative w-full sm:w-[260px] sm:shrink-0">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search name, phone, number"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-9"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Select
                options={[
                  { value: '', label: 'Date range' },
                  { value: 'month', label: 'This month' },
                  { value: '30d', label: 'Last 30 days' },
                ]}
                value={dateRange}
                onValueChange={(value) => setDateRange(value as DateRangeFilter)}
                className="w-[calc(50%-4px)] sm:w-[128px]"
              />
              <Select
                options={[
                  { value: '', label: 'Payment' },
                  { value: 'paid', label: 'Paid' },
                  { value: 'partial', label: 'Partial' },
                  { value: 'pending', label: 'Pending' },
                  { value: 'failed', label: 'Failed' },
                  { value: 'refunded', label: 'Refunded' },
                ]}
                value={paymentFilter}
                onValueChange={setPaymentFilter}
                className="w-[calc(50%-4px)] sm:w-[120px]"
              />
              <Select
                options={methodOptions}
                value={methodFilter}
                onValueChange={setMethodFilter}
                className="w-[calc(50%-4px)] sm:w-[112px]"
              />
              <Select
                options={[
                  { value: '', label: 'Source' },
                  { value: 'Shopify', label: 'Shopify' },
                  { value: 'Manual', label: 'Manual' },
                ]}
                value={sourceFilter}
                onValueChange={setSourceFilter}
                className="w-[calc(50%-4px)] sm:w-[112px]"
              />
            </div>
            <div ref={setColumnsHost} className="flex items-center" />
          </div>

          <DataTable
            onRowDoubleClick={openInvoicePage}
            onRowClick={openInvoice}
            columns={columns}
            data={filtered}
            loading={loading}
            columnsPortal={columnsHost}
            headClassName="px-1.5"
            cellClassName="px-1.5"
            emptyMessage="No invoices match your filters"
          />
          <p className="text-[11px] text-muted-foreground">Row actions under ··· print A4 / thermal, email, edit, return, refund or cancel.</p>
        </CardContent>
      </Card>

      <AppDialog
        open={viewInvoice !== null}
        onOpenChange={(open) => { if (!open) setViewInvoice(null) }}
        size="xl"
        className="print-dialog"
        footerClassName="no-print"
        title={viewInvoice?.number}
        description={viewInvoice ? `Linked order ${viewInvoice.shopifyOrder || '—'} · ${formatDate(viewInvoice.date ?? '')}` : ''}
        footer={
          <DialogFooter className="flex-wrap gap-2">
            <Button variant="outline" onClick={() => setViewInvoice(null)}>Close</Button>
            <Button variant="outline" onClick={() => viewInvoice && openEdit(viewInvoice)}>
              <Pencil className="h-4 w-4" /> Edit
            </Button>
            <Button variant="outline" onClick={() => void printViewInvoice()}>
              <Printer className="h-4 w-4" /> Print / PDF
            </Button>
            {/* Extra option beside the standard invoice print: the 80mm
                thermal roll. Same page, both choices available. */}
            <Button
              variant="outline"
              onClick={() => viewInvoice && void printInvoiceThermalReceipt(viewInvoice)}
            >
              <Receipt className="h-4 w-4" /> Thermal (80mm)
            </Button>
            {(() => {
              const inv = viewInvoice
              if (!inv) return null
              const mail = inv.customerEmail || customers.find((c) => c.name === inv.customer)?.email
              if (!mail) return null
              return (
                <Button
                  variant="outline"
                  disabled={emailingId === inv.id}
                  onClick={() => void emailInvoice(inv)}
                >
                  {emailingId === inv.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />} Email Bill
                </Button>
              )
            })()}
            {(() => {
              const inv = viewInvoice
              if (!inv) return null
              const phone = inv.customerPhone || customers.find((c) => c.name === inv.customer)?.phone || ''
              if (!phone) return null
              return (
                <Button
                  variant="outline"
                  onClick={() => {
                    const digits = phone.replace(/\D/g, '')
                    const withCc = digits.length === 10 ? '91' + digits : digits
                    const text = encodeURIComponent(
                      `Invoice ${inv.number}\nCustomer: ${inv.customer}\nAmount: ₹${inv.grandTotal.toLocaleString('en-IN')}\nStatus: ${inv.paymentStatus}\n\n— Opal Line`,
                    )
                    window.open(`https://wa.me/${withCc}?text=${text}`, '_blank')
                  }}
                >
                  <MessageCircle className="h-4 w-4" /> WhatsApp
                </Button>
              )
            })()}
            <Button asChild className="ml-auto">
              <Link to={`/sales/invoices/${viewInvoice?.id ?? ''}`}>
                <Eye className="h-4 w-4" /> Open Full Page
              </Link>
            </Button>
          </DialogFooter>
        }
      >
          {viewInvoice ? (
            <InvoiceViewBody
              invoice={viewInvoice}
              items={invoiceItems}
              payments={viewPayments}
              history={viewHistory}
              sellerGstin={sellerGstin}
              sellerPurity={sellerPurity}
            />
          ) : null}
      </AppDialog>

      <AppDialog
        open={editTarget !== null}
        onOpenChange={(open) => { if (!open) setEditTarget(null) }}
        size="lg"
        isDirty={editTarget !== null && JSON.stringify(editForm) !== editBaseline}
        title={`Edit ${editTarget?.number ?? ''}`}
        description="Update invoice header details. Totals recalculate when discount or GST changes."
        footer={
          <DialogFooter className="flex-wrap gap-2">
            <Button variant="outline" onClick={() => setEditTarget(null)} disabled={editSaving}>Cancel</Button>
            <Button onClick={() => void submitEdit()} disabled={editSaving}>
              {editSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save changes
            </Button>
          </DialogFooter>
        }
      >
        <div className="space-y-3 text-sm">
          {editError ? (
            <div className="rounded-md border border-danger-200 bg-danger-50 px-3 py-2 text-xs text-danger-700">{editError}</div>
          ) : null}
          {editSplit ? (
            <div className="rounded-md border border-warning-200 bg-warning-50 px-3 py-2 text-[11px] leading-relaxed text-warning-700">
              This invoice was fulfilled from <b>multiple stores</b>. Its line items and their stores are not editable here —
              saving updates only the header fields (customer, dates, status, discount, GST) and never alters fulfilment
              records or stock. Store-level item changes go through the API, where every replacement line must name the
              store it draws from.
            </div>
          ) : null}
          <Field label="Customer *">
            <Input value={editForm.customer} onChange={(e) => setEditForm((f) => ({ ...f, customer: e.target.value }))} />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Email"><Input type="email" value={editForm.customerEmail} onChange={(e) => setEditForm((f) => ({ ...f, customerEmail: e.target.value }))} /></Field>
            <Field label="Phone"><Input value={editForm.customerPhone} onChange={(e) => setEditForm((f) => ({ ...f, customerPhone: e.target.value }))} /></Field>
            <Field label="City"><Input value={editForm.customerCity} onChange={(e) => setEditForm((f) => ({ ...f, customerCity: e.target.value }))} /></Field>
            <Field label="State"><Input value={editForm.customerState} onChange={(e) => setEditForm((f) => ({ ...f, customerState: e.target.value }))} /></Field>
            <Field label="PIN code"><Input value={editForm.customerPincode} onChange={(e) => setEditForm((f) => ({ ...f, customerPincode: e.target.value }))} /></Field>
            <Field label="Buyer GSTIN"><Input value={editForm.buyerGstin} onChange={(e) => setEditForm((f) => ({ ...f, buyerGstin: e.target.value }))} placeholder="e.g. 27AAAAA0000A1Z5" /></Field>
          </div>
          <Field label="Address"><Input value={editForm.customerAddress} onChange={(e) => setEditForm((f) => ({ ...f, customerAddress: e.target.value }))} /></Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Invoice date"><Input type="date" value={editForm.date} onChange={(e) => setEditForm((f) => ({ ...f, date: e.target.value }))} /></Field>
            <Field label="Due date"><Input type="date" value={editForm.dueDate} onChange={(e) => setEditForm((f) => ({ ...f, dueDate: e.target.value }))} /></Field>
            <Field label="Invoice status">
              <Select
                options={[
                  { value: 'issued', label: 'Issued' },
                  { value: 'paid', label: 'Paid' },
                  { value: 'overdue', label: 'Overdue' },
                  { value: 'draft', label: 'Draft' },
                  { value: 'cancelled', label: 'Cancelled' },
                  { value: 'refunded', label: 'Refunded' },
                ]}
                value={editForm.status}
                onValueChange={(v) => setEditForm((f) => ({ ...f, status: v }))}
              />
            </Field>
            <Field label="Payment status">
              <Select
                options={[
                  { value: 'pending', label: 'Pending' },
                  { value: 'partial', label: 'Partial' },
                  { value: 'paid', label: 'Paid' },
                  { value: 'failed', label: 'Failed' },
                  { value: 'refunded', label: 'Refunded' },
                ]}
                value={editForm.paymentStatus}
                onValueChange={(v) => setEditForm((f) => ({ ...f, paymentStatus: v }))}
              />
            </Field>
            <Field label="Payment method"><Input value={editForm.paymentMethod} onChange={(e) => setEditForm((f) => ({ ...f, paymentMethod: e.target.value }))} placeholder="Cash / UPI / Card" /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Discount (₹)"><Input type="number" min={0} value={editForm.discount} onChange={(e) => setEditForm((f) => ({ ...f, discount: e.target.value }))} /></Field>
              <Field label="GST (%)"><Input type="number" min={0} step="0.01" value={editForm.gst} onChange={(e) => setEditForm((f) => ({ ...f, gst: e.target.value }))} /></Field>
            </div>
          </div>
        </div>
      </AppDialog>

      <InvoiceReturnDialog
        invoice={returnTarget}
        open={returnTarget !== null}
        onOpenChange={(o) => { if (!o) setReturnTarget(null) }}
        onProcessed={onReturnProcessed}
      />

      <ManualInvoiceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(inv) => {
          setInvoices((prev) => [inv, ...prev])
          setViewInvoice(inv)
          // `POST /db/invoices` answers with the row, not its lines — fetch the
          // hydrated invoice so the post-create dialog shows every line item
          // right away, and so both print buttons build from real items.
          dbApi.getInvoiceById(inv.id)
            .then((full) => {
              if (!full?.items?.length) return
              setViewInvoice((cur) => (cur?.id === inv.id ? full : cur))
              setInvoiceItems(full.items)
            })
            .catch(() => {})
        }}
      />
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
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

function moneyOrDash(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? '—' : formatCurrency(value, { decimals: true })
}

function InvoiceViewBody({
  invoice,
  items,
  payments,
  history,
  sellerGstin,
  sellerPurity,
}: {
  invoice: Invoice
  items: InvoiceItem[]
  payments: Payment[]
  history: ActivityLogEntry[]
  sellerGstin: string | null
  sellerPurity: number
}) {
  const tax = invoiceTaxSplit(invoice, sellerGstin)
  const paid = invoicePaidAmount(invoice)
  const paymentDate = invoicePaymentDate(invoice.number, payments)
  const gstin = invoiceBuyerGstin(invoice)
  return (
    <div className="space-y-4 text-sm">
      <div className="space-y-0.5">
        <DetailRow label="Customer" value={invoice.customer || '—'} />
        {invoice.customerEmail ? <DetailRow label="Email" value={invoice.customerEmail} /> : null}
        {invoice.customerPhone ? <DetailRow label="Phone" value={invoice.customerPhone} /> : null}
        {invoice.customerAddress ? <DetailRow label="Address" value={invoice.customerAddress} /> : null}
        {[invoice.customerCity, invoice.customerState, invoice.customerPincode].some(Boolean) ? (
          <DetailRow label="City / State / PIN" value={[invoice.customerCity, invoice.customerState, invoice.customerPincode].filter(Boolean).join(', ')} />
        ) : null}
        <DetailRow label="Customer GSTIN" value={gstin || '—'} />
        <DetailRow label="Billed by" value={invoice.salesperson?.trim() || '—'} />
        <DetailRow label="Source" value={invoiceViewSource(invoice)} />
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="font-medium text-foreground">Line items</span>
          <span className="text-[11px] text-muted-foreground">{items.length} product(s) from the invoice snapshot</span>
        </div>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full min-w-[920px] text-left text-xs">
            <thead className="bg-muted/40 text-[10.5px] uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-2 py-2 font-semibold">Product</th>
                <th className="px-2 py-2 font-semibold">SKU</th>
                <th className="px-2 py-2 font-semibold">HSN</th>
                <th className="px-2 py-2 font-semibold">Purity / HUID</th>
                <th className="px-2 py-2 text-right font-semibold">Gross wt</th>
                <th className="px-2 py-2 text-right font-semibold">Net wt</th>
                <th className="px-2 py-2 text-right font-semibold">Silver rate</th>
                <th className="px-2 py-2 text-right font-semibold">Making</th>
                <th className="px-2 py-2 text-right font-semibold">Stone</th>
                <th className="px-2 py-2 text-right font-semibold">Discount</th>
                <th className="px-2 py-2 text-right font-semibold">Amount</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-2 py-4 text-center text-muted-foreground">No line items stored on this invoice.</td>
                </tr>
              ) : items.map((item, index) => {
                const making = invoiceLineMaking(item)
                const purity = sellerPurity > 0 ? sellerPurity : 92.5
                const purityText = String(purity <= 100 ? Math.round(purity * 10) : Math.round(purity))
                return (
                  <tr key={item.sku + String(index)} className="border-t border-border/60">
                    <td className="px-2 py-2">
                      <p className="font-medium text-foreground">{item.product || '—'}</p>
                      <p className="text-[10.5px] text-muted-foreground">Qty {item.qty || 0}{item.huid ? ` · HUID ${item.huid}` : ''}</p>
                    </td>
                    <td className="px-2 py-2 font-mono text-muted-foreground">{item.sku || '—'}</td>
                    <td className="px-2 py-2 text-muted-foreground">{item.hsn || '—'}</td>
                    <td className="px-2 py-2 text-muted-foreground">
                      {purityText}
                      {item.huid ? <span className="block text-[10.5px]">HUID {item.huid}</span> : null}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">—</td>
                    <td className="px-2 py-2 text-right tabular-nums">{formatWeight(item.weight, { decimals: 3 })}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{Number(item.silverRate) > 0 ? formatCurrency(item.silverRate, { decimals: true }) : '—'}</td>
                    <td className="px-2 py-2 text-right tabular-nums">
                      {Number(item.makingCharge) > 0 ? `${formatCurrency(item.makingCharge, { decimals: true })}/g` : '—'}
                      {making != null ? <span className="block text-[10.5px] text-muted-foreground">{formatCurrency(making, { decimals: true })}</span> : null}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">—</td>
                    <td className="px-2 py-2 text-right tabular-nums">{Number(item.discount) > 0 ? formatCurrency(Number(item.discount), { decimals: true }) : '—'}</td>
                    <td className="px-2 py-2 text-right font-medium tabular-nums">{formatCurrency(item.amount, { decimals: true })}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="space-y-0.5">
        <DetailRow label="Subtotal" value={formatCurrency(invoice.subtotal, { decimals: true })} />
        <DetailRow label="Discount" value={Number(invoice.discount) > 0 ? `− ${formatCurrency(invoice.discount, { decimals: true })}` : '—'} />
        {tax.kind === 'igst' ? (
          <DetailRow label={`IGST (${tax.rate}%)`} value={formatCurrency(tax.igst, { decimals: true })} />
        ) : (
          <>
            <DetailRow label={`CGST (${tax.rate / 2}%)`} value={formatCurrency(tax.cgst, { decimals: true })} />
            <DetailRow label={`SGST (${tax.rate / 2}%)`} value={formatCurrency(tax.sgst, { decimals: true })} />
          </>
        )}
        <DetailRow label="Grand Total" value={formatCurrency(invoice.grandTotal, { decimals: true })} />
        <DetailRow label="Paid amount" value={moneyOrDash(paid)} />
        <DetailRow label="Balance" value={formatCurrency(invoiceViewBalance(invoice), { decimals: true })} />
        <DetailRow label="Payment date" value={paymentDate ? formatDateTime(paymentDate) : '—'} />
        <DetailRow label="Payment Method" value={invoice.paymentMethod || '—'} />
        <DetailRow label="Payment Status" value={paymentBadge[invoice.paymentStatus]?.label ?? invoice.paymentStatus} />
        <DetailRow label="Invoice Status" value={statusBadge[invoice.status]?.label ?? invoice.status} />
      </div>

      <div>
        <p className="mb-1.5 font-medium text-foreground">History</p>
        {history.length === 0 ? (
          <p className="text-xs text-muted-foreground">No activity log rows name this invoice.</p>
        ) : (
          <ul className="space-y-1.5">
            {history.map((row) => (
              <li key={row.id} className="rounded-md border border-border/60 px-2.5 py-1.5 text-xs">
                <p className="font-medium text-foreground">{row.action} · {row.user || '—'}</p>
                <p className="text-muted-foreground">{formatDateTime(row.timestamp)}{row.details ? ` · ${row.details}` : ''}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
