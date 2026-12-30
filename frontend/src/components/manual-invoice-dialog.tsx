import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Loader2, Plus, ScanBarcode, Trash2 } from 'lucide-react'
import { toast } from '@/components/ui/confirm'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { AppDialog } from '@/components/ui/app-dialog'
import { DialogFooter } from '@/components/ui/dialog'
import { CustomerPicker, type CustomerHit } from '@/components/customer-picker'
import { dbApi } from '@/lib/api'
import { formatCurrency } from '@/lib/format'
import { useSilverRate } from '@/lib/silver-rate-context'
import { lineAmount, invoiceDiscountTotal, invoiceTotalsPreview } from '@/lib/invoicePricing'
import { additiveVariantSalePrice } from '@/lib/variantSalePricing'
import { applyInvoiceScan, emptyInvoiceLine, invoiceStockError, lineFromSellable, type InvoiceDraftLine } from '@/lib/invoiceScan'
import { flattenSellableItems, resolveSellableByCode, searchSellableItems, sellableItemValue, type SellableItem } from '@/lib/sellableItems'
import { productDropdownVisible } from '@/lib/productPicker'
import type { Invoice, Product } from '@/types'

/** Sentinel: the line's product is typed by hand, not picked from the catalogue. */
const CUSTOM_SKU = '__custom__'

/** One editable line. Stock, discount and HUID live on the shared scan line. */
type DraftLine = InvoiceDraftLine

function emptyLine(): DraftLine {
  return emptyInvoiceLine()
}

/** Total billable weight for a line = per-piece net weight × qty. */
function lineTotalWeight(line: DraftLine): number {
  const net = Number(line.netWeight) || 0
  const qty = Math.max(1, Math.floor(Number(line.qty) || 1))
  return net * qty
}

/** True when the line bills at a fixed ₹/pc instead of by weight. */
function isPieceRateLine(line: DraftLine): boolean {
  return Number(line.pieceRate) > 0
}

interface DraftForm {
  customer: string
  customerEmail: string
  customerPhone: string
  buyerGstin: string
  paymentMethod: string
  paymentStatus: string
  status: string
  gst: string
}

function emptyForm(): DraftForm {
  return {
    customer: '', customerEmail: '', customerPhone: '', buyerGstin: '',
    paymentMethod: 'Cash', paymentStatus: 'pending', status: 'issued',
    gst: '3',
  }
}

export interface ManualInvoiceDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Pre-fill the buyer, e.g. when billing from a specific order. */
  initialCustomer?: string
  initialCustomerPhone?: string
  /** Called with the row the server returned, after it has been created. */
  onCreated?: (invoice: Invoice) => void
}

/**
 * Bill a walk-in or phone sale straight to an invoice — no sales order needed.
 *
 * The silver rate comes from Silver Rate Management (authoritative, read-only)
 * and every total is computed with the SAME per-gram maths the server uses
 * (`lib/invoicePricing` mirrors `normalizeInvoiceItems`), so the preview equals
 * what gets stored. Each line carrying a SKU deducts stock; hand-typed lines
 * leave stock alone. The server mints the invoice number.
 *
 * Opened from the Sales Invoices "New Invoice" button (the Sales Orders page
 * no longer raises invoices directly — it links to the invoice it raised).
 */
