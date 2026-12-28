import type { PurchaseInvoiceInput } from '@/types'
import type { SellableItem } from '@/lib/sellableItems'
import { stockWeightOnHand } from '@/lib/purchaseCost'
import { istDateKey } from '@/lib/format'
import { escapeHtml } from '@/lib/utils'

/**
 * Purchase Entry maths and the bodies sent to the existing create routes.
 *
 * Money matches the server: a line is qty × Cost, and the invoice tax is a
 * rupee amount the server splits into CGST+SGST or IGST. Cost opens from the
 * product's Pur base cost and can be edited on this bill only. Bill type,
 * notes, and return reason are print-only. Payment method, card / UPI / bank
 * detail, Credit, and payment status are saved.
 */

/** Same rounding the purchase routes use (`Math.round(n * 100) / 100`). */
export function purchaseMoney(value: number): number {
  return Math.round(value * 100) / 100
}

export interface PurchaseEntryLine {
  product: string
  sku: string
  productId: string | null
  variantId: string | null
  pricingType: '' | 'piece_rate' | 'weight_based'
  /** ₹/pc. Used only when the line is piece-rate. */
  price: string
  qty: string
  /** Total grams on the line: qty × product net weight. */
  weight: string
  /** ₹/g on a weight line. Unused once Cost is entered. */
  rate: string
  /** Unit cost for this bill. Opens from Pur base cost. */
  cost: string
  /** Percents. Their sum is the GST rate; the payload sends the rupee tax. */
  cgstPercent: string
  sgstPercent: string
}

export function isPurchaseLineFilled(line: Pick<PurchaseEntryLine, 'sku' | 'product'>): boolean {
  return line.sku.trim() !== '' || line.product.trim() !== ''
}

export function purchaseLineQty(qty: string): number {
  return Math.max(1, Math.floor(Number(qty) || 1))
}

/** A typed purchase quantity: a whole number of 1 or more. Blank, 0 and decimals fail. */
export function parsePurchaseQty(qty: string): number | null {
  const trimmed = qty.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < 1) return null
  return n
}

export function formatPurchaseStockLimit(available: number): string {
  return `Only ${available} available.`
}

export interface PurchaseQtyLine {
  key: string
  sku: string
  product: string
  productId: string | null
  variantId: string | null
  qty: string
}

export interface PurchaseQtyFeedback {
  tone: 'valid' | 'invalid'
  message: string
}

/**
 * Live quantity check for a purchase line.
 *
 * A filled line is valid when the quantity is a whole number of at least 1 and
 * does not exceed the stock still free on that product or variant. Earlier
 * lines of the same item use up that stock first, so two lines cannot each
 * take the last pieces. A line with no catalogue stock figure is checked only
 * for a valid quantity.
 */
export function purchaseQtyFeedback(
  lines: PurchaseQtyLine[],
  sellables: Array<{ sku: string; productId: string; variantId: string | null; stock: number | null }>,
  opts?: { limitToStock?: boolean },
): Record<string, PurchaseQtyFeedback> {
  const limitToStock = opts?.limitToStock !== false
  const feedback: Record<string, PurchaseQtyFeedback> = {}
  const committed = new Map<string, number>()
  for (const line of lines) {
    if (!isPurchaseLineFilled(line)) continue
    const qty = parsePurchaseQty(line.qty)
    if (qty == null) {
      feedback[line.key] = { tone: 'invalid', message: 'Enter a whole quantity of 1 or more.' }
      continue
    }
    const item = sellables.find((row) => row.sku === line.sku)
      ?? sellables.find((row) => row.productId === line.productId && (row.variantId ?? null) === (line.variantId ?? null))
    const stock = item?.stock
    if (!limitToStock || stock == null || !Number.isFinite(stock)) {
      feedback[line.key] = { tone: 'valid', message: '' }
      continue
    }
    const bucket = line.variantId ? `${line.productId ?? item?.productId ?? ''}::${line.variantId}` : (line.productId ?? item?.productId ?? line.sku)
    const already = committed.get(bucket) ?? 0
    const available = Math.max(0, Math.floor(stock) - already)
    if (qty > available) {
      feedback[line.key] = { tone: 'invalid', message: formatPurchaseStockLimit(available) }
      committed.set(bucket, already + qty)
      continue
    }
    committed.set(bucket, already + qty)
    feedback[line.key] = { tone: 'valid', message: '' }
  }
  return feedback
}

