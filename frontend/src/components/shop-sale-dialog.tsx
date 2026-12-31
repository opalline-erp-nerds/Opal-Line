import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Pencil, Plus, Printer, Trash2 } from 'lucide-react'
import { AppDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/confirm'
import { dbApi, shopifyApi } from '@/lib/api'
import { computeLineStockErrors, stockErrorsFromApiError } from '@/lib/orderStock'
import { perUnitLinePrice } from '@/lib/orderPricing'
import { additiveVariantSalePrice } from '@/lib/variantSalePricing'
import {
  flattenSellableItems,
  parseSellableValue,
  resolveSellableByCode,
  sellableItemOptions,
  sellableItemPrice,
  sellableItemValue,
  type SellableItem,
} from '@/lib/sellableItems'
import { productVariants } from '@/lib/productVariants'
import { shopSaleTotals } from '@/lib/shopSaleTotals'
import {
  barcodeSvg,
  buildShopSaleInvoiceHtml,
  printHtml,
  publicInvoiceUrl,
  type InvoiceShowMode,
} from '@/lib/shopSaleInvoiceHtml'
import { qrSvg } from '@/lib/labelSheet'
import { exportHtmlPdf } from '@/lib/printTemplate'
import { formatCurrency, todayIST } from '@/lib/format'
import { round2 } from '@/lib/utils'
import type { AppSettings, Customer, InventoryLocation, Invoice, Product, ProductVariant, SalesOrder } from '@/types'

const NEW_CUSTOMER = '__new__'

interface SaleAddress {
  address1: string
  city: string
  province: string
  zip: string
  country: string
}

function emptyAddress(): SaleAddress {
  return { address1: '', city: '', province: '', zip: '', country: 'India' }
}

function hasAddress(addr: SaleAddress): boolean {
  return Boolean(addr.address1.trim() || addr.city.trim() || addr.province.trim() || addr.zip.trim())
}

interface SaleLine {
  key: string
  productId: string
  variantId?: string | null
  priceAdjustment?: number | null
  title: string
  sku: string
  qty: number
  price: number
  netWeight?: number
  makingCharge?: number
  totalWeight?: number | null
  pieceRate?: number | null
  additiveVariant?: boolean
  parentNetWeight?: number | null
  parentMakingCharge?: number | null
  variantNetWeight?: number | null
  variantMakingCharge?: number | null
  huid: string
}

function emptyLine(): SaleLine {
  return { key: crypto.randomUUID(), productId: '', title: '', sku: '', qty: 1, price: 0, huid: '' }
}

function derivedTotal(qty: number, weight?: number | null): number | null {
  if (weight == null || !(weight > 0)) return null
  return Math.round(qty * weight * 1000) / 1000
}

function unitPrice(line: SaleLine, silverRate: number | null): number | undefined {
  if (line.additiveVariant) {
    return additiveVariantSalePrice({
      silverRate,
      parentWeight: line.parentNetWeight,
      parentMaking: line.parentMakingCharge,
      variantWeight: line.variantNetWeight,
      variantMaking: line.variantMakingCharge,
    }).unitTotal
  }
  const addOn = line.priceAdjustment ?? 0
  const gstInclusiveAddOn = Math.round(addOn * 1.03 * 100) / 100
  const base = line.pieceRate && line.pieceRate > 0
    ? line.pieceRate
    : perUnitLinePrice({
        silverRate,
        netWeight: line.qty > 0 && line.totalWeight ? line.totalWeight / line.qty : line.netWeight,
        makingCharge: line.makingCharge,
        fallback: null,
      })
  return base == null ? undefined : Math.round((base + gstInclusiveAddOn) * 100) / 100
}

/** Line amount on the shop bill is the ex-GST taxable value. */
function lineAmount(line: SaleLine, silverRate: number | null): number {
  const unit = unitPrice(line, silverRate) ?? line.price
  return round2((unit * Math.max(1, line.qty)) / 1.03)
}

export function ShopSaleDialog({
  open,
  onOpenChange,
  customers,
  products,
  onSaved,
  onEdit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  customers: Customer[]
  products: Product[]
  onSaved: () => void
  onEdit: (order: SalesOrder) => void
}) {
  const navigate = useNavigate()
  const [step, setStep] = useState<'create' | 'invoice'>('create')
  const [customerSel, setCustomerSel] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [customerEmail, setCustomerEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [billingAddr, setBillingAddr] = useState<SaleAddress>(emptyAddress())
  const [shippingAddr, setShippingAddr] = useState<SaleAddress>(emptyAddress())
  const [sameAsBilling, setSameAsBilling] = useState(true)
  const [billType, setBillType] = useState<'tax' | 'estimate'>('tax')
  const [locations, setLocations] = useState<InventoryLocation[]>([])
  const [locationId, setLocationId] = useState('')
  const [silverRate, setSilverRate] = useState<number | null>(null)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [lines, setLines] = useState<SaleLine[]>([emptyLine()])
  const [scan, setScan] = useState('')
  const [scanNote, setScanNote] = useState('')
  const [discount, setDiscount] = useState(0)
  const [payMethod, setPayMethod] = useState('Cash')
  const [orderDate, setOrderDate] = useState(todayIST())
  const [note, setNote] = useState('')
  const [syncShopify, setSyncShopify] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [stockErrors, setStockErrors] = useState<Record<string, string>>({})
  const [order, setOrder] = useState<SalesOrder | null>(null)
  const [invoice, setInvoice] = useState<Invoice | null>(null)
  const [show, setShow] = useState<InvoiceShowMode>('both')

  const sellables = useMemo(() => flattenSellableItems(products), [products])
  const productOptions = useMemo(() => sellableItemOptions(sellables), [sellables])
  const gstRate = billType === 'estimate' ? 0 : Number(settings?.gstRate ?? 3)
  const subtotal = useMemo(
    () => lines.filter((li) => li.productId || li.title).reduce((sum, li) => sum + lineAmount(li, silverRate), 0),
    [lines, silverRate],
  )
  const totals = useMemo(
    () => shopSaleTotals({ subtotal, discount, oldSilverValue: 0, gstRate }),
    [subtotal, discount, gstRate],
  )
  const status = totals.grandTotal > 0 ? 'Paid' : 'Pending'

  useEffect(() => {
    if (!open) return
    queueMicrotask(() => {
      setStep('create')
      setCustomerSel('')
      setCustomerName('')
      setCustomerEmail('')
      setPhone('')
      setBillingAddr(emptyAddress())
      setShippingAddr(emptyAddress())
      setSameAsBilling(true)
      setBillType('tax')
      setLines([emptyLine()])
      setScan('')
      setScanNote('')
      setDiscount(0)
      setPayMethod('Cash')
      setOrderDate(todayIST())
      setNote('')
      setSyncShopify(false)
      setError('')
      setStockErrors({})
      setOrder(null)
      setInvoice(null)
      setShow('both')
      dbApi.getSilverRate().then((rate) => setSilverRate(rate.rate)).catch(() => setSilverRate(null))
      dbApi.getSettings().then((s) => setSettings(s)).catch(() => setSettings(null))
      dbApi.getInventoryLocations().then((locs) => {
        setLocations(locs)
        setLocationId((prev) => prev || locs[0]?.id || '')
      }).catch(() => undefined)
    })
  }, [open])

  const applySellable = (key: string, item: SellableItem) => {
    const title = item.variantName ? `${item.productName} — ${item.variantName}` : item.productName
    const price = sellableItemPrice(item, { silverRate }) ?? 0
    setLines((prev) => prev.map((li) => li.key === key ? {
      ...li,
      productId: item.productId,
      variantId: item.variantId,
      priceAdjustment: item.priceAdjustment,
      title,
      sku: item.sku,
      price,
      netWeight: item.netWeight ?? undefined,
      makingCharge: item.makingCharge ?? undefined,
      totalWeight: derivedTotal(li.qty, item.netWeight),
      pieceRate: item.pricingType === 'piece_rate' ? item.fixedPieceRate : null,
      additiveVariant: Boolean(item.additiveVariant),
      parentNetWeight: item.parentNetWeight,
      parentMakingCharge: item.parentMakingCharge,
      variantNetWeight: item.variantNetWeight,
      variantMakingCharge: item.variantMakingCharge,
      huid: li.huid || item.huid || '',
    } : li))
  }

  const addSellable = (item: SellableItem) => {
    const title = item.variantName ? `${item.productName} — ${item.variantName}` : item.productName
    setScanNote(`Added ${title}`)
    setLines((prev) => {
      const existing = prev.find((li) => li.productId === item.productId && (li.variantId ?? null) === (item.variantId ?? null))
      if (existing) {
        const qty = existing.qty + 1
        return prev.map((li) => li.key === existing.key ? { ...li, qty, totalWeight: derivedTotal(qty, li.netWeight), price: unitPrice({ ...li, qty }, silverRate) ?? li.price } : li)
      }
      const fresh: SaleLine = {
        key: crypto.randomUUID(),
        productId: item.productId,
        variantId: item.variantId,
        priceAdjustment: item.priceAdjustment,
        title,
        sku: item.sku,
        price: sellableItemPrice(item, { silverRate }) ?? 0,
        qty: 1,
        netWeight: item.netWeight ?? undefined,
        makingCharge: item.makingCharge ?? undefined,
        totalWeight: derivedTotal(1, item.netWeight),
        pieceRate: item.pricingType === 'piece_rate' ? item.fixedPieceRate : null,
        additiveVariant: Boolean(item.additiveVariant),
        parentNetWeight: item.parentNetWeight,
        parentMakingCharge: item.parentMakingCharge,
        variantNetWeight: item.variantNetWeight,
        variantMakingCharge: item.variantMakingCharge,
        huid: item.huid ?? '',
      }
      const firstEmpty = prev.length === 1 && !prev[0].productId
      return firstEmpty ? [fresh] : [...prev, fresh]
    })
  }

  const handleScan = () => {
    const code = scan.trim()
    setScan('')
    const item = resolveSellableByCode(sellables, code)
    if (!item) {
      setScanNote(`No product matches "${code}"`)
      return
    }
    addSellable(item)
  }

  const patchLine = (key: string, patch: Partial<SaleLine>) => {
    setLines((prev) => prev.map((li) => {
      if (li.key !== key) return li
      const next = { ...li, ...patch }
      if ('qty' in patch || 'netWeight' in patch) next.totalWeight = derivedTotal(next.qty, next.netWeight)
      const unit = unitPrice(next, silverRate)
      if (unit !== undefined) next.price = unit
      return next
    }))
  }

  const variantById = useMemo(() => {
    const map = new Map<string, ProductVariant>()
    for (const p of products) for (const v of productVariants(p)) map.set(v.id, v)
    return map
  }, [products])

  const liveStockErrors = useMemo(() => {
    const stockByProductId = new Map(products.map((p) => [p.id, p.stock]))
    return computeLineStockErrors(
      lines.map((li) => ({ ...li, stock: li.variantId ? (variantById.get(li.variantId)?.stock ?? undefined) : undefined })),
      stockByProductId,
    )
  }, [lines, products, variantById])

  const create = async (viewInvoice: boolean) => {
    const customer = customerSel === NEW_CUSTOMER ? customerName.trim() : customerSel
    if (!customerSel) {
      setError('Select a customer or add a new customer.')
      return
    }
    if (!customer) {
      setError('Enter the customer name.')
      return
    }
    const items = lines.filter((li) => li.title.trim() && li.qty > 0).map((li) => ({
      title: li.title.trim(),
      sku: li.sku,
      quantity: Math.max(1, Math.floor(li.qty) || 1),
      price: Number(unitPrice(li, silverRate) ?? li.price) || 0,
      ...(li.productId ? { productId: li.productId } : {}),
      ...(li.priceAdjustment != null ? { priceAdjustment: li.priceAdjustment } : {}),
      ...(li.netWeight ? { netWeight: li.netWeight } : {}),
      ...(li.totalWeight ? { weight: li.totalWeight } : {}),
      ...(li.makingCharge != null ? { makingCharge: li.makingCharge } : {}),
      ...(li.additiveVariant ? {
        additiveVariant: true,
        parentNetWeight: li.parentNetWeight,
        parentMakingCharge: li.parentMakingCharge,
        variantNetWeight: li.variantNetWeight,
        variantMakingCharge: li.variantMakingCharge,
      } : {}),
      ...(li.huid.trim() ? { huid: li.huid.trim() } : {}),
      ...(li.variantId ? { variantId: li.variantId, productSku: products.find((p) => p.id === li.productId)?.sku } : {}),
    }))
    if (items.length === 0) {
      setError('Add at least one item.')
      return
    }
    if (Object.keys(liveStockErrors).length > 0) {
      setStockErrors(liveStockErrors)
      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await shopifyApi.createOrder({
        customer,
        email: customerEmail.trim() || undefined,
        phone: phone.trim() || undefined,
        payment: status.toLowerCase(),
        fulfillment: 'fulfilled',
        status: 'confirmed',
        date: new Date(orderDate).toISOString(),
        note: note.trim() || undefined,
        items,
        billingAddress: hasAddress(billingAddr)
          ? {
              name: customer,
              phone: phone.trim() || undefined,
              address1: billingAddr.address1.trim() || undefined,
              city: billingAddr.city.trim() || undefined,
              province: billingAddr.province.trim() || undefined,
              zip: billingAddr.zip.trim() || undefined,
              country: billingAddr.country.trim() || undefined,
            }
          : undefined,
        shippingAddress: sameAsBilling
          ? undefined
          : hasAddress(shippingAddr)
            ? {
                name: customer,
                phone: phone.trim() || undefined,
                address1: shippingAddr.address1.trim() || undefined,
                city: shippingAddr.city.trim() || undefined,
                province: shippingAddr.province.trim() || undefined,
                zip: shippingAddr.zip.trim() || undefined,
                country: shippingAddr.country.trim() || undefined,
              }
            : undefined,
        syncToShopify: syncShopify,
        locationId: locationId || undefined,
        shopSale: true,
        discount,
        oldSilverValue: 0,
        paidAmount: totals.grandTotal,
        paymentMethod: payMethod,
        billType,
      })
      onSaved()
      if (res.autoInvoiceError || !res.autoInvoice) {
        setError(res.autoInvoiceError || 'Order saved, but the invoice was not created.')
        return
      }
      const invoices = await dbApi.getInvoices()
      const row = invoices.find((inv) => inv.number === res.autoInvoice)
      const full = row ? await dbApi.getInvoiceById(row.id) : undefined
      if (!full) {
        setError('Order saved, but the invoice could not be opened.')
        return
      }
      setOrder(res.order)
      setInvoice(full)
      if (viewInvoice) setStep('invoice')
      else {
        toast.success(`Order created · ${full.number}`)
        onOpenChange(false)
      }
    } catch (err) {
      const mapped = stockErrorsFromApiError(err, lines)
      if (Object.keys(mapped).length > 0) setStockErrors(mapped)
      else setError(err instanceof Error ? err.message : 'Could not save order')
    } finally {
      setSaving(false)
    }
  }

  const business = {
    businessName: settings?.businessName,
    businessGstin: settings?.gstin,
    businessAddress: settings?.address,
  }

  const printInvoice = (mode: 'a4' | '80mm') => {
    if (!invoice) return
    const html = buildShopSaleInvoiceHtml(invoice, { mode, show, business })
    if (!printHtml(html)) toast.error('The print window was blocked. Allow pop-ups, then try again.')
  }

  const downloadPdf = async () => {
    if (!invoice) return
    const html = buildShopSaleInvoiceHtml(invoice, { mode: 'a4', show, business })
    const res = await exportHtmlPdf(html, invoice.number)
    if (!res.ok && !res.cancelled) toast.error(res.error || 'Could not download the PDF')
  }

  const sendWhatsApp = async () => {
    if (!invoice) return
    try {
      const result = await dbApi.sendInvoiceWhatsApp(invoice.id)
      if (result.ok) toast.success(`Invoice ${invoice.number} sent on WhatsApp`)
      else toast.error(result.error || 'WhatsApp send failed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'WhatsApp send failed')
    }
  }

  const copyLink = async () => {
    if (!invoice?.publicToken) {
      toast.error('This invoice has no public link yet.')
      return
    }
    await navigator.clipboard.writeText(publicInvoiceUrl(invoice.publicToken))
    toast.success('Invoice link copied')
  }

  const printLabels = () => {
    if (!invoice) return
    const ids = invoice.items
      .map((item) => products.find((p) => p.sku === item.sku || productVariants(p).some((v) => v.sku === item.sku))?.id)
      .filter((id): id is string => Boolean(id))
    if (ids.length === 0) {
      toast.error('No catalogue products on this invoice to print labels for.')
      return
    }
    navigate(`/products/labels?ids=${ids.join(',')}`)
  }

  const customerOptions = customers
    .filter((c) => c.name.trim())
    .map((c) => ({
      value: c.name,
      label: c.phone?.trim() ? `${c.name} – ${c.phone.trim()}` : c.name,
      keywords: `${c.name} ${c.email ?? ''} ${c.phone ?? ''}`.trim(),
    }))

  const pickCustomer = (name: string) => {
    const c = customers.find((x) => x.name === name)
    setCustomerSel(name)
    setCustomerName(c?.name ?? name)
    setCustomerEmail(c?.email ?? '')
    setPhone(c?.phone ?? '')
    setBillingAddr({
      ...emptyAddress(),
      city: c?.city ?? '',
      province: c?.province ?? '',
    })
    setShippingAddr(emptyAddress())
    setSameAsBilling(true)
  }

  const startNewCustomer = () => {
    setCustomerSel(NEW_CUSTOMER)
    setCustomerName('')
    setCustomerEmail('')
    setPhone('')
    setBillingAddr(emptyAddress())
    setShippingAddr(emptyAddress())
    setSameAsBilling(true)
  }

  const qr = invoice?.publicToken && (show === 'both' || show === 'qr') ? qrSvg(publicInvoiceUrl(invoice.publicToken)) : null
  const barcode = invoice && (show === 'both' || show === 'barcode') ? barcodeSvg(invoice.number) : null
  const gstHalf = invoice ? Math.round((Number(invoice.gstAmount ?? 0) / 2) * 100) / 100 : 0

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      bodyClassName="px-4 py-3"
      title={step === 'invoice' && invoice ? `Invoice ${invoice.number}` : 'Create manual order'}
      titleAdornment={step === 'invoice' && invoice ? (
        <span className="rounded-full bg-success-50 px-2 py-0.5 text-xs font-medium text-success-700">{invoice.paymentStatus === 'paid' ? 'Paid' : invoice.paymentStatus}</span>
      ) : null}
      headerActions={step === 'invoice' ? (
        <Button variant="outline" size="sm" onClick={() => order && onEdit(order)}><Pencil className="h-3.5 w-3.5" /> Edit order</Button>
      ) : (
        <p className="text-xs text-muted-foreground">Shop sale · invoice is created with the order</p>
      )}
      footer={step === 'create' ? (
        <div className="flex w-full items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-sm">Sync to Shopify <Switch checked={syncShopify} onCheckedChange={setSyncShopify} /></label>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
            <Button variant="outline" onClick={() => void create(false)} disabled={saving}>Create order</Button>
            <Button onClick={() => void create(true)} disabled={saving}>{saving ? 'Creating…' : 'Create & view invoice'}</Button>
          </div>
        </div>
      ) : undefined}
    >
      {step === 'create' ? (
        <div className="flex flex-col gap-2 text-sm">
          {error ? <p className="text-xs text-red-600">{error}</p> : null}
          <div>
            <Label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Customer</Label>
            <div className="mt-1 flex items-end gap-2">
              <div className="w-full max-w-xs">
                <Label className="text-[11px] text-muted-foreground">Customer</Label>
                <div className="flex items-center gap-1">
                  <div className="min-w-0 flex-1">
                    <SearchableSelect
                      placeholder="Select customer"
                      searchPlaceholder="Search customers..."
                      options={customerSel === NEW_CUSTOMER ? [{ value: NEW_CUSTOMER, label: 'New customer' }, ...customerOptions] : customerOptions}
                      value={customerSel}
                      compact
                      contentClassName="min-w-[16rem] max-w-sm rounded-xl z-[60] shadow-lg"
                      onValueChange={(v) => { if (v !== NEW_CUSTOMER) pickCustomer(v) }}
                    />
                  </div>
                  <Button type="button" variant="outline" size="icon-sm" className="h-9 w-9 shrink-0 rounded-md" aria-label="Add new customer" title="Add new customer" onClick={startNewCustomer}>
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <div className="w-40">
                <Label className="text-xs">Bill type</Label>
                <Select value={billType} onValueChange={(v) => setBillType(v === 'estimate' ? 'estimate' : 'tax')} options={[{ value: 'tax', label: 'Tax invoice' }, { value: 'estimate', label: 'Estimate' }]} />
              </div>
            </div>
            {customerSel ? (
              <div className="mt-2 grid grid-cols-3 gap-2">
                <div>
                  <Label className="text-[11px] text-muted-foreground">Name *</Label>
                  <Input className="h-8 text-xs" value={customerSel === NEW_CUSTOMER ? customerName : (customerName || customerSel)} onChange={(e) => setCustomerName(e.target.value)} placeholder="Customer name" readOnly={customerSel !== NEW_CUSTOMER} />
                </div>
                <div>
                  <Label className="text-[11px] text-muted-foreground">Email</Label>
                  <Input className="h-8 text-xs" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} placeholder="name@example.com" />
                </div>
                <div>
                  <Label className="text-[11px] text-muted-foreground">Phone</Label>
                  <Input className="h-8 text-xs" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+91 …" />
                </div>
              </div>
            ) : null}
            {customerSel ? (
              <div className="mt-2">
                <div className="mb-1 flex items-center justify-between">
                  <Label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Billing address</Label>
                  <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    Ship to same address
                    <Switch checked={sameAsBilling} onCheckedChange={setSameAsBilling} />
                  </label>
                </div>
                <AddressRow addr={billingAddr} onChange={setBillingAddr} />
                {sameAsBilling ? null : (
                  <div className="mt-2">
                    <Label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Shipping address</Label>
                    <AddressRow addr={shippingAddr} onChange={setShippingAddr} />
                  </div>
                )}
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-xs font-medium text-success-700">Silver {silverRate ? formatCurrency(silverRate, { decimals: true }) : '—'}/g</span>
            <Input
              value={scan}
              onChange={(e) => setScan(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleScan() } }}
              placeholder="Scan QR / barcode / SKU, press Enter (re-scan adds qty)"
            />
            <Button variant="outline" size="sm" onClick={() => setLines((prev) => [...prev, emptyLine()])}><Plus className="h-3.5 w-3.5" /> Add item</Button>
            {locations.length > 1 ? (
              <Select value={locationId} onValueChange={setLocationId} options={locations.map((l) => ({ value: l.id, label: l.name }))} className="w-36" />
            ) : null}
          </div>
          {scanNote ? <p className="text-xs text-muted-foreground">{scanNote}</p> : null}
          <div className="max-h-[220px] overflow-auto">
            <table className="w-full text-sm">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="pb-1 text-left font-medium">Product</th>
                  <th className="w-20 pb-1 text-left font-medium">Qty</th>
                  <th className="w-28 pb-1 text-left font-medium">Wt/pc</th>
                  <th className="w-28 pb-1 text-left font-medium">Total g</th>
                  <th className="w-28 pb-1 text-left font-medium">Making/g</th>
                  <th className="w-28 pb-1 text-left font-medium">HUID</th>
                  <th className="w-32 pb-1 text-right font-medium">Amount</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody>
                {lines.map((li) => (
                  <tr key={li.key}>
                    <td className="py-1 pr-1.5">
                      <SearchableSelect
                        options={productOptions}
                        value={li.productId ? sellableItemValue({ productId: li.productId, variantId: li.variantId ?? null }) : ''}
                        onValueChange={(value) => {
                          const parsed = parseSellableValue(value)
                          const item = sellables.find((s) => s.productId === parsed.productId && (s.variantId ?? null) === parsed.variantId)
                          if (item) applySellable(li.key, item)
                        }}
                        placeholder="Product"
                      />
                      {(stockErrors[li.key] || liveStockErrors[li.key]) ? <p className="text-[11px] text-red-600">{stockErrors[li.key] || liveStockErrors[li.key]}</p> : null}
                    </td>
                    <td className="py-1 pr-1.5"><Input className="h-9 px-2 text-sm tabular-nums" type="number" min={1} value={li.qty} onChange={(e) => patchLine(li.key, { qty: Math.max(1, Number(e.target.value) || 1) })} /></td>
                    <td className="py-1 pr-1.5"><Input className="h-9 bg-muted/40 px-2 text-sm tabular-nums" readOnly tabIndex={-1} value={li.netWeight != null ? String(Math.round(li.netWeight * 1000) / 1000) : ''} aria-label="Weight per piece from the product" /></td>
                    <td className="py-1 pr-1.5"><Input className="h-9 bg-muted/40 px-2 text-sm tabular-nums" readOnly tabIndex={-1} value={li.totalWeight != null ? String(Math.round(li.totalWeight * 1000) / 1000) : ''} aria-label="Total weight from the product" /></td>
                    <td className="py-1 pr-1.5"><Input className="h-9 bg-muted/40 px-2 text-sm tabular-nums" readOnly tabIndex={-1} value={li.makingCharge ?? ''} aria-label="Making charge from the product" /></td>
                    <td className="py-1 pr-1.5"><Input className="h-9 px-2 text-sm" value={li.huid} onChange={(e) => patchLine(li.key, { huid: e.target.value })} /></td>
                    <td className="py-1 text-right text-sm font-medium tabular-nums">{formatCurrency(lineAmount(li, silverRate), { decimals: true })}</td>
                    <td><button type="button" className="p-1 text-muted-foreground" onClick={() => setLines((prev) => prev.length === 1 ? [emptyLine()] : prev.filter((x) => x.key !== li.key))}><Trash2 className="h-3.5 w-3.5" /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="grid grid-cols-[1fr_240px] gap-3">
            <div className="grid grid-cols-3 gap-2">
              <div><Label className="text-xs">Discount (₹)</Label><Input type="number" value={discount} onChange={(e) => setDiscount(Math.max(0, Number(e.target.value) || 0))} /></div>
              <div><Label className="text-xs">Order date</Label><Input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} /></div>
              <div><Label className="text-xs">Note</Label><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" /></div>
              <div className="col-span-3 flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Payment</span>
                {['Cash', 'UPI', 'Card', 'Split'].map((method) => (
                  <Button key={method} type="button" size="sm" variant={payMethod === method ? 'default' : 'outline'} onClick={() => setPayMethod(method)}>{method}</Button>
                ))}
                <span className="rounded-full border px-2 py-0.5 text-xs">{status}</span>
              </div>
            </div>
            <div className="rounded-md border px-3 py-2 text-xs">
              <div className="flex justify-between"><span>Subtotal</span><span>{formatCurrency(totals.subtotal, { decimals: true })}</span></div>
              <div className="flex justify-between"><span>Discount</span><span>− {formatCurrency(totals.discount, { decimals: true })}</span></div>
              <div className="flex justify-between"><span>CGST {gstRate / 2}%</span><span>{formatCurrency(totals.cgst, { decimals: true })}</span></div>
              <div className="flex justify-between"><span>SGST {gstRate / 2}%</span><span>{formatCurrency(totals.sgst, { decimals: true })}</span></div>
              <div className="flex justify-between"><span>Round off</span><span>{totals.roundOff < 0 ? '−' : ''} {formatCurrency(Math.abs(totals.roundOff), { decimals: true })}</span></div>
              <div className="mt-1 flex justify-between border-t pt-1 text-sm font-semibold"><span>Grand total</span><span>{formatCurrency(totals.grandTotal, { decimals: true })}</span></div>
            </div>
          </div>
        </div>
      ) : invoice ? (
        <div className="grid grid-cols-[1fr_220px] gap-3">
          <div className="overflow-hidden rounded-md border bg-white text-slate-900">
            <div className="flex items-start justify-between bg-[#0f6b56] px-4 py-3 text-white">
              <div>
                <div className="text-base font-semibold tracking-wide">{business.businessName || 'OPAL LINE JEWELS'}</div>
                <div className="text-[11px] opacity-90">FINE SILVER</div>
              </div>
              <div className="text-right text-[11px]">
                {business.businessGstin ? <div>GSTIN {business.businessGstin}</div> : null}
                {business.businessAddress ? <div>{business.businessAddress}</div> : null}
              </div>
            </div>
            <div className="px-4 py-3 text-xs">
              <div className="mb-2 flex justify-between font-semibold tracking-widest">
                <span>{invoice.billType === 'estimate' ? 'ESTIMATE' : 'TAX INVOICE'}</span>
                <span className="font-normal tracking-normal">{invoice.number} · {invoice.date ? new Date(invoice.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''}</span>
              </div>
              <div className="mb-2">Billed to: {invoice.customer}</div>
              <table className="w-full">
                <thead><tr className="bg-[#0f6b56] text-left text-white"><th className="px-2 py-1">#</th><th className="px-2 py-1">Product</th><th className="px-2 py-1">HUID</th><th className="px-2 py-1 text-right">Net wt</th><th className="px-2 py-1 text-right">Amount</th></tr></thead>
                <tbody>
                  {invoice.items.map((item, i) => (
                    <tr key={`${item.sku}-${i}`} className="border-b">
                      <td className="px-2 py-1">{i + 1}</td>
                      <td className="px-2 py-1">{item.product}</td>
                      <td className="px-2 py-1">{item.huid}</td>
                      <td className="px-2 py-1 text-right">{Number(item.weight ?? 0).toFixed(2)}</td>
                      <td className="px-2 py-1 text-right">{formatCurrency(item.amount, { decimals: true })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mt-2 text-right">CGST {formatCurrency(gstHalf, { decimals: true })} · SGST {formatCurrency(Number(invoice.gstAmount ?? 0) - gstHalf, { decimals: true })} · Discount − {formatCurrency(invoice.discount, { decimals: true })}</div>
              <div className="mt-2 flex justify-end"><div className="bg-[#0f6b56] px-3 py-1 font-semibold text-white">Total {formatCurrency(invoice.grandTotal, { decimals: true })}</div></div>
              {(qr || barcode) ? (
                <div className="mt-3 flex items-end justify-between">
                  {qr ? <div className="w-20 text-center text-[10px]" dangerouslySetInnerHTML={{ __html: `${qr}<div>Scan to view this invoice online</div>` }} /> : <span />}
                  {barcode ? <div className="w-40 text-center text-[10px]" dangerouslySetInnerHTML={{ __html: `${barcode}<div>${invoice.number}</div>` }} /> : null}
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <div className="text-[11px] font-medium tracking-wide text-muted-foreground">SHOW ON INVOICE</div>
            <div className="grid grid-cols-2 gap-1">
              {(['both', 'qr', 'barcode', 'none'] as InvoiceShowMode[]).map((mode) => (
                <Button key={mode} size="sm" variant={show === mode ? 'default' : 'outline'} onClick={() => setShow(mode)}>{mode === 'both' ? 'Both' : mode === 'qr' ? 'QR' : mode === 'barcode' ? 'Barcode' : 'None'}</Button>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">QR opens the invoice link. Barcode holds the invoice number for return and reprint.</p>
            <Button variant="outline" size="sm" onClick={() => printInvoice('a4')}><Printer className="h-3.5 w-3.5" /> Print A4 invoice</Button>
            <Button variant="outline" size="sm" onClick={() => printInvoice('80mm')}><Printer className="h-3.5 w-3.5" /> Print 80mm bill</Button>
            <Button variant="outline" size="sm" onClick={() => void downloadPdf()}>Download PDF</Button>
            <Button variant="outline" size="sm" onClick={() => void sendWhatsApp()}>Send on WhatsApp</Button>
            <Button variant="outline" size="sm" onClick={() => void copyLink()}>Copy invoice link</Button>
            <Button variant="outline" size="sm" onClick={printLabels}>Print item barcode labels</Button>
          </div>
        </div>
      ) : null}
    </AppDialog>
  )
}

function AddressRow({ addr, onChange }: { addr: SaleAddress; onChange: (addr: SaleAddress) => void }) {
  const set = (patch: Partial<SaleAddress>) => onChange({ ...addr, ...patch })
  return (
    <div className="grid grid-cols-5 gap-2">
      <div>
        <Label className="text-[11px] text-muted-foreground">Address</Label>
        <Input className="h-8 text-xs" value={addr.address1} onChange={(e) => set({ address1: e.target.value })} placeholder="Street address" />
      </div>
      <div>
        <Label className="text-[11px] text-muted-foreground">City</Label>
        <Input className="h-8 text-xs" value={addr.city} onChange={(e) => set({ city: e.target.value })} placeholder="City" />
      </div>
      <div>
        <Label className="text-[11px] text-muted-foreground">State</Label>
        <Input className="h-8 text-xs" value={addr.province} onChange={(e) => set({ province: e.target.value })} placeholder="State" />
      </div>
      <div>
        <Label className="text-[11px] text-muted-foreground">PIN</Label>
        <Input className="h-8 text-xs" value={addr.zip} onChange={(e) => set({ zip: e.target.value })} placeholder="PIN" />
      </div>
      <div>
        <Label className="text-[11px] text-muted-foreground">Country</Label>
        <Input className="h-8 text-xs" value={addr.country} onChange={(e) => set({ country: e.target.value })} placeholder="Country" />
      </div>
    </div>
  )
}