export function ManualInvoiceDialog({
  open,
  onOpenChange,
  initialCustomer,
  initialCustomerPhone,
  onCreated,
}: ManualInvoiceDialogProps) {
  const { rate: silverRate } = useSilverRate()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [products, setProducts] = useState<Product[]>([])
  /**
   * The catalogue FLATTENED into selectable rows: one per product, one per
   * variant — the shared shape every sales picker (Bookings, this dialog, the
   * manual order form) selects from, so a variant code is a row of its own.
   */
  const sellables = useMemo(() => flattenSellableItems(products), [products])
  /** Rows returned by the SERVER search — not merged into `products`, so a
   * catalogue that cannot satisfy a query locally never re-triggers itself. */
  const [serverHits, setServerHits] = useState<Product[]>([])
  const serverSellables = useMemo(() => flattenSellableItems(serverHits), [serverHits])
  const [productQuery, setProductQuery] = useState('')
  /** The rows currently listed under the search box (capped at 20). */
  const [hits, setHits] = useState<SellableItem[]>([])
  // Tracks the query whose results are in hits, so the spinner is
  // derived (not set synchronously in the search effect).
  const [resolvedProductQuery, setResolvedProductQuery] = useState('')
  /**
   * The ONE line row whose product input owns the search. Every row renders
   * the same picker, so without this a single shared query opened the
   * suggestion list under every row at once (typing in line #3 used to drop
   * the list under #1, #2 and #3 together).
   */
  const [activeProductRow, setActiveProductRow] = useState<number | null>(null)
  const [form, setForm] = useState<DraftForm>(emptyForm)
  const [lines, setLines] = useState<DraftLine[]>([emptyLine()])
  const [scanCode, setScanCode] = useState('')
  const [scanNote, setScanNote] = useState('')
  const scanRef = useRef<HTMLInputElement>(null)
  const productToken = useRef(0)

  // Managed rate per gram; 0 until the provider loads (blocks submit below).
  const ratePerGram = silverRate?.rate ?? 0

  // Reset the form each time the dialog opens so a stale draft (or the previous
  // order's pre-fill) never leaks into the next invoice.
  useEffect(() => {
    if (!open) return
    // Defer the setState out of the effect body (react/set-state-in-effect).
    queueMicrotask(() => {
      setError('')
      setProductQuery('')
      setHits([])
      setServerHits([])
      setActiveProductRow(null)
      setScanCode('')
      setScanNote('')
      setForm({ ...emptyForm(), customer: initialCustomer ?? '', customerPhone: initialCustomerPhone ?? '' })
      setLines([emptyLine()])
    })
    const focusScan = window.setTimeout(() => scanRef.current?.focus(), 50)
    return () => window.clearTimeout(focusScan)
  }, [open, initialCustomer, initialCustomerPhone])

  // Seed the product search with the full catalogue on first open so the
  // dropdown is browsable before the user types.
  useEffect(() => {
    if (!open || products.length > 0) return
    dbApi.getProducts().then((all) => {
      setProducts(all)
      setHits(flattenSellableItems(all).slice(0, 20))
    }).catch(() => setProducts([]))
  }, [open, products.length])

  // Debounced search over the FLATTENED catalogue with a stale-guard: a
  // variant is found by its own SKU, its own name or its parent's name. Only
  // when nothing local matches does the server get asked (it searches variant
  // codes too, so a code the list has not loaded still resolves).
  useEffect(() => {
    if (!open) return
    const q = productQuery.trim()
    if (q === '') {
      // Defer the reset out of the effect body (react/set-state-in-effect).
      queueMicrotask(() => {
        setHits(sellables.slice(0, 20))
        setResolvedProductQuery('')
      })
      return
    }
    const local = searchSellableItems(sellables, q)
    if (local.length > 0) {
      // Defer out of the effect body (react/set-state-in-effect).
      queueMicrotask(() => {
        setHits(local.slice(0, 20))
        setResolvedProductQuery(q)
      })
      return
    }
    const t = window.setTimeout(() => {
      const token = ++productToken.current
      dbApi.searchProducts(q).then((rows) => {
        if (token !== productToken.current) return // stale — a newer query won
        setServerHits(rows)
        setHits(flattenSellableItems(rows).slice(0, 20))
        setResolvedProductQuery(q)
      }).catch(() => {
        if (token !== productToken.current) return
        setHits([])
        setResolvedProductQuery(q)
      })
    }, 250)
    return () => window.clearTimeout(t)
  }, [productQuery, open, sellables])

  // Derived: a non-empty query is "searching" until its results have landed.
  const searchingProducts = productQuery.trim() !== '' && productQuery.trim() !== resolvedProductQuery

  const setLine = (index: number, patch: Partial<DraftLine>) =>
    setLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)))

  const removeLine = (index: number) => {
    // Dropping a row must not leave its dropdown pointing at a row index that
    // no longer exists.
    setActiveProductRow(null)
    setLines((prev) => (prev.length === 1 ? [emptyLine()] : prev.filter((_, i) => i !== index)))
  }

  /**
   * Picking a row prefills its identity and the numbers that drive the price,
   * including the variant's EX-GST add-on. A Piece Rate row switches the line
   * onto its fixed ₹/pc — no weight, no making charge — so the taxable amount
   * is `fixed × qty ÷ 1.03 + addOn × qty`, exactly as the server stores it.
   */
  const pickProduct = (index: number, value: string) => {
    if (value === CUSTOM_SKU) {
      setLine(index, { sku: '', product: '', productId: '', variantId: '', netWeight: '', makingCharge: '', pieceRate: '', priceAdjustment: '', stock: null, discount: '', huid: '' })
      return
    }
    // The row may have come from the loaded catalogue or from a server search.
    const item =
      sellables.find((s) => sellableItemValue(s) === value) ??
      serverSellables.find((s) => sellableItemValue(s) === value)
    if (!item) return
    const name = item.variantName ? `${item.productName} - ${item.variantName}` : item.productName
    if (item.stock != null && item.stock <= 0) {
      setScanNote(`${name} is out of stock`)
      return
    }
    setLine(index, lineFromSellable(item))
  }

  const handleScan = async () => {
    const code = scanCode.trim()
    setScanCode('')
    if (!code) return
    let found = resolveSellableByCode([...sellables, ...serverSellables], code)
    if (!found) {
      try {
        const rows = await dbApi.searchProducts(code)
        found = resolveSellableByCode(flattenSellableItems(rows), code)
      } catch {
        found = null
      }
    }
    if (!found) {
      setScanNote(`No product matches "${code}"`)
      scanRef.current?.focus()
      return
    }
    const result = applyInvoiceScan(lines, found)
    setLines(result.lines)
    setScanNote(result.error ?? `Added ${found.sku}`)
    scanRef.current?.focus()
  }

  // Customer autofetch: picking an existing customer fills their contact block.
  const onCustomerPicked = (hit: CustomerHit) => {
    setForm((f) => ({
      ...f,
      customer: hit.name ?? '',
      customerPhone: hit.phone ?? '',
      customerEmail: hit.email ?? '',
    }))
  }

  const totals = useMemo(() => {
    const filled = lines.filter((l) => l.sku.trim() !== '' || l.product.trim() !== '')
    const priced = filled.map((l) => {
      const qty = Math.max(1, Math.floor(Number(l.qty) || 1))
      const additive = l.additiveVariant
        ? additiveVariantSalePrice({
            silverRate: ratePerGram,
            qty,
            parentWeight: l.parentNetWeight,
            parentMaking: l.parentMakingCharge,
            variantWeight: l.variantNetWeight,
            variantMaking: l.variantMakingCharge,
          })
        : null
      return {
        weight: additive ? additive.weight : lineTotalWeight(l),
        silverRatePerGram: ratePerGram,
        makingChargePerGram: Number(l.makingCharge) || 0,
        makingValue: additive ? additive.making : undefined,
        // A Piece Rate line bills fixed × qty ÷ 1.03 + addOn × qty; weight and
        // rates are ignored there (the server applies the same rule).
        pieceRate: isPieceRateLine(l) ? Number(l.pieceRate) : undefined,
        qty,
        priceAdjustment: Number(l.priceAdjustment) || 0,
      }
    })
    const discount = invoiceDiscountTotal(0, filled.map((l) => Number(l.discount) || 0))
    return invoiceTotalsPreview(priced, Number(form.gst) || 0, discount)
  }, [lines, form.gst, ratePerGram])

  const stockError = useMemo(() => invoiceStockError(lines), [lines])

  const submit = async () => {
    const customer = form.customer.trim()
    if (!customer) { setError('Customer name is required'); return }
    const usable = lines.filter((l) => l.sku.trim() !== '' || l.product.trim() !== '')
    if (usable.length === 0) { setError('Add at least one line item'); return }
    const overStock = invoiceStockError(usable)
    if (overStock) { setError(overStock); return }
    // Only a weight-based line needs the managed rate: a Piece Rate line bills
    // its fixed ₹/pc whether or not silver is quoted today.
    const needsRate = usable.some((l) => !isPieceRateLine(l))
    if (needsRate && !(ratePerGram > 0)) { setError('Silver rate is not loaded yet — set it in Silver Rate Management.'); return }
    setSaving(true)
    setError('')
    try {
      const payload = {
        customer,
        customerEmail: form.customerEmail.trim() || null,
        customerPhone: form.customerPhone.trim() || null,
        buyerGstin: form.buyerGstin.trim() || null,
        paymentMethod: form.paymentMethod.trim() || null,
        paymentStatus: form.paymentStatus,
        status: form.status,
        gst: Number(form.gst) || 0,
        discount: 0,
        date: new Date().toISOString(),
        // Intentionally no per-line `tax`: the server derives it from each
        // line's taxable amount and the header GST rate above. A stale/tampered
        // client value can never reach sales_invoice_items.
        items: usable.map((l) => {
          const qty = Math.max(1, Math.floor(Number(l.qty) || 1))
          const piece = isPieceRateLine(l)
          // Piece-rate lines carry no weight/rates — the fixed price is the
          // whole calculation, and weight 0 stops the server re-deriving a
          // silver amount over it (it applies the same fixed-rate rule back).
          const additive = !piece && l.additiveVariant
            ? additiveVariantSalePrice({
                silverRate: ratePerGram,
                qty,
                parentWeight: l.parentNetWeight,
                parentMaking: l.parentMakingCharge,
                variantWeight: l.variantNetWeight,
                variantMaking: l.variantMakingCharge,
              })
            : null
          const weight = piece ? 0 : additive ? additive.weight : lineTotalWeight(l)
          const making = piece ? 0 : Number(l.makingCharge) || 0
          return {
            product: l.product.trim(),
            sku: l.sku.trim(),
            // Catalogue identity: the invoice keeps pointing at the exact
            // product/variant its stock was drawn from (`variant_id` is the
            // column that survives; productId is dropped server-side).
            productId: l.productId || undefined,
            variantId: l.variantId || undefined,
            // Durable EX-GST delta from the picked variant. The server
            // snapshots it on the invoice line and adds it directly to the
            // taxable amount once — never add it to the picked effective price
            // again.
            priceAdjustment: Number(l.priceAdjustment) || 0,
            qty,
            weight,
            // The server overwrites the rate with the managed value; sending it
            // keeps the payload self-describing for logs and for the preview
            // matching the stored row.
            silverRate: piece ? 0 : ratePerGram,
            makingCharge: making,
            ...(additive ? { makingValue: additive.making, silverValue: additive.silver } : {}),
            discount: Math.max(0, Number(l.discount) || 0),
            huid: l.huid.trim() || null,
            amount: lineAmount({
              weight,
              silverRatePerGram: ratePerGram,
              makingChargePerGram: making,
              makingValue: additive ? additive.making : undefined,
              pieceRate: piece ? Number(l.pieceRate) : undefined,
              qty,
              priceAdjustment: Number(l.priceAdjustment) || 0,
            }),
          }
        }),
      }
      // No number in the payload — the server mints the next invoice number.
      const created = await dbApi.create<Invoice>('invoices', payload)
      toast.success(`Invoice ${created.number} created`)
      onOpenChange(false)
      onCreated?.(created)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create invoice')
    } finally {
      setSaving(false)
    }
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={(next) => { if (!next) onOpenChange(false) }}
      size="xl"
      title="New Sales Invoice"
      description="Bill a walk-in or phone sale directly — no sales order needed. The invoice number is minted automatically; each line with a SKU deducts stock."
      footer={
        <DialogFooter className="flex-wrap gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={() => void submit()} disabled={saving || Boolean(stockError)}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Create invoice
          </Button>
        </DialogFooter>
      }
    >
      <div className="space-y-4 text-sm">
        {error ? (
          <div className="rounded-md border border-danger-200 bg-danger-50 px-3 py-2 text-xs text-danger-700">{error}</div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Customer *">
            <CustomerPicker
              onPick={onCustomerPicked}
              onNameChange={(name) => setForm((f) => ({ ...f, customer: name }))}
              disabled={saving}
            />
          </Field>
          <Field label="Phone">
            <Input value={form.customerPhone} onChange={(e) => setForm((f) => ({ ...f, customerPhone: e.target.value }))} />
          </Field>
          <Field label="Email"><Input type="email" value={form.customerEmail} onChange={(e) => setForm((f) => ({ ...f, customerEmail: e.target.value }))} /></Field>
          <Field label="Buyer GSTIN (optional)"><Input value={form.buyerGstin} onChange={(e) => setForm((f) => ({ ...f, buyerGstin: e.target.value.toUpperCase() }))} placeholder="e.g. 27AAAAA0000A1Z5" maxLength={15} /></Field>
        </div>

        <div className="rounded-md border border-primary/40 bg-primary/5 px-3 py-2.5">
          <label className="block space-y-1.5">
            <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-primary">
              <ScanBarcode className="h-4 w-4" />
              Scan SKU
            </span>
            <Input
              ref={scanRef}
              value={scanCode}
              onChange={(e) => setScanCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                void handleScan()
              }}
              placeholder="Scan or type a SKU and press Enter"
              aria-label="Scan SKU"
              autoFocus
              disabled={saving}
              className="bg-background"
            />
          </label>
          {scanNote ? <p className={`mt-1.5 text-[11px] ${scanNote.startsWith('Added') ? 'text-muted-foreground' : 'text-danger-700'}`}>{scanNote}</p> : null}
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Line items</p>
            <Button variant="outline" size="sm" onClick={() => setLines((prev) => [...prev, emptyLine()])}>
              <Plus className="h-3.5 w-3.5" /> Add line
            </Button>
          </div>
          <div className="overflow-x-auto rounded-md border border-border/60">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/60 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="min-w-[210px] px-3 py-2 font-medium">Product / SKU</th>
                  <th className="w-28 px-2 py-2 font-medium">HUID</th>
                  <th className="w-20 px-2 py-2 text-right font-medium">Qty</th>
                  <th className="w-24 px-2 py-2 text-right font-medium">Discount</th>
                  <th className="w-24 px-2 py-2 text-right font-medium">Stock</th>
                  <th className="w-28 px-2 py-2 text-right font-medium">Net wt / pc</th>
                  <th className="w-28 px-2 py-2 text-right font-medium">Rate / gm</th>
                  <th className="w-28 px-2 py-2 text-right font-medium">Making / gm</th>
                  <th className="w-24 px-2 py-2 text-right font-medium">Amount</th>
                  <th className="w-10 px-2 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, index) => {
                  const weight = lineTotalWeight(line)
                  const piece = isPieceRateLine(line)
                  const qty = Math.max(1, Math.floor(Number(line.qty) || 1))
                  const addOn = Number(line.priceAdjustment) || 0
                  const additive = !piece && line.additiveVariant
                    ? additiveVariantSalePrice({
                        silverRate: ratePerGram,
                        qty,
                        parentWeight: line.parentNetWeight,
                        parentMaking: line.parentMakingCharge,
                        variantWeight: line.variantNetWeight,
                        variantMaking: line.variantMakingCharge,
                      })
                    : null
                  const preview = lineAmount({
                    weight: additive ? additive.weight : weight,
                    silverRatePerGram: ratePerGram,
                    makingChargePerGram: Number(line.makingCharge) || 0,
                    makingValue: additive ? additive.making : undefined,
                    pieceRate: piece ? Number(line.pieceRate) : undefined,
                    qty,
                    priceAdjustment: addOn,
                  })
                  return (
                    <tr key={index} className="border-b border-border/40 last:border-0">
                      <td className="px-2 py-1.5">
                        {/* ONE row owns the picker: `activeProductRow` decides
                            whose list is open, so typing here can never open
                            its neighbours'. The list is rendered IN FLOW under
                            this row's input — as an `absolute` overlay it was
                            clipped by the table's `overflow-x-auto` wrapper
                            (which computes `overflow-y: auto`) and never
                            appeared, while still growing only this row. */}
                        <div className="relative">
                          <Input
                            value={line.sku ? `${line.product} (${line.sku})` : line.product}
                            onChange={(e) => {
                              const v = e.target.value
                              // Typing clears the picked row (back to a hand line)
                              // and re-runs the product search.
                              setLine(index, {
                                product: v,
                                sku: '',
                                productId: '',
                                variantId: '',
                                netWeight: '',
                                makingCharge: '',
                                pieceRate: '',
                                priceAdjustment: '',
                                stock: null,
                                discount: '',
                                huid: '',
                              })
                              setActiveProductRow(index)
                              setProductQuery(v)
                            }}
                            onFocus={() => {
                              // Moving to another row hands it the search — and
                              // drops the previous row's query, so its results
                              // can never be listed under this input.
                              if (activeProductRow !== index) setProductQuery('')
                              setActiveProductRow(index)
                            }}
                            onBlur={() => setActiveProductRow(null)}
                            onKeyDown={(e) => {
                              if (e.key !== 'Escape') return
                              e.preventDefault()
                              setProductQuery('')
                              setActiveProductRow(null)
                            }}
                            placeholder="Search name or SKU…"
                            className="h-8 text-xs"
                            aria-label="Search products"
                          />
                          {productDropdownVisible({
                            activeRow: activeProductRow,
                            rowIndex: index,
                            query: productQuery,
                            hasHits: hits.length > 0,
                            searching: searchingProducts,
                          }) ? (
                            <div className="relative z-10 mt-1 max-h-32 w-full overflow-auto rounded-md border border-border/60 bg-card p-1 shadow-md">
                              {searchingProducts && hits.length === 0 ? (
                                <p className="flex items-center gap-2 px-2 py-1 text-[11px] text-muted-foreground">
                                  <Loader2 className="h-3 w-3 animate-spin" /> Searching…
                                </p>
                              ) : (
                                hits.map((item) => (
                                  <button
                                    key={sellableItemValue(item)}
                                    type="button"
                                    // Keep focus on the input so `onBlur` cannot
                                    // close the list before this click lands.
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() => {
                                      pickProduct(index, sellableItemValue(item))
                                      setProductQuery('')
                                      setActiveProductRow(null)
                                    }}
                                    className="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-[11px] transition-colors hover:bg-muted"
                                  >
                                    {/* The label already carries the variant's
                                        code — `silver toy - red (OL-GIF-001-RED)`. */}
                                    <span className="truncate">{item.label}</span>
                                    {item.pricingType === 'piece_rate' && item.fixedPieceRate != null ? (
                                      <span className="shrink-0 rounded bg-emerald-100 px-1 text-[9px] font-semibold text-emerald-700">
                                        fixed ₹{item.fixedPieceRate}/pc
                                      </span>
                                    ) : null}
                                  </button>
                                ))
                              )}
                            </div>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-2 py-1.5">
                        <Input value={line.huid} onChange={(e) => setLine(index, { huid: e.target.value })} aria-label={`HUID for line ${index + 1}`} placeholder="HUID" className="h-8 text-xs" maxLength={32} />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input type="number" min="1" value={line.qty} onChange={(e) => setLine(index, { qty: e.target.value })} aria-label={`Qty for line ${index + 1}`} className="h-8 text-right text-xs" />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input type="number" min="0" step="0.01" value={line.discount} onChange={(e) => setLine(index, { discount: e.target.value })} aria-label={`Discount for line ${index + 1} (₹)`} className="h-8 text-right text-xs" />
                      </td>
                      <td className="px-2 py-1.5 text-right text-xs tabular-nums">
                        {line.stock == null ? <span className="text-muted-foreground">—</span> : line.stock <= 0 ? <span className="text-danger-700">Out of stock</span> : <span className="text-muted-foreground">{line.stock}</span>}
                      </td>
                      <td className="px-2 py-1.5">
                        {/* A Piece Rate line bills its fixed price: weight is not
                            part of the calculation, so the field is inert. */}
                        <Input type="number" min="0" step="0.001" value={piece ? '' : line.netWeight} disabled={piece} onChange={(e) => setLine(index, { netWeight: e.target.value })} aria-label={`Net weight per piece for line ${index + 1} (g)`} className="h-8 text-right text-xs" />
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums text-xs text-muted-foreground">
                        {piece
                          ? <span className="text-emerald-700">₹{Number(line.pieceRate)} / pc</span>
                          : ratePerGram > 0 ? ratePerGram.toFixed(2) : '—'}
                        {addOn > 0 ? (
                          <span className="mt-0.5 block text-[10px] font-semibold text-violet-700">+₹{addOn} ex-GST add-on</span>
                        ) : null}
                      </td>
                      <td className="px-2 py-1.5">
                        <Input type="number" min="0" step="0.01" value={piece ? '' : line.makingCharge} disabled={piece} onChange={(e) => setLine(index, { makingCharge: e.target.value })} aria-label={`Making charge for line ${index + 1} (₹/g)`} className="h-8 text-right text-xs" />
                      </td>
                      <td
                        className="px-2 py-1.5 text-right tabular-nums text-xs"
                        title={
                          piece
                            ? `${qty} × (₹${Number(line.pieceRate)} ÷ 1.03${addOn > 0 ? ` + ₹${addOn} add-on` : ''}) (fixed piece rate)`
                            : weight > 0
                              ? `${weight.toFixed(3)} gm × (₹${ratePerGram.toFixed(2)} + making)${addOn > 0 ? ` + ${qty} × ₹${addOn} ex-GST add-on` : ''}`
                              : undefined
                        }
                      >
                        {formatCurrency(preview)}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        <Button variant="ghost" size="icon-sm" onClick={() => removeLine(index)} aria-label="Remove line">
                          <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {stockError ? <p className="mt-1.5 text-[11px] text-danger-700">{stockError}</p> : null}
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            Rate / gm is locked to the managed silver rate; a Piece Rate product bills its fixed ₹/pc instead (weight
            and making are not part of that calculation). A picked variant's "Add to price (₹)" is EX-GST: the
            taxable amount includes add-on × qty directly (or fixed × qty ÷ 1.03 + add-on × qty for Piece Rate), and
            the header GST is charged on top of that subtotal.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid grid-cols-2 gap-3">
            <Field label="GST (%)">
              <Input type="number" min="0" step="0.01" value={form.gst} onChange={(e) => setForm((f) => ({ ...f, gst: e.target.value }))} />
            </Field>
            <Field label="Payment method">
              <Select
                aria-label="Payment method"
                options={[
                  { value: 'Cash', label: 'Cash' },
                  { value: 'UPI', label: 'UPI' },
                  { value: 'Card', label: 'Card' },
                  { value: 'Split', label: 'Split' },
                ]}
                value={form.paymentMethod}
                onValueChange={(v) => setForm((f) => ({ ...f, paymentMethod: v }))}
              />
            </Field>
            <Field label="Payment status">
              <Select
                options={[
                  { value: 'pending', label: 'Pending' },
                  { value: 'partial', label: 'Partial' },
                  { value: 'paid', label: 'Paid' },
                ]}
                value={form.paymentStatus}
                onValueChange={(v) => setForm((f) => ({ ...f, paymentStatus: v }))}
              />
            </Field>
            <Field label="Invoice status">
              <Select
                options={[
                  { value: 'issued', label: 'Issued' },
                  { value: 'draft', label: 'Draft' },
                  { value: 'paid', label: 'Paid' },
                ]}
                value={form.status}
                onValueChange={(v) => setForm((f) => ({ ...f, status: v }))}
              />
            </Field>
          </div>
          <div className="space-y-1 self-start rounded-md border border-border/60 p-3 text-sm">
            <div className="flex justify-between"><span className="text-muted-foreground">Subtotal</span><span className="tabular-nums">{formatCurrency(totals.subtotal)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">GST ({totals.gstRate}%)</span><span className="tabular-nums">{formatCurrency(totals.gstAmount)}</span></div>
            {totals.discount > 0 ? (
              <div className="flex justify-between"><span className="text-muted-foreground">Discount</span><span className="tabular-nums">− {formatCurrency(totals.discount)}</span></div>
            ) : null}
            <div className="flex justify-between border-t border-border/60 pt-1 font-semibold"><span>Grand total</span><span className="tabular-nums">{formatCurrency(totals.grandTotal, { decimals: true })}</span></div>
          </div>
        </div>
      </div>
    </AppDialog>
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