export function firstPurchaseQtyError(feedback: Record<string, PurchaseQtyFeedback>): string {
  for (const row of Object.values(feedback)) {
    if (row.tone === 'invalid') return row.message
  }
  return ''
}

function percent(value: string): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return n
}

/** Line amount before GST: quantity × the bill's unit Cost. */
export function purchaseEntryLineCost(line: PurchaseEntryLine, _sellables?: SellableItem[]): number {
  const qty = parsePurchaseQty(line.qty) ?? 0
  const unit = Number(line.cost)
  if (qty <= 0 || !Number.isFinite(unit) || unit < 0) return 0
  return purchaseMoney(qty * unit)
}

/** Line grams stored with the purchase: qty × product net weight. */
export function purchaseEntryLineWeight(line: Pick<PurchaseEntryLine, 'qty' | 'weight'>, netWeight?: number | null): number {
  const qty = parsePurchaseQty(line.qty) ?? 0
  if (netWeight != null) return stockWeightOnHand(qty, netWeight)
  return Number(line.weight) || 0
}

/** Rupee GST from the line's CGST% + SGST%. */
export function purchaseEntryLineTax(cost: number, cgstPercent: string, sgstPercent: string): number {
  const rate = percent(cgstPercent) + percent(sgstPercent)
  if (rate <= 0 || cost <= 0) return 0
  return purchaseMoney((cost * rate) / 100)
}

/**
 * Missing GSTIN is intra-state. That is the same rule as `splitInputGst`:
 * the server cannot tell the states apart, so it splits the tax in half.
 */
export function purchaseIsIntraState(supplierGstin: string, businessGstin: string): boolean {
  const supplier = supplierGstin.trim().slice(0, 2)
  const business = businessGstin.trim().slice(0, 2)
  if (!/^\d{2}$/.test(supplier) || !/^\d{2}$/.test(business)) return true
  return supplier === business
}

export interface PurchaseEntryTotals {
  items: number
  /** Pre-tax value. Discount is not stored, so it is always 0. */
  value: number
  discount: 0
  tax: number
  cgst: number
  sgst: number
  igst: number
  grandTotal: number
}

export function purchaseEntryTotals(
  lines: PurchaseEntryLine[],
  sellables: SellableItem[],
  intraState: boolean,
): PurchaseEntryTotals {
  const usable = lines.filter(isPurchaseLineFilled)
  let value = 0
  let tax = 0
  let items = 0
  for (const line of usable) {
    const cost = purchaseEntryLineCost(line, sellables)
    value += cost
    tax += purchaseEntryLineTax(cost, line.cgstPercent, line.sgstPercent)
    items += parsePurchaseQty(line.qty) ?? 0
  }
  value = purchaseMoney(value)
  tax = purchaseMoney(tax)
  return {
    items,
    value,
    discount: 0,
    tax,
    cgst: intraState ? purchaseMoney(tax / 2) : 0,
    sgst: intraState ? purchaseMoney(tax / 2) : 0,
    igst: intraState ? 0 : tax,
    grandTotal: purchaseMoney(value + tax),
  }
}

export function halvesOfGst(gstPercent: number): { cgstPercent: string; sgstPercent: string } {
  if (!Number.isFinite(gstPercent) || gstPercent <= 0) return { cgstPercent: '0', sgstPercent: '0' }
  const cgst = purchaseMoney(gstPercent / 2)
  const sgst = purchaseMoney(gstPercent - cgst)
  return { cgstPercent: String(cgst), sgstPercent: String(sgst) }
}

export type PurchaseBillStatus = 'paid' | 'partial' | 'pending'

/**
 * Pending stores 0. Paid stores the grand total. Partial stores an amount
 * greater than zero and less than the grand total. That is the same split the
 * report shows, and the create route rejects a status that does not match.
 */
export function purchaseOpeningPayment(
  status: PurchaseBillStatus,
  paidAmount: string,
  grandTotal: number,
): { ok: true; status: PurchaseBillStatus; paidAmount: number } | { ok: false; error: string } {
  const payable = purchaseMoney(grandTotal)
  if (status === 'pending') return { ok: true, status, paidAmount: 0 }
  if (status === 'paid') return { ok: true, status, paidAmount: payable }
  const paid = purchaseMoney(Number(paidAmount))
  if (paidAmount.trim() === '' || !Number.isFinite(paid) || paid <= 0 || paid >= payable) {
    return { ok: false, error: 'A partial payment must be greater than zero and less than the bill total' }
  }
  return { ok: true, status, paidAmount: paid }
}

