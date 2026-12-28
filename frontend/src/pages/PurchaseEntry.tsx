import { toast } from '@/components/ui/confirm'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import {
  Loader2,
  Plus,
  Printer,
  Save,
  ScanLine,
  ShoppingCart,
  Trash2,
  X,
} from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { AppDialog } from '@/components/ui/app-dialog'
import { DialogFooter } from '@/components/ui/dialog'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Select } from '@/components/ui/select'
import { SupplierDialog, type SupplierFormPayload } from '@/components/supplier-dialog'
import { dbApi } from '@/lib/api'
import { exportCsv } from '@/lib/export'
import { formatCurrency, formatDate, todayIST } from '@/lib/format'
import { printHtmlToPrinter } from '@/lib/printTemplate'
import { lineTotalWeight, pickPurchaseLine } from '@/lib/purchaseLines'
import {
  buildPurchaseInvoicePayload,
  buildPurchaseReturnPayload,
  filterPurchaseReport,
  firstPurchaseQtyError,
  halvesOfGst,
  isPurchaseLineFilled,
  purchaseQtyFeedback,
  purchaseDocumentHtml,
  purchaseEntryLineCost,
  purchaseEntryLineTax,
  purchaseEntryTotals,
  purchaseIsIntraState,
  suggestDocumentNumber,
  suggestPurchaseBillNumber,
  type PurchaseBillStatus,
  type PurchaseEntryLine,
} from '@/lib/purchaseEntry'
import { flattenPurchasableItems, purchasableItemOptions, resolveSellableByCode, type SellableItem } from '@/lib/sellableItems'
import { cn } from '@/lib/utils'
import type { Product, PurchaseInvoice, PurchaseReturn, Supplier } from '@/types'

type PaymentMode = 'cash' | 'card' | 'upi' | 'bank'

interface EntryHeader {
  supplier: string
  mobile: string
  gstin: string
  address: string
  date: string
  number: string
  invoiceNumber: string
  billType: string
  notes: string
  payment: PaymentMode
  status: PurchaseBillStatus | ''
  paidAmount: string
  cardNumber: string
  upiTxnId: string
  bankAccount: string
  bankIfsc: string
}

interface ReturnHeader {
  supplier: string
  number: string
  date: string
  invoiceId: string
  reason: string
}

interface DraftLine extends PurchaseEntryLine {
  key: string
  selected: boolean
  /** Typed on this bill only. It is not saved as a catalogue product. */
  manual: boolean
  /** Catalogue grams per piece, so changing qty rescales the line total. */
  perPieceWeight: string
}

const PAYMENTS: Array<{ value: PaymentMode; label: string }> = [
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
  { value: 'upi', label: 'UPI' },
  { value: 'bank', label: 'Bank' },
]

const BILL_TYPES = [
  { value: 'Standard', label: 'Standard' },
  { value: 'Credit', label: 'Credit' },
  { value: 'Job work', label: 'Job work' },
]

const STATUS_BADGE: Record<string, { label: string; variant: 'success' | 'warning' | 'info' | 'muted' }> = {
  paid: { label: 'Paid', variant: 'success' },
  partial: { label: 'Partial', variant: 'info' },
  pending: { label: 'Pending', variant: 'warning' },
  cancelled: { label: 'Cancelled', variant: 'muted' },
  received: { label: 'Received', variant: 'success' },
  approved: { label: 'Approved', variant: 'info' },
  rejected: { label: 'Rejected', variant: 'muted' },
}

const BILL_STATUSES: Array<{ value: PurchaseBillStatus; label: string }> = [
  { value: 'pending', label: 'Pending' },
  { value: 'partial', label: 'Partial' },
  { value: 'paid', label: 'Paid' },
]

function monthStart(): string {
  const today = todayIST()
  return today ? `${today.slice(0, 8)}01` : ''
}

function money(value: number): string {
  return formatCurrency(value, { decimals: true })
}

function grams(value: number): string {
  return `${value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} g`
}

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function blankLine(): Omit<DraftLine, 'key' | 'selected' | 'manual'> {
  return {
    product: '',
    sku: '',
    productId: null,
    variantId: null,
    pricingType: '',
    price: '',
    qty: '1',
    weight: '',
    rate: '',
    perPieceWeight: '',
    cgstPercent: '0',
    sgstPercent: '0',
  }
}

function emptyDraft(manual = false): DraftLine {
  return { key: crypto.randomUUID(), selected: false, manual, ...blankLine() }
}

function filledFromItem(item: SellableItem, products: Product[]): Omit<DraftLine, 'key' | 'selected' | 'manual'> {
  const picked = pickPurchaseLine([item], item.sku)
  const pricingType = picked?.pricingType ?? item.pricingType
  const product = products.find((row) => row.id === item.productId)
  const gst = halvesOfGst(Number(product?.gst ?? 0))
  const perPiece = pricingType === 'piece_rate' ? '' : (picked?.weight ?? '')
  const qty = '1'
  return {
    product: picked?.product ?? item.productName,
    sku: item.sku,
    productId: item.productId,
    variantId: item.variantId,
    pricingType,
    price: pricingType === 'piece_rate' ? String(item.fixedPieceRate ?? item.price ?? '') : '',
    qty,
    weight: perPiece ? lineTotalWeight(perPiece, qty) : '',
    rate: '',
    perPieceWeight: perPiece,
    cgstPercent: gst.cgstPercent,
    sgstPercent: gst.sgstPercent,
  }
}

function blankEntry(number: string): EntryHeader {
  return {
    supplier: '',
    mobile: '',
    gstin: '',
    address: '',
    date: todayIST(),
    number,
    invoiceNumber: '',
    billType: 'Standard',
    notes: '',
    payment: 'cash',
    status: '',
    paidAmount: '',
    cardNumber: '',
    upiTxnId: '',
    bankAccount: '',
    bankIfsc: '',
  }
}

function nextPurchaseBill(numbers: string[], date: string): string {
  return suggestPurchaseBillNumber(numbers, date || todayIST())
}

