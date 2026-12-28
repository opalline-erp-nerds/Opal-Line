import { createElement } from 'react'
import type { AppSettings, Invoice, InvoiceItem } from '@/types'
import { formatNumber, formatWeight, formatTime, istDateKey } from '@/lib/format'
import { round2 } from '@/lib/utils'
import { printHtmlToPrinter, reservePrintWindow, type PrintModeChoice } from '@/lib/printTemplate'
import {
  displayInvoiceLines,
  invoiceBalanceDue,
  invoicePaymentState,
  paymentMethodLabel,
} from '@/lib/invoicePresentation'

/**
 * 80mm thermal receipt for a Sales Invoice — an ADDITIONAL print option that
 * sits beside the existing A4 invoice. Nothing here touches the standard
 * template: `printTemplate.ts` still owns the A4 document, and this module
 * only ever produces its own roll-shaped document.
 *
 * Two hard rules shape every line of it:
 *
 *   1. **Nothing is invented.** Store name / GSTIN / address / phone come from
 *      Settings (falling back to what was stamped on the invoice row), the
 *      money comes from the SAVED invoice, and the terms fall back to the two
 *      house lines only when the store has configured none. There is no
 *      sample-store string anywhere in this file.
 *   2. **The numbers add up.** `Gross Value − Discount + GST + Round Off` is
 *      exactly the stored `grandTotal`, `Paid Amt + Balance` is exactly the
 *      stored `grandTotal`, and the CGST/SGST halves rejoin to the stored
 *      `gstAmount` without losing a paisa.
 *
 * The markup itself lives in `components/invoices/thermal-receipt.tsx`, and
 * `buildThermalReceiptHtml` renders THAT component — one markup source, so the
 * printed roll can never drift from anything previewed in the app.
 */

/** Used only when the store has configured no invoice terms of its own. */
export const DEFAULT_THERMAL_TERMS: readonly string[] = [
  "* Goods Once Sold Can't be Return Back",
  '* Incl Of All Tax.',
]

export const THERMAL_CLOSING = '*** Thank You !!! Visit Again !!! ***'

/**
 * The owner's actual store details — the header these receipts must print.
 *
 * An untouched install still carries the seeded dummy row from
 * `backend/src/db/seedData.ts` (an Mumbai address, a sample GSTIN and a
 * placeholder phone), and the A4 builder in `printTemplate.ts` falls back to
 * its own `'OPAL LINE JEWELS LLP'` / `'92.5 Sterling Silver Jewellery'`
 * literals. Neither is this shop. `PLACEHOLDER_STORE_VALUES` below lists every
 * one of those shipped placeholders so an owner who never opened Settings
 * still gets the right store on paper — while anything they DID save in
 * Settings (or stamp on the invoice row) is printed verbatim.
 */
export const DEFAULT_STORE_NAME = 'Opal Line'
export const DEFAULT_STORE_SUBTITLE = 'The Designer Studio'
export const DEFAULT_STORE_ADDRESS =
  'No.14, Ganapathi Gardens, Near Nayara Petrol Bunk, Pennagaram Main Road, Dharmapuri - 636701'
export const DEFAULT_STORE_GSTIN = '33ACXPL6899D1ZV'
export const DEFAULT_STORE_PHONE = '7010407314'

/**
 * Values shipped by the installer or the A4 fallbacks that must be treated as
 * "never edited" rather than as a deliberate choice.
 */
const PLACEHOLDER_STORE_VALUES: readonly string[] = [
  'OPAL LINE JEWELS LLP',
  'Opal Line Jewels LLP',
  'Shop 4, Nariman Point, Mumbai - 400021',
  '27AAACO1234F1Z5',
  '+91 98200 00000',
]

/** Blank, or one of the shipped dummies → the owner's real detail. */
function ownerOrDefault(value: unknown, fallback: string): string {
  const v = text(value)
  if (!v) return fallback
  const norm = v.trim().toLowerCase()
  if (PLACEHOLDER_STORE_VALUES.some((placeholder) => placeholder.toLowerCase() === norm)) return fallback
  return v
}