export type PurchaseInvoiceBuild =
  | { ok: true; payload: PurchaseInvoiceInput }
  | { ok: false; error: string }

export function buildPurchaseInvoicePayload(input: {
  number: string
  supplier: string
  date: string
  supplierGstin: string
  status: PurchaseBillStatus
  paidAmount: string
  paymentMethod?: string | null
  paymentDetail?: string | null
  paymentIfsc?: string | null
  invoiceNumber?: string | null
  lines: PurchaseEntryLine[]
  sellables: SellableItem[]
}): PurchaseInvoiceBuild {
  const number = input.number.trim()
  const supplier = input.supplier.trim()
  if (!number) return { ok: false, error: 'Bill number is required' }
  if (!supplier) return { ok: false, error: 'Select a supplier' }
  const usable = input.lines.filter(isPurchaseLineFilled)
  if (usable.length === 0) return { ok: false, error: 'Add at least one product so stock can be updated' }
  if (usable.some((line) => parsePurchaseQty(line.qty) == null)) {
    return { ok: false, error: 'Enter a whole quantity of 1 or more.' }
  }
  if (usable.some((line) => line.cost.trim() === '' || !Number.isFinite(Number(line.cost)) || Number(line.cost) < 0)) {
    return { ok: false, error: 'Enter a cost for every product' }
  }
  const totals = purchaseEntryTotals(usable, input.sellables, true)
  const opening = purchaseOpeningPayment(input.status, input.paidAmount, totals.grandTotal)
  if (!opening.ok) return opening
  return {
    ok: true,
    payload: {
      number,
      supplier,
      date: input.date,
      status: opening.status,
      paidAmount: opening.paidAmount,
      supplierGstin: input.supplierGstin.trim() || null,
      paymentMethod: input.paymentMethod ?? null,
      paymentDetail: input.paymentDetail ?? null,
      paymentIfsc: input.paymentIfsc ?? null,
      invoiceNumber: input.invoiceNumber?.trim() || null,
      items: usable.map((line) => {
        const cost = purchaseEntryLineCost(line, input.sellables)
        const item = input.sellables.find((row) => row.sku === line.sku)
          ?? input.sellables.find((row) => row.productId === line.productId && (row.variantId ?? null) === (line.variantId ?? null))
        return {
          product: line.product.trim(),
          sku: line.sku.trim(),
          productId: line.productId,
          variantId: line.variantId,
          qty: parsePurchaseQty(line.qty) ?? purchaseLineQty(line.qty),
          weight: purchaseEntryLineWeight(line, item?.netWeight),
          rate: 0,
          cost,
          tax: purchaseEntryLineTax(cost, line.cgstPercent, line.sgstPercent),
        }
      }),
    },
  }
}

export interface PurchaseReturnCreatePayload {
  number: string
  supplier: string
  invoiceId: string | null
  /** Received is what makes the existing route take the goods out of stock. */
  status: 'received'
  date: string
  items: Array<{
    product: string
    sku: string
    productId: string | null
    variantId: string | null
    qty: number
    weight: number
    rate: number
    amount: number
  }>
}

export type PurchaseReturnBuild =
  | { ok: true; payload: PurchaseReturnCreatePayload }
  | { ok: false; error: string }

export function buildPurchaseReturnPayload(input: {
  number: string
  supplier: string
  date: string
  invoiceId: string
  lines: PurchaseEntryLine[]
  sellables: SellableItem[]
}): PurchaseReturnBuild {
  const number = input.number.trim()
  const supplier = input.supplier.trim()
  if (!number) return { ok: false, error: 'Return number is required' }
  if (!supplier) return { ok: false, error: 'Select a supplier' }
  const usable = input.lines.filter(isPurchaseLineFilled)
  if (usable.length === 0) return { ok: false, error: 'Add at least one product so stock can be reversed' }
  return {
    ok: true,
    payload: {
      number,
      supplier,
      invoiceId: input.invoiceId.trim() || null,
      status: 'received',
      date: input.date,
      items: usable.map((line) => {
        const item = input.sellables.find((row) => row.sku === line.sku)
          ?? input.sellables.find((row) => row.productId === line.productId && (row.variantId ?? null) === (line.variantId ?? null))
        return {
          product: line.product.trim(),
          sku: line.sku.trim(),
          productId: line.productId,
          variantId: line.variantId,
          qty: parsePurchaseQty(line.qty) ?? purchaseLineQty(line.qty),
          weight: purchaseEntryLineWeight(line, item?.netWeight),
          rate: 0,
          amount: purchaseEntryLineCost(line, input.sellables),
        }
      }),
    },
  }
}