function paymentCapture(entry: EntryHeader): { ok: true; paymentMethod: string; paymentDetail: string | null; paymentIfsc: string | null } | { ok: false; error: string } {
  if (entry.payment === 'cash') return { ok: true, paymentMethod: 'Cash', paymentDetail: null, paymentIfsc: null }
  if (entry.payment === 'card') {
    const card = entry.cardNumber.replace(/\s/g, '')
    if (!/^\d{12,19}$/.test(card)) return { ok: false, error: 'Enter the card number' }
    return { ok: true, paymentMethod: 'Card', paymentDetail: card, paymentIfsc: null }
  }
  if (entry.payment === 'upi') {
    const txn = entry.upiTxnId.trim()
    if (!txn) return { ok: false, error: 'Enter the UPI transaction ID' }
    return { ok: true, paymentMethod: 'UPI', paymentDetail: txn.slice(0, 64), paymentIfsc: null }
  }
  const account = entry.bankAccount.replace(/\s/g, '')
  const ifsc = entry.bankIfsc.trim().toUpperCase()
  if (!/^\d{6,18}$/.test(account)) return { ok: false, error: 'Enter the bank account number' }
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return { ok: false, error: 'Enter a valid IFSC code' }
  return { ok: true, paymentMethod: 'Bank', paymentDetail: account, paymentIfsc: ifsc }
}

function blankReturn(number: string): ReturnHeader {
  return { supplier: '', number, date: todayIST(), invoiceId: '', reason: '' }
}

function placeScan(lines: DraftLine[], item: SellableItem, products: Product[]): DraftLine[] {
  const blank = lines.findIndex((line) => !isPurchaseLineFilled(line))
  const key = blank >= 0 ? lines[blank].key : crypto.randomUUID()
  const next = { key, selected: false, ...filledFromItem(item, products), manual: false }
  if (blank >= 0) return lines.map((line, index) => (index === blank ? next : line))
  return [...lines, next]
}