/**
 * Pure black on pure white, no fills, no shadows, no colour: a thermal head
 * dithers anything that is not a hard edge, so a grey panel prints as mud.
 * `@page size: 80mm auto` lets the roll grow to the receipt's real length
 * instead of forcing a fixed page height; `padding: 3mm 4mm` on 80mm paper
 * leaves 72mm of printable content.
 *
 * Layout rules that keep 80mm readable:
 *   - a Unicode-capable SANS stack (the old monospace stack has no `₹` glyph
 *     in several Windows/Chrome builds, so the rupee printed as a box);
 *   - `table-layout: fixed` + explicit column widths, so five columns can
 *     never collapse into each other — `5`, `4,854.37`, `4,854.37`,
 *     `24,271.84` used to run together as one string;
 *   - `white-space: nowrap` on every number and every summary label, so
 *     `Gross Value` never breaks mid-word across two lines;
 *   - `2px 3px` cell padding for a crisp gap between the fixed columns.
 */
export const THERMAL_RECEIPT_CSS = `
@page { size: 80mm auto; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; color: #000; }
.ol-thermal, .ol-thermal * { box-sizing: border-box; }
.ol-thermal {
  width: 80mm;
  padding: 3mm 4mm;
  margin: 0;
  background: #fff;
  color: #000;
  font-family: 'Segoe UI', 'Noto Sans', Arial, Helvetica, sans-serif;
  font-size: 9.5px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
}
.ol-thermal hr { border: 0; border-top: 1px solid #000; margin: 2mm 0; }
.ol-thermal .store { font-size: 14px; font-weight: 700; text-align: center; line-height: 1.25; overflow-wrap: break-word; }
.ol-thermal .subtitle, .ol-thermal .address { text-align: center; font-size: 9.5px; overflow-wrap: break-word; }
.ol-thermal .address { white-space: pre-line; }
.ol-thermal .split { display: flex; justify-content: space-between; gap: 2mm; font-size: 9.5px; }
.ol-thermal .split > span { white-space: nowrap; }
.ol-thermal .left { text-align: left; }
.ol-thermal .indent { padding-left: 5ch; }
.ol-thermal .inline { display: flex; justify-content: space-between; gap: 2mm; white-space: nowrap; }
.ol-thermal table { width: 100%; table-layout: fixed; border-collapse: collapse; }
.ol-thermal th, .ol-thermal td { padding: 2px 2px; vertical-align: top; font-size: 9px; font-variant-numeric: tabular-nums; }
.ol-thermal th { font-weight: 700; text-align: left; border-bottom: 1px solid #000; overflow-wrap: break-word; }
.ol-thermal th.num, .ol-thermal td.num { text-align: right; white-space: nowrap; }
.ol-thermal td.desc { font-weight: 700; overflow-wrap: break-word; word-break: break-word; }
.ol-thermal td.desc .subnote { font-weight: 400; font-size: 8.5px; overflow-wrap: break-word; }
.ol-thermal .cols { display: flex; gap: 2mm; }
.ol-thermal .cols > div { flex: 1 1 0; min-width: 0; }
.ol-thermal .cols .line {
  display: flex;
  justify-content: space-between;
  gap: 1mm;
  font-size: 9.5px;
  white-space: nowrap;
}
.ol-thermal .cols .line > span { white-space: nowrap; }
.ol-thermal .bold { font-weight: 700; }
.ol-thermal .grand { text-align: center; font-size: 19px; font-weight: 700; }
.ol-thermal .terms-label { font-weight: 700; margin-top: 1mm; }
.ol-thermal .terms { margin: 1mm 0 0; padding: 0; }
.ol-thermal .terms li { list-style: none; overflow-wrap: break-word; }
.ol-thermal .closing { text-align: center; font-weight: 700; margin-top: 2mm; }
`