export interface PurchaseReportRow {
  id: string
  date: string
  number: string
  supplier: string
  total: number
  status: string
}

/**
 * Inclusive IST dates. A blank from, to, or supplier does not filter that side.
 * A bill number shows only that bill and ignores the date and supplier filters.
 */
export function filterPurchaseReport(
  rows: PurchaseReportRow[],
  filters: { from: string; to: string; supplier: string; bill?: string },
): PurchaseReportRow[] {
  const bill = (filters.bill ?? '').trim().toLowerCase()
  if (bill) return rows.filter((row) => row.number.trim().toLowerCase() === bill)
  const from = filters.from.trim()
  const to = filters.to.trim()
  const supplier = filters.supplier.trim().toLowerCase()
  return rows.filter((row) => {
    const day = istDateKey(row.date)
    if (from && day < from) return false
    if (to && day > to) return false
    if (supplier && row.supplier.trim().toLowerCase() !== supplier) return false
    return true
  })
}

/** Next purchase bill: `PR-2026-2027-001`, counted inside that financial year. */
export function suggestPurchaseBillNumber(existing: string[], isoDate: string): string {
  const fy = financialYearLabel(isoDate)
  const re = new RegExp(`^PR-${fy}-(\\d+)$`)
  let max = 0
  for (const number of existing) {
    const match = re.exec(number.trim())
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `PR-${fy}-${String(max + 1).padStart(3, '0')}`
}

/** Indian financial year, April–March, as `2026-2027`. */
export function financialYearLabel(isoDate: string): string {
  const [yearText, monthText] = isoDate.split('-')
  const year = Number(yearText) || new Date().getFullYear()
  const month = Number(monthText) || 1
  const start = month >= 4 ? year : year - 1
  return `${start}-${start + 1}`
}

/** Next `P-2026-001` style number from the numbers already on file. */
export function suggestDocumentNumber(prefix: string, existing: string[], year = new Date().getFullYear()): string {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-${year}-(\\d+)$`)
  let max = 0
  for (const number of existing) {
    const match = re.exec(number.trim())
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `${prefix}-${year}-${String(max + 1).padStart(3, '0')}`
}

export function purchaseDocumentHtml(doc: {
  title: string
  meta: Array<{ label: string; value: string }>
  columns: string[]
  rows: string[][]
  totals: Array<{ label: string; value: string }>
}): string {
  const meta = doc.meta
    .map((row) => `<div><span>${escapeHtml(row.label)}</span><strong>${escapeHtml(row.value)}</strong></div>`)
    .join('')
  const head = doc.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('')
  const body = doc.rows
    .map((row) => `<tr>${doc.columns.map((_, index) => `<td>${escapeHtml(row[index] ?? '')}</td>`).join('')}</tr>`)
    .join('')
  const totals = doc.totals
    .map((row) => `<div><span>${escapeHtml(row.label)}</span><strong>${escapeHtml(row.value)}</strong></div>`)
    .join('')
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(doc.title)}</title>
<style>
  body { font-family: Segoe UI, sans-serif; color: #14332c; margin: 24px; }
  h1 { font-size: 20px; margin: 0 0 12px; color: #0c6b56; }
  .meta, .totals { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 24px; margin: 12px 0; }
  .meta span, .totals span { color: #5c726c; margin-right: 8px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { border: 1px solid #cfe3dc; padding: 6px 8px; font-size: 12px; text-align: left; }
  th { background: #e7f6f1; }
</style></head><body>
<h1>${escapeHtml(doc.title)}</h1>
<div class="meta">${meta}</div>
<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
<div class="totals">${totals}</div>
</body></html>`
}