export default function PurchaseEntryPage() {
  const { pathname } = useLocation()
  const panel = pathname === '/purchase/report' ? 'report' : pathname === '/purchase/return' ? 'return' : 'entry'
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [invoices, setInvoices] = useState<PurchaseInvoice[]>([])
  const [returns, setReturns] = useState<PurchaseReturn[]>([])
  const [businessGstin, setBusinessGstin] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  const [entry, setEntry] = useState<EntryHeader>(() => blankEntry(''))
  const [lines, setLines] = useState<DraftLine[]>(() => [emptyDraft()])
  const [scanCode, setScanCode] = useState('')
  const [entryError, setEntryError] = useState('')
  const [saving, setSaving] = useState(false)

  const [returnHeader, setReturnHeader] = useState<ReturnHeader>(() => blankReturn(''))
  const [returnLines, setReturnLines] = useState<DraftLine[]>(() => [emptyDraft()])
  const [returnScan, setReturnScan] = useState('')
  const [returnError, setReturnError] = useState('')
  const [returnSaving, setReturnSaving] = useState(false)

  const [filters, setFilters] = useState(() => ({ from: monthStart(), to: todayIST(), supplier: '', bill: '' }))
  const [applied, setApplied] = useState(() => ({ from: monthStart(), to: todayIST(), supplier: '', bill: '' }))
  const [viewReturn, setViewReturn] = useState<PurchaseReturn | null>(null)
  const [returnDetailError, setReturnDetailError] = useState('')
  const [returnDetailLoading, setReturnDetailLoading] = useState(false)
  const [reportError, setReportError] = useState('')

  const [supplierOpen, setSupplierOpen] = useState(false)
  const [supplierSaving, setSupplierSaving] = useState(false)
  const [supplierError, setSupplierError] = useState('')

  const refresh = useCallback(async (initial: boolean) => {
    if (initial) setLoading(true)
    try {
      const [nextSuppliers, nextProducts, nextInvoices, nextReturns, settings] = await Promise.all([
        dbApi.getSuppliers(),
        dbApi.getProducts(),
        dbApi.getPurchaseInvoices(),
        dbApi.getPurchaseReturns(),
        dbApi.getSettings(),
      ])
      setSuppliers(nextSuppliers)
      setProducts(nextProducts)
      setInvoices(nextInvoices)
      setReturns(nextReturns)
      setBusinessGstin(settings?.gstin ?? '')
      setLoadError('')
    } catch (err) {
      setLoadError(messageOf(err, 'Could not load purchase data'))
    } finally {
      if (initial) setLoading(false)
    }
  }, [])

  useEffect(() => {
    queueMicrotask(() => {
      void refresh(true)
    })
  }, [refresh])

  // The report reads the same invoice list. Reload it when this page opens so a
  // bill deleted on Purchase Invoice is gone from the report and its totals.
  useEffect(() => {
    if (panel !== 'report') return
    queueMicrotask(() => {
      void refresh(false)
    })
  }, [panel, refresh])

  useEffect(() => {
    if (loading) return
    const bill = nextPurchaseBill(invoices.map((row) => row.number), todayIST())
    const ret = suggestDocumentNumber('PR', returns.map((row) => row.number))
    queueMicrotask(() => {
      setEntry((header) => (header.number ? header : blankEntry(bill)))
      setReturnHeader((header) => (header.number ? header : blankReturn(ret)))
    })
  }, [loading, invoices, returns])

  const sellables = useMemo(() => flattenPurchasableItems(products), [products])
  const entryQtyFeedback = useMemo(() => purchaseQtyFeedback(lines, sellables), [lines, sellables])
  const returnQtyFeedback = useMemo(() => purchaseQtyFeedback(returnLines, sellables), [returnLines, sellables])
  const productOptions = useMemo(() => purchasableItemOptions(sellables), [sellables])
  const supplierOptions = useMemo(
    () => suppliers.map((supplier) => ({
      value: supplier.name,
      label: supplier.name,
      keywords: `${supplier.phone} ${supplier.gstin ?? ''} ${supplier.city}`,
    })),
    [suppliers],
  )

  const intra = purchaseIsIntraState(entry.gstin, businessGstin)
  const totals = useMemo(() => purchaseEntryTotals(lines, sellables, intra), [lines, sellables, intra])
  const returnAmount = useMemo(
    () => returnLines.filter(isPurchaseLineFilled).reduce((sum, line) => sum + purchaseEntryLineCost(line, sellables), 0),
    [returnLines, sellables],
  )
  const returnCount = returnLines.filter(isPurchaseLineFilled).reduce((sum, line) => sum + Math.max(1, Math.floor(Number(line.qty) || 1)), 0)

  const reportRows = useMemo(
    () => filterPurchaseReport(
      invoices.map((invoice) => ({
        id: invoice.id,
        date: invoice.date,
        number: invoice.number,
        supplier: invoice.supplier ?? '',
        total: Number(invoice.total) || 0,
        status: invoice.status,
      })),
      applied,
    ),
    [invoices, applied],
  )

  const patchLines = (index: number, patch: Partial<DraftLine>, target: 'entry' | 'return') => {
    const update = (current: DraftLine[]) => current.map((line, lineIndex) => {
      if (lineIndex !== index) return line
      const next = { ...line, ...patch }
      if (next.perPieceWeight && next.pricingType !== 'piece_rate' && (patch.qty !== undefined || patch.perPieceWeight !== undefined)) {
        next.weight = lineTotalWeight(next.perPieceWeight, next.qty)
      }
      return next
    })
    if (target === 'entry') setLines(update)
    else setReturnLines(update)
  }

  const scan = (target: 'entry' | 'return') => {
    const code = (target === 'entry' ? scanCode : returnScan).trim()
    const setError = target === 'entry' ? setEntryError : setReturnError
    if (!code) {
      setError('Enter a SKU to scan')
      return
    }
    const item = resolveSellableByCode(sellables, code)
    if (!item) {
      setError(`No product matches ${code}. Labels carry the SKU.`)
      return
    }
    const apply = (current: DraftLine[]) => placeScan(current, item, products)
    if (target === 'entry') {
      setLines(apply)
      setScanCode('')
    } else {
      setReturnLines(apply)
      setReturnScan('')
    }
    setError('')
  }

  const removeSelected = (target: 'entry' | 'return') => {
    const current = target === 'entry' ? lines : returnLines
    const setCurrent = target === 'entry' ? setLines : setReturnLines
    const setError = target === 'entry' ? setEntryError : setReturnError
    if (!current.some((line) => line.selected)) {
      setError('Select a line to remove')
      return
    }
    setError('')
    const next = current.filter((line) => !line.selected)
    setCurrent(next.length > 0 ? next : [emptyDraft()])
  }

  const chooseSupplier = (name: string) => {
    const supplier = suppliers.find((row) => row.name === name)
    setEntry((header) => ({
      ...header,
      supplier: name,
      mobile: supplier?.phone ?? '',
      gstin: supplier?.gstin ?? '',
      address: supplier?.address ?? '',
    }))
  }

  const submitSupplier = async (payload: SupplierFormPayload) => {
    setSupplierSaving(true)
    setSupplierError('')
    try {
      const created = await dbApi.create<Supplier>('suppliers', {
        name: payload.name.trim(),
        contact: payload.contact.trim() || null,
        phone: payload.phone.trim() || null,
        alternatePhone: payload.alternatePhone.trim() || null,
        email: payload.email.trim() || null,
        gstin: payload.gstin.trim().toUpperCase() || null,
        city: payload.city.trim() || null,
        address: payload.address.trim() || null,
        status: payload.status || 'active',
        outstanding: 0,
      })
      setSuppliers((current) => [...current, created].sort((a, b) => a.name.localeCompare(b.name)))
      setEntry((header) => ({
        ...header,
        supplier: created.name,
        mobile: created.phone ?? '',
        gstin: created.gstin ?? '',
        address: created.address ?? '',
      }))
      setSupplierOpen(false)
      toast.success('Supplier added')
    } catch (err) {
      setSupplierError(messageOf(err, 'Could not add the supplier'))
    } finally {
      setSupplierSaving(false)
    }
  }

  const entryHtml = () => {
    const usable = lines.filter(isPurchaseLineFilled)
    return purchaseDocumentHtml({
      title: `Purchase ${entry.number || 'entry'}`,
      meta: [
        { label: 'Supplier', value: entry.supplier },
        { label: 'Mobile', value: entry.mobile },
        { label: 'GSTIN', value: entry.gstin },
        { label: 'Address', value: entry.address },
        { label: 'Date', value: formatDate(entry.date) },
        { label: 'Bill no', value: entry.number },
        { label: 'Invoice no', value: entry.invoiceNumber },
        { label: 'Bill type', value: entry.billType },
        { label: 'Payment status', value: BILL_STATUSES.find((row) => row.value === entry.status)?.label ?? '' },
        { label: 'Payment', value: PAYMENTS.find((row) => row.value === entry.payment)?.label ?? entry.payment },
        ...(entry.payment === 'card' ? [{ label: 'Card no', value: entry.cardNumber }] : []),
        ...(entry.payment === 'upi' ? [{ label: 'UPI transaction ID', value: entry.upiTxnId }] : []),
        ...(entry.payment === 'bank' ? [{ label: 'Bank account', value: entry.bankAccount }, { label: 'IFSC', value: entry.bankIfsc }] : []),
        { label: 'Notes', value: entry.notes },
        { label: 'On file', value: 'Bill number, supplier, GSTIN, date, payment status, and lines. Stock is updated on save.' },
      ],
      columns: ['Product', 'SKU', 'Qty', 'Weight', 'Rate', 'GST %', 'Amount'],
      rows: usable.map((line) => {
        const cost = purchaseEntryLineCost(line, sellables)
        const tax = purchaseEntryLineTax(cost, line.cgstPercent, line.sgstPercent)
        const gst = `${line.cgstPercent || '0'} + ${line.sgstPercent || '0'}`
        return [line.product, line.sku, line.qty, line.weight, line.rate || line.price, gst, money(cost + tax)]
      }),
      totals: [
        { label: 'Items', value: String(totals.items) },
        { label: 'Weight', value: grams(totals.weight) },
        { label: 'Value', value: money(totals.value) },
        { label: 'CGST', value: money(totals.cgst) },
        { label: 'SGST', value: money(totals.sgst) },
        { label: 'IGST', value: money(totals.igst) },
        { label: 'Grand total', value: money(totals.grandTotal) },
      ],
    })
  }

  const saveEntry = async (andPrint: boolean) => {
    if (!entry.status) {
      setEntryError('Select a payment status')
      return
    }
    const payment = paymentCapture(entry)
    if (!payment.ok) {
      setEntryError(payment.error)
      return
    }
    const qtyError = firstPurchaseQtyError(purchaseQtyFeedback(lines, sellables))
    if (qtyError) {
      setEntryError(qtyError)
      return
    }
    const built = buildPurchaseInvoicePayload({
      number: entry.number,
      supplier: entry.supplier,
      date: entry.date,
      supplierGstin: entry.gstin,
      status: entry.status,
      paidAmount: entry.paidAmount,
      paymentMethod: payment.paymentMethod,
      paymentDetail: payment.paymentDetail,
      paymentIfsc: payment.paymentIfsc,
      invoiceNumber: entry.invoiceNumber,
      lines,
      sellables,
    })
    if (!built.ok) {
      setEntryError(built.error)
      return
    }
    const html = entryHtml()
    setSaving(true)
    setEntryError('')
    try {
      const res = await dbApi.createPurchaseInvoice(built.payload)
      toast.success(`${built.payload.number} recorded. Stock added for ${res.stockedSkus} SKU(s).`)
      if (andPrint) {
        try {
          await printHtmlToPrinter(html, built.payload.number, 'dialog')
        } catch (err) {
          toast.error(messageOf(err, 'Saved, but the print dialog did not open'))
        }
      }
      setEntry(blankEntry(nextPurchaseBill([...invoices.map((row) => row.number), built.payload.number], entry.date)))
      setLines([emptyDraft()])
      setScanCode('')
      await refresh(false)
    } catch (err) {
      setEntryError(messageOf(err, 'Could not save the purchase'))
    } finally {
      setSaving(false)
    }
  }

  const returnHtml = () => {
    const usable = returnLines.filter(isPurchaseLineFilled)
    return purchaseDocumentHtml({
      title: `Purchase return ${returnHeader.number || ''}`.trim(),
      meta: [
        { label: 'Supplier', value: returnHeader.supplier },
        { label: 'Return no', value: returnHeader.number },
        { label: 'Date', value: formatDate(returnHeader.date) },
        { label: 'Purchase', value: invoices.find((row) => row.id === returnHeader.invoiceId)?.number ?? '' },
        { label: 'Reason (print only)', value: returnHeader.reason },
        { label: 'Stock', value: 'Saving marks the return received and takes these quantities out of stock.' },
      ],
      columns: ['Product', 'SKU', 'Qty', 'Weight', 'Rate', 'Amount'],
      rows: usable.map((line) => [
        line.product,
        line.sku,
        line.qty,
        line.weight,
        line.rate || line.price,
        money(purchaseEntryLineCost(line, sellables)),
      ]),
      totals: [
        { label: 'Items', value: String(returnCount) },
        { label: 'Amount', value: money(returnAmount) },
      ],
    })
  }

  const printReturn = async () => {
    const built = buildPurchaseReturnPayload({
      number: returnHeader.number,
      supplier: returnHeader.supplier,
      date: returnHeader.date,
      invoiceId: returnHeader.invoiceId,
      lines: returnLines,
      sellables,
    })
    if (!built.ok) {
      setReturnError(built.error)
      return
    }
    const qtyError = firstPurchaseQtyError(purchaseQtyFeedback(returnLines, sellables))
    if (qtyError) {
      setReturnError(qtyError)
      return
    }
    setReturnError('')
    try {
      await printHtmlToPrinter(returnHtml(), built.payload.number, 'dialog')
    } catch (err) {
      setReturnError(messageOf(err, 'The print dialog did not open'))
    }
  }

  const saveReturn = async () => {
    const built = buildPurchaseReturnPayload({
      number: returnHeader.number,
      supplier: returnHeader.supplier,
      date: returnHeader.date,
      invoiceId: returnHeader.invoiceId,
      lines: returnLines,
      sellables,
    })
    if (!built.ok) {
      setReturnError(built.error)
      return
    }
    const qtyError = firstPurchaseQtyError(purchaseQtyFeedback(returnLines, sellables))
    if (qtyError) {
      setReturnError(qtyError)
      return
    }
    setReturnSaving(true)
    setReturnError('')
    try {
      const res = await dbApi.createPurchaseReturn(built.payload)
      toast.success(`${res.number} received. ${res.reversedSkus} SKU(s) taken out of stock.`)
      setReturnHeader(blankReturn(suggestDocumentNumber('PR', [...returns.map((row) => row.number), built.payload.number])))
      setReturnLines([emptyDraft()])
      setReturnScan('')
      await refresh(false)
    } catch (err) {
      setReturnError(messageOf(err, 'Could not save the return'))
    } finally {
      setReturnSaving(false)
    }
  }

  const openSavedReturn = async (row: PurchaseReturn) => {
    setViewReturn(row)
    setReturnDetailError('')
    if (row.lines && row.lines.length > 0) return
    setReturnDetailLoading(true)
    try {
      const detailed = await dbApi.getPurchaseReturnsWithLines()
      const match = detailed.find((item) => item.id === row.id)
      setViewReturn(match ?? row)
      if (!match) setReturnDetailError('Line items for this return could not be loaded')
    } catch (err) {
      setReturnDetailError(messageOf(err, 'Could not load this return'))
    } finally {
      setReturnDetailLoading(false)
    }
  }

  const reportHtml = () => purchaseDocumentHtml({
    title: 'Purchase report',
    meta: [
      { label: 'From', value: formatDate(applied.from) },
      { label: 'To', value: formatDate(applied.to) },
      { label: 'Supplier', value: applied.supplier || 'All suppliers' },
    ],
    columns: ['Date', 'Bill no', 'Supplier', 'Amount', 'Status'],
    rows: reportRows.map((row) => [
      formatDate(row.date),
      row.number,
      row.supplier,
      money(row.total),
      STATUS_BADGE[row.status]?.label ?? row.status,
    ]),
    totals: [
      { label: 'Bills', value: String(reportRows.length) },
      { label: 'Amount', value: money(reportRows.reduce((sum, row) => sum + row.total, 0)) },
    ],
  })

  const printReport = async (mode: 'dialog' | 'pdf') => {
    if (reportRows.length === 0) {
      setReportError('Nothing matches this report')
      return
    }
    setReportError('')
    try {
      await printHtmlToPrinter(reportHtml(), 'Purchase report', mode)
    } catch (err) {
      setReportError(messageOf(err, 'The print dialog did not open'))
    }
  }

  const exportReport = () => {
    if (reportRows.length === 0) {
      setReportError('Nothing matches this report')
      return
    }
    setReportError('')
    exportCsv('purchase-report.csv', reportRows.map((row) => ({
      Date: formatDate(row.date),
      'Bill No': row.number,
      Supplier: row.supplier,
      Amount: row.total,
      Status: STATUS_BADGE[row.status]?.label ?? row.status,
    })))
  }

  const invoiceOptions = invoices
    .filter((invoice) => !returnHeader.supplier || invoice.supplier === returnHeader.supplier)
    .map((invoice) => ({ value: invoice.id, label: invoice.number, keywords: invoice.supplier ?? '' }))

  return (
    <div className={cn('mx-auto w-full max-w-[1600px] px-5 py-5 sm:py-6 lg:px-7', panel === 'entry' ? 'flex h-full min-h-0 flex-col gap-5' : 'space-y-5')}>
      <PageHeader
        title="Purchase"
        subtitle="Supplier bills, orders, returns and reports for silver stock."
        icon={<ShoppingCart className="h-6 w-6" />}
      />

      {loadError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>{loadError}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh(true)}>Retry</Button>
        </div>
      ) : null}

      {panel === 'entry' ? (
          <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <CardContent className="flex min-h-0 flex-1 flex-col p-0">
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
              <div className="grid items-start gap-3 md:grid-cols-12">
                <div className="grid gap-3 md:col-span-9 md:grid-cols-9">
                <div className="space-y-1 md:col-span-3">
                  <Label>Supplier name <span className="text-red-600">*</span></Label>
                  <div className="flex gap-2">
                    <div className="min-w-0 flex-1">
                      <SearchableSelect
                        options={supplierOptions}
                        value={entry.supplier}
                        onValueChange={chooseSupplier}
                        placeholder="Select supplier"
                        searchPlaceholder="Search suppliers"
                      />
                    </div>
                    <Button type="button" size="icon" variant="outline" aria-label="Add supplier" onClick={() => { setSupplierError(''); setSupplierOpen(true) }}>
                      <Plus className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
                  <Field label="Mobile no" className="md:col-span-2">
                  <Input value={entry.mobile} readOnly placeholder="From the supplier" />
                </Field>
                <Field label="GSTIN" className="md:col-span-2">
                  <Input value={entry.gstin} onChange={(event) => setEntry((header) => ({ ...header, gstin: event.target.value.toUpperCase() }))} placeholder="Supplier GSTIN" />
                </Field>
                <Field label={<>Purchase date <span className="text-red-600">*</span></>} className="md:col-span-2">
                  <Input
                    type="date"
                    value={entry.date}
                    onChange={(event) => {
                      const date = event.target.value
                      setEntry((header) => {
                        const previous = nextPurchaseBill(invoices.map((row) => row.number), header.date)
                        const next = nextPurchaseBill(invoices.map((row) => row.number), date)
                        return { ...header, date, number: !header.number || header.number === previous ? next : header.number }
                      })
                    }}
                  />
                </Field>
                <Field label="Address" className="md:col-span-3">
                  <Textarea value={entry.address} readOnly rows={2} placeholder="From the supplier" />
                </Field>
                <Field label="Invoice no" className="md:col-span-2">
                  <Input
                    value={entry.invoiceNumber}
                    aria-label="Invoice no"
                    placeholder="Supplier invoice no"
                    onChange={(event) => setEntry((header) => ({ ...header, invoiceNumber: event.target.value }))}
                  />
                </Field>
                <Field label="Bill type" className="md:col-span-2">
                  <SearchableSelect
                    value={entry.billType}
                    options={BILL_TYPES}
                    onValueChange={(value) => setEntry((header) => ({ ...header, billType: value }))}
                    placeholder="Standard"
                    searchPlaceholder="Search bill type"
                    emptyText="No bill type found"
                  />
                </Field>
                <Field label="Payment status" className="md:col-span-2">
                  <Select
                    aria-label="Payment status"
                    value={entry.status}
                    options={BILL_STATUSES}
                    placeholder="Select"
                    onValueChange={(value) => setEntry((header) => ({
                      ...header,
                      status: value as PurchaseBillStatus,
                      paidAmount: value === 'partial' ? header.paidAmount : '',
                    }))}
                  />
                </Field>
                </div>
                <div className="grid content-start gap-3 md:col-span-3">
                  <Field label={<>Bill no <span className="text-red-600">*</span></>}>
                    <Input value={entry.number} readOnly aria-label="Bill no" />
                  </Field>
                  <div className="space-y-2">
                    <Label>Payment method</Label>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {PAYMENTS.map((mode) => (
                      <label key={mode.value} className="inline-flex items-center gap-1.5 text-sm">
                        <input
                          type="radio"
                          name="purchase-payment"
                          className="accent-primary"
                          checked={entry.payment === mode.value}
                          onChange={() => setEntry((header) => ({ ...header, payment: mode.value }))}
                        />
                        {mode.label}
                      </label>
                    ))}
                  </div>
                </div>
                {entry.payment === 'card' ? (
                  <Field label="Card number">
                    <Input
                      value={entry.cardNumber}
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder="Enter card number"
                      aria-label="Card number"
                      onChange={(event) => setEntry((header) => ({ ...header, cardNumber: event.target.value }))}
                    />
                  </Field>
                ) : null}
                {entry.payment === 'upi' ? (
                  <Field label="UPI transaction ID">
                    <Input
                      value={entry.upiTxnId}
                      autoComplete="off"
                      placeholder="Enter UPI transaction ID"
                      aria-label="UPI transaction ID"
                      onChange={(event) => setEntry((header) => ({ ...header, upiTxnId: event.target.value }))}
                    />
                  </Field>
                ) : null}
                {entry.payment === 'bank' ? (
                  <>
                    <Field label="Bank account number">
                      <Input
                        value={entry.bankAccount}
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder="Enter account number"
                        aria-label="Bank account number"
                        onChange={(event) => setEntry((header) => ({ ...header, bankAccount: event.target.value }))}
                      />
                    </Field>
                    <Field label="IFSC code">
                      <Input
                        value={entry.bankIfsc}
                        autoComplete="off"
                        placeholder="Enter IFSC code"
                        aria-label="IFSC code"
                        onChange={(event) => setEntry((header) => ({ ...header, bankIfsc: event.target.value.toUpperCase() }))}
                      />
                    </Field>
                  </>
                ) : null}
                </div>
              </div>
              {entry.status === 'partial' ? (
                <Field label="Amount paid *" className="max-w-xs">
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={entry.paidAmount}
                    onChange={(event) => setEntry((header) => ({ ...header, paidAmount: event.target.value }))}
                    placeholder="Greater than zero and less than the total"
                  />
                </Field>
              ) : null}

              <LineTable
                mode="entry"
                lines={lines}
                products={products}
                options={productOptions}
                sellables={sellables}
                qtyFeedback={entryQtyFeedback}
                onPatch={(index, patch) => patchLines(index, patch, 'entry')}
                onRemove={(index) => setLines((current) => {
                  const next = current.filter((_, lineIndex) => lineIndex !== index)
                  return next.length > 0 ? next : [emptyDraft()]
                })}
              />

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => document.getElementById('purchase-barcode-1')?.focus()}
                >
                  <ScanLine className="h-3.5 w-3.5" /> Scan barcode
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setLines((current) => [...current, emptyDraft()])}>
                  <Plus className="h-3.5 w-3.5" /> Add product
                </Button>
              </div>

              <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
                <span>Items <strong className="text-foreground">{totals.items}</strong></span>
                <span>Weight <strong className="text-foreground">{grams(totals.weight)}</strong></span>
                <span>Value <strong className="text-foreground">{money(totals.value)}</strong></span>
                <span>GST <strong className="text-foreground">{money(totals.tax)}</strong></span>
                <span>Grand total <strong className="text-foreground">{money(totals.grandTotal)}</strong></span>
              </div>

              <div className="relative">
                <Field label="Notes / remarks">
                  <Textarea
                    value={entry.notes}
                    onChange={(event) => setEntry((header) => ({ ...header, notes: event.target.value }))}
                    rows={4}
                  />
                </Field>
                <label className="mt-2 flex items-center justify-end gap-2 text-sm text-muted-foreground">
                  <input type="checkbox" className="h-3.5 w-3.5 accent-primary" checked readOnly disabled />
                  Update stock automatically
                </label>
              </div>

              </div>

              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t bg-card px-4 py-3 sm:px-5">
                {entryError ? <p className="mr-auto text-sm text-red-600">{entryError}</p> : null}
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setEntry(blankEntry(nextPurchaseBill(invoices.map((row) => row.number), todayIST())))
                    setLines([emptyDraft()])
                    setScanCode('')
                    setEntryError('')
                  }}
                >
                  Cancel
                </Button>
                <Button type="button" variant="outline" disabled={saving || loading || !entry.status} title={entry.status ? undefined : 'Select a payment status'} onClick={() => void saveEntry(false)}>
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save
                </Button>
                <Button type="button" disabled={saving || loading || !entry.status} title={entry.status ? undefined : 'Select a payment status'} onClick={() => void saveEntry(true)}>
                  <Printer className="h-4 w-4" /> Save & print
                </Button>
              </div>
            </CardContent>
          </Card>
      ) : null}

      {panel === 'return' ? (
          <Card>
            <CardContent className="space-y-4 p-4 sm:p-5">
              <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_260px]">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label>Supplier <span className="text-red-600">*</span></Label>
                    <SearchableSelect
                      options={supplierOptions}
                      value={returnHeader.supplier}
                      onValueChange={(name) => setReturnHeader((header) => ({
                        ...header,
                        supplier: name,
                        invoiceId: invoices.some((row) => row.id === header.invoiceId && row.supplier === name) ? header.invoiceId : '',
                      }))}
                      placeholder="Select supplier"
                    />
                  </div>
                  <Field label="Return no *">
                    <Input value={returnHeader.number} onChange={(event) => setReturnHeader((header) => ({ ...header, number: event.target.value }))} />
                  </Field>
                  <Field label="Purchase no">
                    <SearchableSelect
                      options={invoiceOptions}
                      value={returnHeader.invoiceId}
                      onValueChange={(invoiceId) => setReturnHeader((header) => ({ ...header, invoiceId }))}
                      placeholder="Optional — locates the stock"
                    />
                  </Field>
                  <Field label="Return date">
                    <Input type="date" value={returnHeader.date} onChange={(event) => setReturnHeader((header) => ({ ...header, date: event.target.value }))} />
                  </Field>
                  <Field label="Reason" className="sm:col-span-2">
                    <Input
                      value={returnHeader.reason}
                      onChange={(event) => setReturnHeader((header) => ({ ...header, reason: event.target.value }))}
                      placeholder="Shown on the printout. The return record does not store a reason."
                    />
                  </Field>
                </div>
                <div className="space-y-2 rounded-xl border border-primary-200 bg-primary-50 p-4">
                  <SummaryRow label="Items" value={String(returnCount)} />
                  <SummaryRow label="Amount" value={money(returnAmount)} strong />
                  <p className="text-[11px] leading-relaxed text-primary-800/80">
                    Save sends this as a received return, which reverses the stock.
                  </p>
                </div>
              </div>

              <LineTable
                mode="return"
                lines={returnLines}
                products={products}
                options={productOptions}
                sellables={sellables}
                qtyFeedback={returnQtyFeedback}
                onPatch={(index, patch) => patchLines(index, patch, 'return')}
                onRemove={(index) => setReturnLines((current) => {
                  const next = current.filter((_, lineIndex) => lineIndex !== index)
                  return next.length > 0 ? next : [emptyDraft()]
                })}
              />

              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={returnScan}
                  onChange={(event) => setReturnScan(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      scan('return')
                    }
                  }}
                  placeholder="Scan or type SKU"
                  className="w-48"
                  aria-label="Return barcode"
                />
                <Button type="button" variant="outline" size="sm" onClick={() => scan('return')}>
                  <ScanLine className="h-3.5 w-3.5" /> Scan Barcode
                </Button>
                <Button type="button" size="sm" onClick={() => setReturnLines((current) => [...current, emptyDraft()])}>
                  <Plus className="h-3.5 w-3.5" /> Add Item
                </Button>
                <Button type="button" variant="destructive" size="sm" onClick={() => removeSelected('return')}>
                  <X className="h-3.5 w-3.5" /> Remove
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setReturnLines([emptyDraft()])
                    setReturnScan('')
                    setReturnError('')
                  }}
                >
                  Clear
                </Button>
              </div>

              {returnError ? <p className="text-sm text-red-600">{returnError}</p> : null}

              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" disabled={returnSaving || loading} onClick={() => void saveReturn()}>
                  {returnSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save Return
                </Button>
                <Button type="button" variant="outline" disabled={returnSaving} onClick={() => void printReturn()}>
                  <Printer className="h-4 w-4" /> Print
                </Button>
                <Button
                  type="button"
                  variant="soft-danger"
                  disabled={returnSaving}
                  onClick={() => {
                    setReturnHeader(blankReturn(suggestDocumentNumber('PR', returns.map((row) => row.number))))
                    setReturnLines([emptyDraft()])
                    setReturnScan('')
                    setReturnError('')
                  }}
                >
                  <X className="h-4 w-4" /> Cancel
                </Button>
              </div>

              <div className="overflow-x-auto rounded-xl border border-border/70">
                <table className="w-full min-w-[640px] text-sm">
                  <thead className="bg-primary-50 text-left text-[12px] uppercase tracking-wide text-primary-800">
                    <tr>
                      <th className="px-3 py-2 font-medium">Date</th>
                      <th className="px-3 py-2 font-medium">Return no</th>
                      <th className="px-3 py-2 font-medium">Supplier</th>
                      <th className="px-3 py-2 text-right font-medium">Amount</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {returns.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">
                          {loading ? 'Loading returns…' : 'No purchase returns yet.'}
                        </td>
                      </tr>
                    ) : returns.map((row) => {
                      const badge = STATUS_BADGE[row.status] ?? { label: row.status, variant: 'muted' as const }
                      return (
                        <tr
                          key={row.id}
                          className="cursor-pointer border-t border-border/60 hover:bg-primary-50/40"
                          onClick={() => void openSavedReturn(row)}
                        >
                          <td className="px-3 py-2">{formatDate(row.date)}</td>
                          <td className="px-3 py-2 font-medium">{row.number}</td>
                          <td className="px-3 py-2">{row.supplier}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{money(row.amount)}</td>
                          <td className="px-3 py-2"><Badge variant={badge.variant}>{badge.label}</Badge></td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
      ) : null}

      {panel === 'report' ? (
          <Card>
            <CardContent className="space-y-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-end gap-3">
                <Field label="From date">
                  <Input type="date" value={filters.from} onChange={(event) => setFilters((current) => ({ ...current, from: event.target.value }))} />
                </Field>
                <Field label="To date">
                  <Input type="date" value={filters.to} onChange={(event) => setFilters((current) => ({ ...current, to: event.target.value }))} />
                </Field>
                <Field label="Bill no">
                  <Input
                    value={filters.bill}
                    onChange={(event) => setFilters((current) => ({ ...current, bill: event.target.value }))}
                    placeholder="Exact bill number"
                  />
                </Field>
                <div className="min-w-[220px] space-y-1">
                  <Label>Supplier</Label>
                  <SearchableSelect
                    options={[{ value: '', label: 'All suppliers' }, ...supplierOptions]}
                    value={filters.supplier}
                    onValueChange={(supplier) => setFilters((current) => ({ ...current, supplier }))}
                    placeholder="All suppliers"
                  />
                </div>
                <Button
                  type="button"
                  onClick={() => {
                    if (filters.from && filters.to && filters.from > filters.to) {
                      setReportError('From date is after To date')
                      return
                    }
                    setReportError('')
                    setApplied(filters)
                  }}
                >
                  Show Report
                </Button>
              </div>

              <div className="max-h-[420px] overflow-auto rounded-xl border border-border/70">
                <table className="w-full min-w-[720px] text-sm">
                  <thead className="bg-primary-50 text-left text-[12px] uppercase tracking-wide text-primary-800 [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-primary-50">
                    <tr>
                      <th className="px-3 py-2 font-medium">Date</th>
                      <th className="px-3 py-2 font-medium">Bill no</th>
                      <th className="px-3 py-2 font-medium">Supplier</th>
                      <th className="px-3 py-2 text-right font-medium">Amount</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reportRows.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">
                          {loading ? 'Loading bills…' : 'No bills match this report.'}
                        </td>
                      </tr>
                    ) : reportRows.map((row) => {
                      const badge = STATUS_BADGE[row.status] ?? { label: row.status, variant: 'muted' as const }
                      return (
                        <tr key={row.id} className="border-t border-border/60">
                          <td className="px-3 py-2">{formatDate(row.date)}</td>
                          <td className="px-3 py-2 font-medium">{row.number}</td>
                          <td className="px-3 py-2">{row.supplier}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{money(row.total)}</td>
                          <td className="px-3 py-2"><Badge variant={badge.variant}>{badge.label}</Badge></td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              <p className="text-[12px] text-muted-foreground">
                {reportRows.length} bill(s) · {money(reportRows.reduce((sum, row) => sum + row.total, 0))}
              </p>
              {reportError ? <p className="text-sm text-red-600">{reportError}</p> : null}

              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="outline" onClick={exportReport} title="Downloads a CSV file. There is no purchase Excel endpoint.">
                  Export Excel
                </Button>
                <Button type="button" variant="outline" onClick={() => void printReport('dialog')}>
                  <Printer className="h-4 w-4" /> Print
                </Button>
                <Button type="button" variant="outline" onClick={() => void printReport('pdf')} title="Opens the print dialog to save a PDF. There is no purchase PDF endpoint.">
                  Export PDF
                </Button>
              </div>
            </CardContent>
          </Card>
      ) : null}

      <AppDialog
        open={viewReturn !== null}
        onOpenChange={(open) => { if (!open) { setViewReturn(null); setReturnDetailError('') } }}
        size="xl"
        title={`Return ${viewReturn?.number ?? ''}`}
        description={viewReturn ? formatDate(viewReturn.date) : ''}
        footer={
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => { setViewReturn(null); setReturnDetailError('') }}>Close</Button>
          </DialogFooter>
        }
      >
        {viewReturn ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <div className="flex justify-between"><span className="text-muted-foreground">Supplier</span><span className="font-medium">{viewReturn.supplier}</span></div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Status</span>
                <Badge variant={STATUS_BADGE[viewReturn.status]?.variant ?? 'muted'}>
                  {STATUS_BADGE[viewReturn.status]?.label ?? viewReturn.status}
                </Badge>
              </div>
              <div className="flex justify-between"><span className="text-muted-foreground">Amount</span><span className="font-semibold tabular-nums">{money(viewReturn.amount)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Weight</span><span className="tabular-nums">{grams(viewReturn.weight)}</span></div>
            </div>
            {returnDetailError ? <p className="text-sm text-red-600">{returnDetailError}</p> : null}
            {returnDetailLoading ? <p className="text-sm text-muted-foreground">Loading lines…</p> : null}
            <div className="overflow-x-auto rounded-md border border-border/60">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border/60 text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="px-3 py-2 font-medium">Item</th>
                    <th className="px-3 py-2 font-medium">SKU</th>
                    <th className="px-3 py-2 text-right font-medium">Qty</th>
                    <th className="px-3 py-2 text-right font-medium">Weight</th>
                    <th className="px-3 py-2 text-right font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(viewReturn.lines ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                        {returnDetailLoading ? 'Loading lines…' : 'No lines on this return.'}
                      </td>
                    </tr>
                  ) : (viewReturn.lines ?? []).map((line, index) => (
                    <tr key={line.id ?? `${line.sku}-${index}`} className="border-t border-border/60">
                      <td className="px-3 py-2">{line.product}</td>
                      <td className="px-3 py-2">{line.sku}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{line.qty}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{grams(line.weight)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(line.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </AppDialog>

      <SupplierDialog
        open={supplierOpen}
        onOpenChange={setSupplierOpen}
        onSubmit={submitSupplier}
        saving={supplierSaving}
        error={supplierError}
      />
    </div>
  )
}

function Field({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn('space-y-1', className)}>
      <Label>{label}</Label>
      {children}
    </div>
  )
}

function SummaryRow({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={cn('flex items-center justify-between gap-4 text-sm', strong && 'border-t border-primary-200 pt-2 text-base font-semibold')}>
      <span className={strong ? '' : 'text-primary-800/80'}>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  )
}

function LineTable({
  mode,
  lines,
  products,
  options,
  sellables,
  qtyFeedback,
  onPatch,
  onRemove,
}: {
  mode: 'entry' | 'return'
  lines: DraftLine[]
  products: Product[]
  options: Array<{ value: string; label: string; subtitle: string | undefined; keywords: string }>
  sellables: SellableItem[]
  qtyFeedback: Record<string, { tone: 'valid' | 'invalid'; message: string }>
  onPatch: (index: number, patch: Partial<DraftLine>) => void
  onRemove: (index: number) => void
}) {
  return (
    <div className="max-h-[420px] overflow-auto rounded-xl border border-border/70">
      <table className="w-full min-w-[980px] text-sm">
        <thead className="bg-muted/60 text-left text-[12px] text-muted-foreground [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-muted/80">
          <tr>
            {mode === 'return' ? <th className="w-8 px-2 py-2" /> : null}
            <th className="px-2 py-2 font-medium">#</th>
            <th className="px-2 py-2 font-medium">Barcode</th>
            <th className="px-2 py-2 font-medium">Product name</th>
            <th className="px-2 py-2 font-medium">Qty</th>
            <th className="px-2 py-2 font-medium">Weight (g)</th>
            <th className="px-2 py-2 font-medium">Rate</th>
            <th className="px-2 py-2 text-right font-medium">Amount</th>
            <th className="px-2 py-2 font-medium">Action</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => {
            const cost = purchaseEntryLineCost(line, sellables)
            const tax = mode === 'entry' ? purchaseEntryLineTax(cost, line.cgstPercent, line.sgstPercent) : 0
            const qtyState = qtyFeedback[line.key]
            const piece = line.pricingType === 'piece_rate'
            return (
              <tr key={line.key} className="border-t border-border/60">
                {mode === 'return' ? (
                  <td className="px-2 py-1.5">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 accent-primary"
                      checked={line.selected}
                      aria-label={`Select line ${index + 1}`}
                      onChange={(event) => onPatch(index, { selected: event.target.checked })}
                    />
                  </td>
                ) : null}
                <td className="px-2 py-1.5 text-muted-foreground">{index + 1}</td>
                <td className="px-2 py-1.5">
                  <Input
                    id={mode === 'entry' && index === 0 ? 'purchase-barcode-1' : undefined}
                    value={line.sku}
                    aria-label={`Barcode ${index + 1}`}
                    placeholder="Scan"
                    className="h-8 w-28 text-xs"
                    onChange={(event) => {
                      const sku = event.target.value
                      const item = sellables.find((row) => row.sku.trim().toLowerCase() === sku.trim().toLowerCase())
                      if (item) onPatch(index, { ...filledFromItem(item, products), manual: false })
                      else onPatch(index, { sku, productId: null, variantId: null, pricingType: '', perPieceWeight: '' })
                    }}
                  />
                </td>
                <td className="min-w-[220px] px-2 py-1.5">
                  {line.manual ? (
                    <Input
                      value={line.product}
                      aria-label={`Product name ${index + 1}`}
                      className="h-8 text-xs"
                      placeholder="Product name on this bill"
                      onChange={(event) => onPatch(index, { product: event.target.value, productId: null, variantId: null })}
                    />
                  ) : (
                    <SearchableSelect
                      options={options}
                      value={line.sku}
                      onValueChange={(sku) => {
                        const item = sellables.find((row) => row.sku === sku)
                        if (!item) {
                          onPatch(index, { sku })
                          return
                        }
                        onPatch(index, { ...filledFromItem(item, products), manual: false })
                      }}
                      placeholder="Select product"
                      compact
                    />
                  )}
                </td>
                <td className="min-w-[7.5rem] px-2 py-1.5 align-top">
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    value={line.qty}
                    aria-label={`Quantity ${index + 1}`}
                    aria-invalid={qtyState?.tone === 'invalid' ? true : undefined}
                    className={cn(
                      'h-8 w-16 text-right text-xs',
                      qtyState?.tone === 'valid' && 'border-emerald-500 focus-visible:border-emerald-500 focus-visible:ring-emerald-500/40',
                      qtyState?.tone === 'invalid' && 'border-red-500 focus-visible:border-red-500 focus-visible:ring-red-500/40',
                    )}
                    onChange={(event) => onPatch(index, { qty: event.target.value })}
                  />
                  {qtyState?.tone === 'invalid' && qtyState.message ? (
                    <p className="mt-1 max-w-[7.5rem] text-[11px] leading-snug text-red-600">{qtyState.message}</p>
                  ) : null}
                </td>
                <td className="px-2 py-1.5">
                  <Input
                    type="number"
                    min="0"
                    step="0.001"
                    value={line.weight}
                    disabled={piece}
                    aria-label={`Weight ${index + 1}`}
                    className="h-8 w-20 text-right text-xs"
                    onChange={(event) => onPatch(index, { weight: event.target.value, perPieceWeight: '' })}
                  />
                </td>
                <td className="px-2 py-1.5">
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={piece ? line.price : line.rate}
                    aria-label={piece ? `Piece rate ${index + 1}` : `Rate ${index + 1}`}
                    placeholder={piece ? '₹/pc' : '₹/g'}
                    className="h-8 w-24 text-right text-xs"
                    onChange={(event) => onPatch(index, piece ? { price: event.target.value } : { rate: event.target.value })}
                  />
                </td>
                <td className="px-2 py-1.5 text-right text-xs tabular-nums">{money(cost + tax)}</td>
                <td className="px-2 py-1.5">
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove line ${index + 1}`} onClick={() => onRemove(index)}>
                    <Trash2 className="h-3.5 w-3.5 text-red-600" />
                  </Button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