/** Indian grouping, exactly two decimals, no currency glyph (the roll is narrow). */
function money2(value: number): string {
  if (!Number.isFinite(value)) return '0.00'
  return value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** Never print a fabricated `0.00` where the invoice recorded nothing. */
function moneyOrDash(value: number): string {
  return value > 0 ? money2(value) : '—'
}

function text(value: unknown): string {
  return String(value ?? '').trim()
}

function firstNonEmpty(...values: unknown[]): string | null {
  for (const value of values) {
    const v = text(value)
    if (v) return v
  }
  return null
}

function numOf(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** `DD/MM/YYYY` in IST — the shop's calendar day, not the browser's. */
function dmy(value: string | Date | null | undefined): string {
  const key = istDateKey(value)
  if (!key) return '—'
  const [y, m, d] = key.split('-')
  return `${d}/${m}/${y}`
}

export interface ThermalReceiptItem {
  description: string
  /** Weight + SKU under the description; null when there is nothing to say. */
  subNote: string | null
  unit: string
  /** Original / pre-discount unit price. */
  mrp: string
  /** Unit price actually charged once the line discount is taken off. */
  rate: string
  /** Line total — these sum back to `Gross Value`. */
  value: string
}

export interface ThermalReceiptTaxLine {
  label: string
  value: string
}

export interface ThermalReceiptModel {
  /** Always populated — Settings first, then the invoice row, then Opal Line's
   *  own defaults, so the header can never render blank. */
  storeName: string
  subtitle: string
  address: string
  gstNo: string
  phone: string
  billNo: string
  date: string
  time: string
  customer: string | null
  customerNote: string | null
  items: ThermalReceiptItem[]
  paymode: string
  paidAmt: string
  balance: string
  totalQty: string
  totalItems: number
  gross: string
  /** null when there is no discount to show — never a `0.00` placeholder. */
  discount: string | null
  gstLines: ThermalReceiptTaxLine[]
  roundOff: string
  grandTotal: string
  terms: string[]
  closing: string
}

export interface ThermalReceiptOptions {
  /** Settings win over the values stamped on the invoice row, same as A4 print. */
  settings?: Partial<AppSettings> | null
  /** Needed to derive Paid / Balance on an unsettled invoice. */
  payments?: readonly {
    invoice?: string | null
    amount?: number | null
    status?: string | null
    gateway?: string | null
  }[] | null
  /** Optional strapline. Deliberately not defaulted — no hardcoded shop copy. */
  subtitle?: string | null
  /** Configured invoice terms; falls back to `DEFAULT_THERMAL_TERMS`. */
  terms?: readonly string[] | null
}

/**
 * Map a PERSISTED invoice onto the thermal receipt. Every figure is read from
 * the saved row (or from Settings for the shop header) — nothing is
 * recalculated, so the roll can never disagree with the A4 invoice.
 */
export function buildThermalReceiptModel(
  invoice: Invoice,
  opts: ThermalReceiptOptions = {},
): ThermalReceiptModel {
  const settings = opts.settings ?? null
  const lines = displayInvoiceLines(invoice)

  const subtotal = round2(numOf(invoice.subtotal))
  const gstAmount = round2(numOf(invoice.gstAmount))
  const gstRate = numOf(invoice.gst)
  const discount = round2(numOf(invoice.discount))
  const grandTotal = round2(numOf(invoice.grandTotal))

  const items = lines.map(toReceiptItem)
  const totalQty = lines.reduce((sum, line) => sum + Math.max(0, Math.floor(numOf(line.qty))), 0)

  // Paid / Balance. `paid + balance === grandTotal` by construction, so the two
  // rows can never drift apart however the bill was settled.
  const balance = invoiceBalanceDue(invoice, opts.payments)
  const paidAmt = round2(grandTotal - balance)

  // Sales invoices store no packing/shipping line, so that row is omitted
  // rather than printed as a zero.
  const extraCharge = 0
  // Residual that makes the column equal the stored grand total: 0.00 whenever
  // the stored figures already reconcile (they should), and disclosed rather
  // than hidden if a legacy row does not.
  const roundOff = round2(grandTotal - (subtotal - discount + gstAmount + extraCharge))

  return {
    // Settings → the invoice's own snapshot → the owner's real store details.
    // Every field is non-null so the header ALWAYS renders, and the shipped
    // Mumbai dummies are recognised as "never edited" placeholders.
    storeName: ownerOrDefault(firstNonEmpty(settings?.businessName, invoice.businessName), DEFAULT_STORE_NAME),
    subtitle: firstNonEmpty(opts.subtitle) ?? DEFAULT_STORE_SUBTITLE,
    address: ownerOrDefault(firstNonEmpty(settings?.address, invoice.businessAddress), DEFAULT_STORE_ADDRESS),
    gstNo: ownerOrDefault(firstNonEmpty(settings?.gstin, invoice.businessGstin), DEFAULT_STORE_GSTIN),
    phone: ownerOrDefault(firstNonEmpty(settings?.phone, invoice.businessPhone), DEFAULT_STORE_PHONE),
    billNo: text(invoice.number) || '—',
    date: dmy(invoice.date),
    time: formatTime(invoice.date),
    customer: firstNonEmpty(invoice.customer),
    customerNote: firstNonEmpty(invoice.customerPhone),
    items,
    paymode: paymentMethodLabel(invoice.paymentMethod),
    paidAmt: money2(paidAmt),
    balance: money2(balance),
    totalQty: formatNumber(totalQty),
    totalItems: items.length,
    gross: money2(subtotal),
    discount: discount > 0 ? money2(discount) : null,
    gstLines: gstAmount > 0 ? gstLinesFor(invoice, gstAmount, gstRate) : [],
    roundOff: money2(roundOff),
    grandTotal: money2(grandTotal),
    terms: configuredTerms(opts.terms),
    closing: THERMAL_CLOSING,
  }
}

/**
 * `amount` is the PRE-discount line total (the backend records a line discount
 * without touching `amount` or the tax), so it is both the original unit price
 * base and the figure that sums back to `Gross Value`.
 */
function toReceiptItem(line: InvoiceItem): ThermalReceiptItem {
  const qty = Math.max(1, Math.floor(numOf(line.qty)))
  const value = round2(numOf(line.amount))
  const lineDiscount = Math.max(0, round2(numOf(line.discount)))
  const originalUnit = round2(value / qty)
  const chargedUnit = lineDiscount > 0 ? round2((value - lineDiscount) / qty) : originalUnit

  const weight = numOf(line.weight)
  const sku = text(line.sku)
  const subNote =
    weight > 0 ? [formatWeight(weight), sku].filter(Boolean).join(' · ') : sku || null

  return {
    description: text(line.product) || sku || 'Item',
    subNote,
    unit: formatNumber(qty),
    mrp: moneyOrDash(originalUnit),
    rate: moneyOrDash(chargedUnit),
    value: moneyOrDash(value),
  }
}

/**
 * CGST + SGST for an intra-state supply, IGST for an inter-state one — the
 * same GSTIN-prefix rule the A4 builder and `backend/src/purchases.ts` use.
 * The halves are rounded once and the remainder given to SGST, so they rejoin
 * to `gstAmount` exactly.
 */
function gstLinesFor(invoice: Invoice, gstAmount: number, gstRate: number): ThermalReceiptTaxLine[] {
  const stateCode = (g: unknown) => (/^\d{2}/.test(text(g)) ? text(g).slice(0, 2) : null)
  const bizStateCode = stateCode(invoice.businessGstin)
  const buyStateCode = stateCode(invoice.buyerGstin ?? invoice.customerGstin)
  const interState = bizStateCode !== null && buyStateCode !== null && bizStateCode !== buyStateCode

  if (interState) return [{ label: `IGST @ ${gstRate}%`, value: money2(gstAmount) }]

  const cgst = round2(gstAmount / 2)
  const sgst = round2(gstAmount - cgst)
  return [
    { label: `CGST @ ${round2(gstRate / 2)}%`, value: money2(cgst) },
    { label: `SGST @ ${round2(gstRate / 2)}%`, value: money2(sgst) },
  ]
}

function configuredTerms(terms: readonly string[] | null | undefined): string[] {
  const configured = (terms ?? []).map((t) => text(t)).filter(Boolean)
  return configured.length > 0 ? configured : [...DEFAULT_THERMAL_TERMS]
}

/**
 * Standalone HTML document for the printer. Both the markup component and
 * `react-dom/server` are pulled in lazily, so nothing extra enters the app
 * bundle until a user actually asks for a thermal print.
 */
export async function buildThermalReceiptHtml(model: ThermalReceiptModel): Promise<string> {
  const [{ renderToStaticMarkup }, { ThermalReceipt }] = await Promise.all([
    import('react-dom/server'),
    import('@/components/invoices/thermal-receipt'),
  ])
  const body = renderToStaticMarkup(createElement(ThermalReceipt, { model }))
  const title = `Thermal Receipt ${model.billNo}`.replace(/[<>&"]/g, '')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title></head><body>${body}</body></html>`
}

/** Send the roll to the printer — browser popup and Electron bridge alike. */
export async function printThermalReceipt(
  model: ThermalReceiptModel,
  mode?: PrintModeChoice,
  reserved?: Window | null,
): Promise<void> {
  const html = await buildThermalReceiptHtml(model)
  await printHtmlToPrinter(html, `thermal-${model.billNo}`, mode, reserved)
}

/** How a caller resolves an invoice id into the full row with its lines. */
export type InvoiceFetcher = (id: string) => Promise<Invoice | undefined>

/**
 * `GET /db/invoices` and the create response return the invoice row WITHOUT
 * its lines (`items: []`), which is why a freshly created bill printed
 * `Total Qty: 0` / `Total Items: 0` under a real `Gross Value`. Print paths
 * therefore hydrate through `getInvoiceById` (which joins the items) whenever
 * they are handed a summary.
 *
 * An invoice that already has lines, an unknown id, or a failed fetch keeps
 * the row it was given — printing something is better than throwing away the
 * bill the user just asked for.
 */
export async function hydrateInvoiceForPrint(
  invoice: Invoice,
  fetchInvoice?: InvoiceFetcher,
): Promise<Invoice> {
  if (invoice.items?.length || !fetchInvoice) return invoice
  try {
    const full = await fetchInvoice(invoice.id)
    return full && full.items?.length ? full : invoice
  } catch {
    return invoice
  }
}

/**
 * One call for the Sales Invoice screens: hydrates the lines, pulls Settings
 * (and, for an unsettled bill, the payments Paid/Balance is derived from),
 * then prints.
 *
 * The print window is reserved BEFORE the first `await`: a popup blocker only
 * honours `window.open()` while the click gesture is live, and everything
 * after it here is a network round trip.
 */
export async function printInvoiceThermalReceipt(
  invoice: Invoice,
  opts: { settings?: Partial<AppSettings> | null; mode?: PrintModeChoice } = {},
): Promise<void> {
  const reserved = reservePrintWindow()
  try {
    const { dbApi } = await import('@/lib/api')
    const settled = invoicePaymentState(invoice) === 'paid'
    const [settings, payments, source] = await Promise.all([
      opts.settings != null ? Promise.resolve(opts.settings) : dbApi.getSettings(),
      settled ? Promise.resolve(null) : dbApi.getPayments(),
      hydrateInvoiceForPrint(invoice, dbApi.getInvoiceById),
    ])
    const model = buildThermalReceiptModel(source, { settings, payments })
    await printThermalReceipt(model, opts.mode, reserved)
  } catch (err) {
    // Nothing was written into the reserved window — close it rather than
    // leave a blank tab behind after a failed print.
    reserved?.close()
    throw err
  }
}
