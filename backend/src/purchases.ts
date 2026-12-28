import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { db } from './db/client'
import * as schema from './db/schema'
import {
  applyStockMovement,
  availableAtLocation,
  InsufficientStockError,
  resolveMovementLocation,
  resolveStockSku,
  type InsufficientStockDetail,
  type StockSkuResolution,
} from './stock'
import { logger } from './logger'
import { allocationPaidByInvoice, invoicePayable, payableSummary, supplierName } from './payables'

/**
 * Purchases — line items, stock-in, input GST and the supplier payment ledger.
 *
 * Purchase invoices used to hold nothing but totals, which meant a purchase
 * could never add stock and a supplier payment could never be recorded. This
 * module owns both halves so the route file stays readable.
 */

const round2 = (n: number) => Math.round(n * 100) / 100

/** A new bill's status and amount paid do not agree. The route returns this as 400. */
export class PurchasePaymentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PurchasePaymentError'
  }
}

/**
 * Opening status for a purchase invoice.
 *
 * Pending means nothing has been paid. Partial means some of the payable
 * (invoice total plus TCS) has been paid. Paid means the payable is settled.
 * Callers that omit both fields keep the old unpaid bill: pending and 0.
 */
export function resolvePurchaseOpeningPayment(input: {
  status: unknown
  paidAmount: unknown
  total: number
  tcsAmount: number
}): { status: string; paidAmount: number } {
  const statusGiven = !(input.status == null || String(input.status).trim() === '')
  const paidGiven = !(input.paidAmount == null || input.paidAmount === '')
  const status = statusGiven ? String(input.status).trim().toLowerCase() : 'pending'
  const payable = round2(Number(input.total) + Number(input.tcsAmount || 0))
  if (!statusGiven && !paidGiven) return { status: 'pending', paidAmount: 0 }
  if (status !== 'paid' && status !== 'partial' && status !== 'pending') {
    const paid = paidGiven ? round2(Number(input.paidAmount)) : 0
    if (!Number.isFinite(paid) || paid < 0) throw new PurchasePaymentError('Amount paid is not valid')
    return { status, paidAmount: paid }
  }
  if (status === 'pending') {
    const paid = paidGiven ? round2(Number(input.paidAmount)) : 0
    if (!Number.isFinite(paid) || paid !== 0) throw new PurchasePaymentError('A pending bill has no amount paid')
    return { status: 'pending', paidAmount: 0 }
  }
  if (status === 'paid') {
    if (paidGiven && round2(Number(input.paidAmount)) !== payable) {
      throw new PurchasePaymentError('A paid bill must be paid in full')
    }
    return { status: 'paid', paidAmount: payable }
  }
  const paid = round2(Number(input.paidAmount))
  if (!paidGiven || !Number.isFinite(paid) || paid <= 0 || paid >= payable) {
    throw new PurchasePaymentError('A partial payment must be greater than zero and less than the bill total')
  }
  return { status: 'partial', paidAmount: paid }
}

type DbClient = NonNullable<typeof db>
/** The transaction handle drizzle passes to a callback. */
type Tx = Parameters<Parameters<DbClient['transaction']>[0]>[0]

export interface PurchaseItemInput {
  product: string
  sku: string
  /** Catalogue id of the product the line names — NULL on hand-typed lines. */
  productId?: string | null
  /** The variant received; NULL/absent = the product itself (flat line). */
  variantId?: string | null
  qty: number
  weight: number
  rate: number
  cost: number
  tax: number
  amount: number
}

/** Normalise a line's optional catalogue ids (missing/blank → null). */
function catalogueIds(item: Record<string, unknown>): { productId: string | null; variantId: string | null } {
  const productId = String(item.productId ?? item.product_id ?? '').trim()
  const variantId = String(item.variantId ?? item.variant_id ?? '').trim()
  return { productId: productId || null, variantId: variantId || null }
}
/** Normalise + total a set of purchase lines. A supplied line cost wins; otherwise cost is rate × weight. */
export function normalizePurchaseItems(raw: unknown): PurchaseItemInput[] {
  if (!Array.isArray(raw)) return []
  const items = raw
    .map((it) => {
      const item = it && typeof it === 'object' ? (it as Record<string, unknown>) : {}
      const weight = Number(item.weight ?? 0) || 0
      const rate = Number(item.rate ?? 0) || 0
      const qty = Math.max(1, Math.floor(Number(item.qty ?? 1) || 1))
      const supplied = Number(item.cost ?? item.amount ?? 0) || 0
      const cost =
        supplied > 0 ? round2(supplied) : weight > 0 && rate > 0 ? round2(weight * rate) : 0
      const tax = round2(Number(item.tax ?? 0) || 0)
      return {
        product: String(item.product ?? item.title ?? '').trim(),
        sku: String(item.sku ?? '').trim(),
        ...catalogueIds(item),
        qty,
        weight,
        rate,
        cost,
        tax,
        amount: round2(cost + tax),
      }
    })
    .filter((it) => it.sku !== '' || it.product !== '')
  return items
}

export function purchaseTotals(items: PurchaseItemInput[]) {
  const weight = round2(items.reduce((a, it) => a + it.weight, 0))
  const qty = items.reduce((a, it) => a + it.qty, 0)
  const cost = round2(items.reduce((a, it) => a + it.cost, 0))
  const tax = round2(items.reduce((a, it) => a + it.tax, 0))
  const rate = weight > 0 ? Math.round((cost / weight) * 100) / 100 : 0
  return { weight, qty, cost, tax, total: round2(cost + tax), rate }
}

/** GSTIN → state name, for the input CGST/SGST vs IGST split. */
const STATE_BY_CODE: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra',
  '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh',
  '38': 'Ladakh', '97': 'Other Territory',
}

export function stateFromGstin(gstin: string): string {
  return STATE_BY_CODE[gstin.slice(0, 2)] ?? ''
}

/**
 * Split input GST into CGST + SGST (same state) or IGST (other state).
 * With no supplier GSTIN we cannot know, so it is treated as intra-state —
 * the same assumption the sales-side HSN report makes for counter sales.
 */
export function splitInputGst(
  tax: number,
  supplierGstin: string | null | undefined,
  businessState: string,
): { cgst: number; sgst: number; igst: number; supplierState: string } {
  const supplierState = stateFromGstin(String(supplierGstin ?? ''))
  const intra =
    !supplierState || !businessState || supplierState.toLowerCase() === businessState.toLowerCase()
  return {
    cgst: intra ? round2(tax / 2) : 0,
    sgst: intra ? round2(tax / 2) : 0,
    igst: intra ? 0 : round2(tax),
    supplierState,
  }
}

/** Default TCS on bullion purchases (194Q) when the caller doesn't say. */
export function computeTcs(base: number, ratePercent: number | null | undefined) {
  const rate = Number(ratePercent ?? 0)
  if (!Number.isFinite(rate) || rate <= 0 || base <= 0) return { tcsRate: 0, tcsAmount: 0 }
  return { tcsRate: rate, tcsAmount: round2((base * rate) / 100) }
}

/** Business state, used to decide CGST/SGST vs IGST. */
export async function getBusinessState(): Promise<string> {
  if (!db) return ''
  const [row] = await db!.select({ address: schema.settings.address }).from(schema.settings).limit(1)
  const address = String(row?.address ?? '')
  // The GSTIN's state code is authoritative — an address that omits the state
  // name (or an empty address) must not silently make every purchase look
  // intra-state, which would charge CGST+SGST on an inter-state buy.
  const fromGstin = stateFromGstin(await getBusinessGstin())
  if (fromGstin) return fromGstin
  // No GSTIN configured: fall back to a state named in the address.
  for (const name of Object.values(STATE_BY_CODE)) {
    if (address.toLowerCase().includes(name.toLowerCase())) return name
  }
  return ''
}

let cachedGstin: string | null = null
export async function getBusinessGstin(): Promise<string> {
  if (!db) return ''
  if (cachedGstin !== null) return cachedGstin
  const [row] = await db!.select({ gstin: schema.settings.gstin }).from(schema.settings).limit(1)
  cachedGstin = String(row?.gstin ?? '').trim()
  return cachedGstin
}

// ─── Stock ──────────────────────────────────────────────────────────────────

/**
 * Add (or, with a negative qty, remove) purchased stock. Purchases are the one
 * flow that should push stock up; everything else only reverses stock.
 *
 * `unitValue` is the pre-tax cost of ONE unit just purchased. When given, the
 * product's cost price is re-weighted:
 *
 *     newCost = (oldStock × oldCost + addedQty × unitValue) / newStock
 *
 * Without this, buying at a new silver rate leaves `costPrice` at whatever it
 * was months ago and every margin report is quietly wrong. Removals (negative
 * qty) deliberately leave cost price alone — that is standard weighted-average
 * behaviour, where selling stock never revalues what remains.
 */
export async function applyPurchaseStock(
  sku: string,
  qty: number,
  opts?: { unitValue?: number; locationId?: string | null; tx?: Tx; variantId?: string | null },
): Promise<boolean> {
  const delta = Math.floor(Number(qty ?? 0))
  if (!sku || delta === 0) return false
  // Stock-in and stock-reversal share the ledger; the sign of qty decides
  // which way it moves and whether cost is revalued.
  const result = await applyStockMovement({
    sku,
    // A stored variant id pins the move to that exact bucket even when the
    // line's SKU has since been edited or the product gained a new variant
    // with the same code. Without it the SKU alone would still resolve — but
    // against whatever the catalogue says TODAY.
    variantId: opts?.variantId ?? null,
    qty: delta,
    type: delta > 0 ? 'purchase_in' : 'purchase_return_out',
    unitCost: Number(opts?.unitValue ?? 0),
    refType: 'purchase_invoice',
    // Goods received at a specific branch must land in that branch's balance.
    // Absent means the default store, which is where these already went.
    locationId: await resolveMovementLocation(opts?.locationId ?? null, opts?.tx),
    tx: opts?.tx,
  })
  return result !== null
}

/**
 * The location a purchase invoice's stock lives at.
 *
 * Reversals MUST resolve back to this rather than defaulting, or cancelling an
 * invoice removes stock from a different branch than the one it was received
 * into. NULL means the invoice predates locations, and its stock is where it
 * already went.
 */
async function invoiceLocation(client: NonNullable<typeof db>, invoiceId: string): Promise<string | null> {
  const [row] = await client
    .select({ locationId: schema.purchaseInvoices.locationId })
    .from(schema.purchaseInvoices)
    .where(eq(schema.purchaseInvoices.id, invoiceId))
    .limit(1)
  return (row?.locationId as string | null) ?? null
}

/** Reverse the stock a purchase invoice added (edit / cancel / delete). */
export async function reversePurchaseStock(invoiceId: string, tx?: Tx): Promise<number> {
  const client = tx ?? db
  if (!client) return 0
  const items = await client
    .select()
    .from(schema.purchaseInvoiceItems)
    .where(eq(schema.purchaseInvoiceItems.invoiceId, invoiceId))
  const locationId = await invoiceLocation(client, invoiceId)
  let reversed = 0
  for (const it of items) {
    const sku = String(it.sku ?? '')
    if (!sku) continue
    const variantId = (it.variantId as string | null) ?? null
    if (await applyPurchaseStock(sku, -Math.floor(Number(it.qty ?? 0)), { locationId, tx, variantId })) reversed += 1
  }
  return reversed
}

/**
 * Re-apply the stock a cancelled invoice had added. Cancelling keeps the line
 * items on file (so the invoice still shows what arrived); reinstating puts
 * that stock back without anyone having to retype the lines.
 */
export async function restorePurchaseStock(invoiceId: string, tx?: Tx): Promise<number> {
  const client = tx ?? db
  if (!client) return 0
  const items = await client
    .select()
    .from(schema.purchaseInvoiceItems)
    .where(eq(schema.purchaseInvoiceItems.invoiceId, invoiceId))
  const locationId = await invoiceLocation(client, invoiceId)
  let restored = 0
  for (const it of items) {
    const sku = String(it.sku ?? '')
    if (!sku) continue
    const variantId = (it.variantId as string | null) ?? null
    if (await applyPurchaseStock(sku, Math.floor(Number(it.qty ?? 0)), { locationId, tx, variantId })) restored += 1
  }
  return restored
}

// ─── Reading ────────────────────────────────────────────────────────────────

export interface PurchaseInvoiceWithItems {
  id: string
  number: string
  supplier: string | null
  status: string | null
  date: string | null
  total: number
  paidAmount: number
  balance: number
  supplierGstin: string | null
  supplierState: string | null
  cgst: number
  sgst: number
  igst: number
  tcsRate: number
  tcsAmount: number
  weight: number
  cost: number
  tax: number
  /** `items` on the invoice row is a count, so the lines come back under `lines`. */
  lines: PurchaseItemInput[]
}

/** Net amount still owed on an invoice (falls back for legacy rows). */
export function balanceOf(invoice: { total?: unknown; tcsAmount?: unknown; paidAmount?: unknown; status?: unknown }): number {
  const total = Number(invoice.total ?? 0) + Number(invoice.tcsAmount ?? 0)
  const paid = Number(invoice.paidAmount ?? 0)
  return round2(Math.max(0, total - paid))
}

/** Statuses that are closed: not an open payable, so their own status stands. */
const CLOSED_PURCHASE_STATUSES = new Set(['cancelled', 'void', 'draft', 'refunded'])

/** Gross payable of a purchase invoice: its total plus TCS. */
export function purchasePayable(invoice: { total?: unknown; tcsAmount?: unknown }): number {
  return round2(Math.max(0, Number(invoice.total ?? 0) + Number(invoice.tcsAmount ?? 0)))
}

/**
 * Payments actually recorded against an invoice.
 *
 * `paidAmount` is the running balance the payment allocator maintains and the
 * supplier-payment ledger is the trail it comes from. Older rows can hold one
 * without the other, so whichever is higher is what was really paid.
 */
export function recordedPurchasePayment(
  invoice: { id?: unknown; number?: unknown; paidAmount?: unknown },
  paidByInvoice: Map<string, number> = new Map(),
): number {
  const stored = round2(Number(invoice.paidAmount ?? 0))
  const ledger = Math.max(
    round2(paidByInvoice.get(String(invoice.id ?? '')) ?? 0),
    round2(paidByInvoice.get(String(invoice.number ?? '')) ?? 0),
  )
  return round2(Math.max(stored, ledger))
}

export interface PurchaseSettlement {
  /** paid | partial | pending; a closed status keeps its own value. */
  status: string
  paidAmount: number
  balance: number
}

/**
 * Reconcile an invoice's status and paid amount with the payments that were
 * actually recorded.
 *
 * A bill marked paid is settled in full even when its stored amount lagged
 * behind — the legacy rows where the invoice list and the purchase report
 * disagreed. Every other bill is only as paid as its ledger says, so pending
 * quotes the whole bill and partial quotes exactly what is left. This is the
 * ONE calculation behind the invoice list, the invoice detail and the
 * payables/report surfaces, so a stale status can never quote a balance again.
 */
export function purchaseSettlement(
  invoice: { status?: unknown; id?: unknown; number?: unknown; total?: unknown; tcsAmount?: unknown; paidAmount?: unknown },
  paidByInvoice: Map<string, number> = new Map(),
): PurchaseSettlement {
  const gross = purchasePayable(invoice)
  const status = String(invoice.status ?? '').trim().toLowerCase()
  const recorded = recordedPurchasePayment(invoice, paidByInvoice)
  if (CLOSED_PURCHASE_STATUSES.has(status)) {
    return { status, paidAmount: recorded, balance: round2(Math.max(0, gross - recorded)) }
  }
  // Paid means the supplier has been settled: its balance is always zero.
  if (status === 'paid' || status === 'settled') return { status: 'paid', paidAmount: gross, balance: 0 }
  if (gross <= 0.005) return { status: 'pending', paidAmount: 0, balance: 0 }
  if (recorded >= gross - 0.01) return { status: 'paid', paidAmount: gross, balance: 0 }
  if (recorded <= 0.005) return { status: 'pending', paidAmount: 0, balance: gross }
  return { status: 'partial', paidAmount: recorded, balance: round2(gross - recorded) }
}

/**
 * Attach the reconciled status, paid amount and balance to purchase invoice
 * rows, reading the payment ledger once for the whole page (never per row).
 */
export async function enrichPurchaseInvoices<
  T extends { id?: unknown; number?: unknown; status?: unknown; total?: unknown; tcsAmount?: unknown; paidAmount?: unknown },
>(rows: T[]): Promise<Array<T & PurchaseSettlement>> {
  if (rows.length === 0) return []
  if (!db) return rows.map((row) => ({ ...row, ...purchaseSettlement(row) }))
  const invoiceIds = rows.map((row) => String(row.id ?? '')).filter(Boolean)
  const invoiceNumbers = rows.map((row) => String(row.number ?? '')).filter(Boolean)
  const allocationRows = await db
    .select({
      invoiceId: schema.supplierPaymentAllocations.invoiceId,
      invoiceNumber: schema.supplierPaymentAllocations.invoiceNumber,
      amount: schema.supplierPaymentAllocations.amount,
    })
    .from(schema.supplierPaymentAllocations)
    .where(
      or(
        invoiceIds.length ? inArray(schema.supplierPaymentAllocations.invoiceId, invoiceIds) : undefined,
        invoiceNumbers.length ? inArray(schema.supplierPaymentAllocations.invoiceNumber, invoiceNumbers) : undefined,
      ),
    )
  const paidByInvoice = allocationPaidByInvoice(allocationRows)
  return rows.map((row) => ({ ...row, ...purchaseSettlement(row, paidByInvoice) }))
}

/**
 * Bring every stored purchase invoice in step with its recorded payments.
 *
 * Idempotent and safe on every boot: only rows whose status or paid amount
 * disagrees with the payment ledger are written. This is the database half of
 * the fix — legacy "paid with nothing recorded" rows are repaired in place on
 * an existing install instead of being papered over in the UI.
 */
export async function reconcilePurchaseInvoicePayments(): Promise<number> {
  if (!db) return 0
  const [invoices, allocations] = await Promise.all([
    db.select().from(schema.purchaseInvoices),
    db
      .select({
        invoiceId: schema.supplierPaymentAllocations.invoiceId,
        invoiceNumber: schema.supplierPaymentAllocations.invoiceNumber,
        amount: schema.supplierPaymentAllocations.amount,
      })
      .from(schema.supplierPaymentAllocations),
  ])
  const paidByInvoice = allocationPaidByInvoice(allocations)
  let repaired = 0
  for (const invoice of invoices) {
    const settled = purchaseSettlement(invoice, paidByInvoice)
    const statusChanged = String(invoice.status ?? '') !== settled.status
    const paidChanged = Math.abs(Number(invoice.paidAmount ?? 0) - settled.paidAmount) > 0.005
    if (!statusChanged && !paidChanged) continue
    await db
      .update(schema.purchaseInvoices)
      .set({ status: settled.status, paidAmount: settled.paidAmount })
      .where(eq(schema.purchaseInvoices.id, invoice.id))
    repaired += 1
  }
  return repaired
}

export async function getPurchaseInvoiceWithItems(invoiceId: string): Promise<PurchaseInvoiceWithItems | null> {
  if (!db) return null
  const [invoice] = await db.select().from(schema.purchaseInvoices).where(eq(schema.purchaseInvoices.id, invoiceId)).limit(1)
  if (!invoice) return null
  const [items, allocations] = await Promise.all([
    db
      .select()
      .from(schema.purchaseInvoiceItems)
      .where(eq(schema.purchaseInvoiceItems.invoiceId, invoiceId)),
    db
      .select({
        invoiceId: schema.supplierPaymentAllocations.invoiceId,
        invoiceNumber: schema.supplierPaymentAllocations.invoiceNumber,
        amount: schema.supplierPaymentAllocations.amount,
      })
      .from(schema.supplierPaymentAllocations)
      .where(
        or(
          eq(schema.supplierPaymentAllocations.invoiceId, invoiceId),
          eq(schema.supplierPaymentAllocations.invoiceNumber, invoice.number),
        ),
      ),
  ])
  // Balance is the invoice total minus the payments actually recorded, so a
  // paid bill is zero here even when its stored paid amount lagged behind.
  const settlement = purchaseSettlement(invoice, allocationPaidByInvoice(allocations))
  return {
    id: invoice.id,
    number: invoice.number,
    supplier: invoice.supplier ?? null,
    status: settlement.status,
    date: invoice.date ?? null,
    total: Number(invoice.total ?? 0),
    paidAmount: settlement.paidAmount,
    balance: settlement.balance,
    supplierGstin: invoice.supplierGstin ?? null,
    supplierState: invoice.supplierState ?? null,
    cgst: Number(invoice.cgst ?? 0),
    sgst: Number(invoice.sgst ?? 0),
    igst: Number(invoice.igst ?? 0),
    tcsRate: Number(invoice.tcsRate ?? 0),
    tcsAmount: Number(invoice.tcsAmount ?? 0),
    weight: Number(invoice.weight ?? 0),
    cost: Number(invoice.cost ?? 0),
    tax: Number(invoice.tax ?? 0),
    lines: items.map((it) => ({
      product: String(it.product ?? ''),
      sku: String(it.sku ?? ''),
      productId: (it.productId as string | null) ?? null,
      variantId: (it.variantId as string | null) ?? null,
      qty: Number(it.qty ?? 0),
      weight: Number(it.weight ?? 0),
      rate: Number(it.rate ?? 0),
      cost: Number(it.cost ?? 0),
      tax: Number(it.tax ?? 0),
      amount: Number(it.amount ?? 0),
    })),
  }
}

/** Insert the line items for an invoice and add them to stock. */
export async function saveInvoiceItems(
  tx: DbClient,
  invoiceId: string,
  items: PurchaseItemInput[],
  opts: { addStock: boolean; locationId?: string | null },
): Promise<{ lines: number; stocked: number }> {
  let lines = 0
  let stocked = 0
  for (const it of items) {
    await tx.insert(schema.purchaseInvoiceItems).values({
      id: randomUUID(),
      invoiceId,
      product: it.product || null,
      sku: it.sku || null,
      productId: it.productId ?? null,
      variantId: it.variantId ?? null,
      qty: it.qty,
      weight: it.weight,
      rate: it.rate,
      cost: it.cost,
      tax: it.tax,
      amount: it.amount,
    })
    lines += 1
    // Cost is per LINE, so the per-unit value that revalues stock is cost ÷ qty.
    const unitValue = it.qty > 0 ? it.cost / it.qty : 0
    if (
      opts.addStock &&
      it.sku &&
      it.qty > 0 &&
      (await applyPurchaseStock(it.sku, it.qty, {
        unitValue,
        locationId: opts.locationId ?? null,
        variantId: it.variantId ?? null,
        tx: tx as never,
      }))
    ) {
      stocked += 1
    }
  }
  return { lines, stocked }
}

// ─── Purchase order lines ───────────────────────────────────────────────────

export interface PurchaseOrderLineInput {
  product: string
  sku: string
  /** Catalogue id of the product the line names — NULL on hand-typed lines. */
  productId?: string | null
  /** The variant ordered; NULL/absent = the product itself (flat line). */
  variantId?: string | null
  qty: number
  weight: number
  rate: number
  amount: number
}

/**
 * Normalise + total purchase-order lines. Amount is qty × weight × rate — the
 * weight column holds the PER-PIECE weight and rate is ₹ per gram (jewellery /
 * bullion pricing), falling back to whatever was sent so a plain "qty only"
 * order — or a Piece Rate line, which sends weight 0 and a fixed amount —
 * still saves.
 */
export function normalizeOrderLines(raw: unknown): PurchaseOrderLineInput[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((it) => {
      const item = it && typeof it === 'object' ? (it as Record<string, unknown>) : {}
      const qty = Math.max(1, Math.floor(Number(item.qty ?? 1) || 1))
      const weight = Number(item.weight ?? 0) || 0
      const rate = Number(item.rate ?? 0) || 0
      const amount =
        weight > 0 && rate > 0 ? round2(qty * weight * rate) : round2(Number(item.amount ?? 0) || 0)
      return {
        product: String(item.product ?? item.title ?? '').trim(),
        sku: String(item.sku ?? '').trim(),
        ...catalogueIds(item),
        qty,
        weight,
        rate,
        amount,
      }
    })
    .filter((it) => it.sku !== '' || it.product !== '')
}

export function orderLineTotals(lines: PurchaseOrderLineInput[]) {
  return {
    items: lines.length,
    qty: lines.reduce((a, l) => a + l.qty, 0),
    // Header weight is the TOTAL grams: each line's weight is per-piece.
    weight: round2(lines.reduce((a, l) => a + l.qty * l.weight, 0)),
    value: round2(lines.reduce((a, l) => a + l.amount, 0)),
  }
}

/** Order lines for one PO (or all POs when no id is given). */
export async function getOrderLines(orderIds?: string[]) {
  if (!db) return []
  const rows = await db.select().from(schema.purchaseOrderItems)
  if (!orderIds || orderIds.length === 0) return rows
  const wanted = new Set(orderIds.map(String))
  return rows.filter((r) => wanted.has(String(r.orderId)))
}

/** Replace a PO's lines with these (no stock movement — stock moves on receipt). */
export async function saveOrderLines(orderId: string, lines: PurchaseOrderLineInput[]): Promise<number> {
  if (!db) return 0
  await db.delete(schema.purchaseOrderItems).where(eq(schema.purchaseOrderItems.orderId, orderId))
  for (const l of lines) {
    await db.insert(schema.purchaseOrderItems).values({
      id: randomUUID(),
      orderId,
      product: l.product || null,
      sku: l.sku || null,
      productId: l.productId ?? null,
      variantId: l.variantId ?? null,
      qty: l.qty,
      weight: l.weight,
      rate: l.rate,
      amount: l.amount,
    })
  }
  return lines.length
}

// ─── Purchase returns ───────────────────────────────────────────────────────

export interface PurchaseReturnLineInput {
  product: string
  sku: string
  /** Catalogue id of the product the line names — NULL on hand-typed lines. */
  productId?: string | null
  /** The variant returned; NULL/absent = the product itself (flat line). */
  variantId?: string | null
  qty: number
  weight: number
  rate: number
  amount: number
}

/** Normalise + total purchase-return lines. */
export function normalizeReturnLines(raw: unknown): PurchaseReturnLineInput[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((it) => {
      const item = it && typeof it === 'object' ? (it as Record<string, unknown>) : {}
      const weight = Number(item.weight ?? 0) || 0
      const rate = Number(item.rate ?? 0) || 0
      const amount =
        weight > 0 && rate > 0 ? round2(weight * rate) : round2(Number(item.amount ?? 0) || 0)
      return {
        product: String(item.product ?? item.title ?? '').trim(),
        sku: String(item.sku ?? '').trim(),
        ...catalogueIds(item),
        qty: Math.max(1, Math.floor(Number(item.qty ?? 1) || 1)),
        weight,
        rate,
        amount,
      }
    })
    .filter((it) => it.sku !== '' || it.product !== '')
}

export function returnLineTotals(lines: PurchaseReturnLineInput[]) {
  return {
    items: lines.length,
    weight: round2(lines.reduce((a, l) => a + l.weight, 0)),
    amount: round2(lines.reduce((a, l) => a + l.amount, 0)),
  }
}

export async function getReturnLines(returnId: string) {
  if (!db) return []
  return db
    .select()
    .from(schema.purchaseReturnItems)
    .where(eq(schema.purchaseReturnItems.returnId, returnId))
}

/** The minimal line shape the return stock guard needs. */
interface ReturnStockLine {
  sku: unknown
  product?: unknown
  qty: unknown
  productId?: unknown
  variantId?: unknown
}

/**
 * A return can only send back metal the destination store actually received.
 *
 * `purchase_return_out` is a real deduction, not a clamp, so the guard has to
 * run BEFORE the movement. Line `variantId` is authoritative (a renamed SKU
 * must not redirect the deduction to today's catalogue); SKU lookup stays the
 * legacy fallback for old lines that have no stored variant. Demand is
 * aggregated per product/variant/location so two lines cannot each pass on the
 * same last unit.
 */
async function assertReturnStockAvailable(
  client: DbClient | Tx,
  lines: ReturnStockLine[],
  requestedLocationId?: string | null,
): Promise<void> {
  const locationId = await resolveMovementLocation(requestedLocationId, client as never)
  const buckets = new Map<string, {
    resolved: StockSkuResolution
    name: string
    requested: number
  }>()

  for (const line of lines) {
    const sku = String(line.sku ?? '').trim()
    const qty = Math.floor(Number(line.qty ?? 0))
    if (!sku || qty <= 0) continue

    let resolved: StockSkuResolution | null = null
    const variantId = String(line.variantId ?? '').trim()
    if (variantId) {
      // Resolve the stored variant to its PARENT: movements are always journaled
      // under the product SKU, with variantId pinning the exact bucket.
      const [variant] = await client
        .select({ id: schema.productVariants.id, productId: schema.productVariants.productId })
        .from(schema.productVariants)
        .where(eq(schema.productVariants.id, variantId))
        .limit(1)
      if (variant) {
        const [parent] = await client
          .select({ id: schema.products.id, sku: schema.products.sku })
          .from(schema.products)
          .where(eq(schema.products.id, variant.productId))
          .limit(1)
          .for('update')
        if (parent?.sku) {
          const [locked] = await client
            .select({ id: schema.productVariants.id })
            .from(schema.productVariants)
            .where(eq(schema.productVariants.id, variant.id))
            .limit(1)
            .for('update')
          if (locked) resolved = { productId: parent.id, ledgerSku: parent.sku, variantId: locked.id }
        }
      }
    }
    if (!resolved) resolved = await resolveStockSku(client as never, sku)
    if (!resolved) continue // unknown SKUs keep the existing skip-and-warn behaviour

    const key = `${resolved.productId}|${resolved.variantId ?? ''}|${locationId}`
    const bucket = buckets.get(key)
    if (bucket) bucket.requested += qty
    else buckets.set(key, {
      resolved,
      name: String(line.product ?? '').trim() || sku,
      requested: qty,
    })
  }
  if (buckets.size === 0) return

  const [loc] = await client
    .select({ name: schema.inventoryLocations.name })
    .from(schema.inventoryLocations)
    .where(eq(schema.inventoryLocations.id, locationId))
    .limit(1)

  const short: InsufficientStockDetail[] = []
  for (const { resolved, name, requested } of buckets.values()) {
    const available = await availableAtLocation(client as never, resolved, locationId)
    if (requested <= available) continue
    short.push({
      sku: resolved.ledgerSku,
      name,
      available,
      requested,
      shortage: requested - available,
      productId: resolved.productId,
      variantId: resolved.variantId ?? null,
      locationId,
      ...(loc?.name ? { location: loc.name } : {}),
    })
  }
  if (short.length > 0) throw new InsufficientStockError(short)
}

/**
 * Save a return's lines and, when it is being *received*, take that stock back
 * out. A pending or approved return is just paperwork — nothing moves until the
 * goods actually come back, which is the same rule purchase invoices follow.
 */
export async function saveReturnLines(
  tx: DbClient,
  returnId: string,
  lines: PurchaseReturnLineInput[],
  opts: { reverseStock: boolean; locationId?: string | null },
): Promise<{ lines: number; reversed: number }> {
  // Preflight the WHOLE return inside the caller's transaction: a throw here
  // rolls back the header and every line, so no partial return can survive.
  if (opts.reverseStock) {
    await assertReturnStockAvailable(tx as never, lines, opts.locationId ?? null)
  }
  let written = 0
  let reversed = 0
  for (const l of lines) {
    await tx.insert(schema.purchaseReturnItems).values({
      id: randomUUID(),
      returnId,
      product: l.product || null,
      sku: l.sku || null,
      productId: l.productId ?? null,
      variantId: l.variantId ?? null,
      qty: l.qty,
      weight: l.weight,
      rate: l.rate,
      amount: l.amount,
    })
    written += 1
    if (opts.reverseStock && l.sku && l.qty > 0) {
      // Returns must never drive stock negative — you cannot send back metal
      // the shop never received.
      const ok = await applyPurchaseStock(l.sku, -l.qty, {
        locationId: opts.locationId ?? null,
        variantId: l.variantId ?? null,
        tx: tx as never,
      })
      if (ok) reversed += 1
      else logger.warn({ sku: l.sku, qty: l.qty, returnId }, 'Purchase return skipped: SKU not found')
    }
  }
  return { lines: written, reversed }
}

/** Put a received return's stock back (undo / reinstate). */
export async function restoreReturnStock(returnId: string, tx?: Tx): Promise<number> {
  const client = tx ?? db
  if (!client) return 0
  const lines = await client
    .select()
    .from(schema.purchaseReturnItems)
    .where(eq(schema.purchaseReturnItems.returnId, returnId))
  // A return leaves the shop the goods were received into, so it resolves
  // through the original invoice rather than defaulting to the main store.
  const [ret] = await client
    .select({ invoiceId: schema.purchaseReturns.invoiceId })
    .from(schema.purchaseReturns)
    .where(eq(schema.purchaseReturns.id, returnId))
    .limit(1)
  const locationId = ret?.invoiceId ? await invoiceLocation(client, String(ret.invoiceId)) : null
  let restored = 0
  for (const l of lines) {
    const sku = String(l.sku ?? '')
    if (!sku) continue
    const variantId = (l.variantId as string | null) ?? null
    if (await applyPurchaseStock(sku, Math.floor(Number(l.qty ?? 0)), { locationId, tx, variantId })) restored += 1
  }
  return restored
}

/** Take a received return's stock back out again (undoing a receipt). */
export async function reverseReturnStock(returnId: string, tx?: Tx): Promise<number> {
  const client = tx ?? db
  if (!client) return 0
  const lines = await client
    .select()
    .from(schema.purchaseReturnItems)
    .where(eq(schema.purchaseReturnItems.returnId, returnId))
  const [ret] = await client
    .select({ invoiceId: schema.purchaseReturns.invoiceId })
    .from(schema.purchaseReturns)
    .where(eq(schema.purchaseReturns.id, returnId))
    .limit(1)
  const locationId = ret?.invoiceId ? await invoiceLocation(client, String(ret.invoiceId)) : null
  // The PATCH path takes stock back out too; it needs the same guard as POST.
  await assertReturnStockAvailable(
    client as never,
    lines.map((l) => ({
      sku: String(l.sku ?? ''),
      product: l.product as string | null,
      qty: Number(l.qty ?? 0),
      productId: l.productId as string | null,
      variantId: l.variantId as string | null,
    })),
    locationId,
  )
  let reversed = 0
  for (const l of lines) {
    const sku = String(l.sku ?? '')
    if (!sku) continue
    const variantId = (l.variantId as string | null) ?? null
    if (await applyPurchaseStock(sku, -Math.floor(Number(l.qty ?? 0)), { locationId, tx, variantId })) reversed += 1
  }
  return reversed
}

// ─── Order reconciliation ───────────────────────────────────────────────────

export interface OrderReceipt {
  orderId: string
  number: string
  supplier: string | null
  status: string | null
  orderedQty: number
  orderedWeight: number
  receivedQty: number
  receivedWeight: number
  invoiceCount: number
  invoices: Array<{ id: string; number: string; status: string | null; qty: number; weight: number; date: string | null }>
  /** True when a cancelled invoice is counted; cancelled ones are ignored. */
  shortBy: number
  overBy: number
}

/**
 * Ordered vs received for a purchase order. Cancelled invoices are ignored —
 * counting them would make a short shipment look complete the moment someone
 * voided the invoice that recorded it.
 */
export async function reconcileOrder(orderId: string): Promise<OrderReceipt | null> {
  if (!db) return null
  const [order] = await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, orderId)).limit(1)
  if (!order) return null
  const orderedLines = await db
    .select()
    .from(schema.purchaseOrderItems)
    .where(eq(schema.purchaseOrderItems.orderId, orderId))
  const invoices = await db
    .select()
    .from(schema.purchaseInvoices)
    .where(eq(schema.purchaseInvoices.orderId, orderId))

  const live = invoices.filter((i) => String(i.status ?? '').toLowerCase() !== 'cancelled')
  const sum = (rows: Array<{ qty?: unknown; weight?: unknown }>, key: 'qty' | 'weight') =>
    round2(rows.reduce((a, r) => a + (Number(r[key] ?? 0) || 0), 0))

  const orderedQty = orderedLines.length > 0
    ? orderedLines.reduce((a, l) => a + (Number(l.qty ?? 0) || 0), 0)
    : Number(order.qty ?? 0) || 0
  const orderedWeight = orderedLines.length > 0
    ? round2(
        orderedLines.reduce(
          (a, l) => a + (Math.max(1, Math.floor(Number(l.qty ?? 1) || 1)) * (Number(l.weight ?? 0) || 0)),
          0,
        ),
      )
    : Number(order.weight ?? 0) || 0
  const receivedQty = sum(live, 'qty')
  const receivedWeight = sum(live, 'weight')

  return {
    orderId: order.id,
    number: order.number,
    supplier: order.supplier ?? null,
    status: order.status ?? null,
    orderedQty,
    orderedWeight,
    receivedQty,
    receivedWeight,
    invoiceCount: live.length,
    invoices: live.map((i) => ({
      id: i.id,
      number: i.number,
      status: i.status ?? null,
      qty: Number(i.qty ?? 0) || 0,
      weight: Number(i.weight ?? 0) || 0,
      date: i.date ?? null,
    })),
    shortBy: round2(Math.max(0, orderedQty - receivedQty)),
    overBy: round2(Math.max(0, receivedQty - orderedQty)),
  }
}

// ─── Supplier payments ──────────────────────────────────────────────────────

export interface SupplierAllocation {
  invoiceId: string
  invoiceNumber: string
  amount: number
  settled: boolean
}

/**
 * Record a payment against a supplier and allocate it oldest-invoice-first.
 * Allocation is bounded by each invoice's *balance* (total − paid), which is
 * what makes repeated partial payments settle correctly and stops a supplier
 * being over-paid.
 *
 * Everything happens inside ONE transaction with the candidate invoice rows
 * locked FOR UPDATE: the balance is re-read under the lock, so two payments
 * racing on the same invoice can never both read the same stale balance and
 * over-allocate it. Writing the ledger row outside that transaction (as an
 * earlier version did) could leave invoices marked paid with no payment
 * recorded if the process died in between.
 */
export async function recordSupplierPayment(input: {
  supplier: string
  amount: number
  method: string
  note?: string | null
  createdBy?: string | null
  /** Restrict allocation to these invoice ids (defaults to all open ones). */
  allocate?: string[] | null
  ref?: string | null
}): Promise<
  | { ok: true; ref: string; paymentId: string; allocations: SupplierAllocation[]; outstanding: number; settled: string[]; replayed: boolean }
  | { ok: false; error: string; status?: number }
> {
  if (!db) return { ok: false, error: 'Database not configured' }
  const supplier = input.supplier.trim()
  const amount = round2(input.amount)
  if (!supplier) return { ok: false, error: 'supplier required' }
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: 'amount must be > 0' }

  const requestedRef = String(input.ref ?? '').trim().slice(0, 80)
  if (requestedRef) {
    const [existing] = await db
      .select()
      .from(schema.supplierPayments)
      .where(eq(schema.supplierPayments.ref, requestedRef))
      .limit(1)
    if (existing) {
      // A `ref` is an idempotency key, not a free-for-all: the retry must be
      // the SAME payment. Reusing it for another supplier or a different
      // amount is a client bug (or a replay attempt), and answering with the
      // wrong payment would silently book it against the wrong supplier.
      const existingSupplier = String(existing.supplier ?? '').trim()
      const existingAmount = round2(Number(existing.amount ?? 0))
      if (existingSupplier !== supplier || existingAmount !== amount) {
        return {
          ok: false,
          status: 409,
          error: `Payment ref "${requestedRef}" already belongs to ${existingSupplier} (${existingAmount.toFixed(2)}) and cannot be reused for ${supplier} (${amount.toFixed(2)})`,
        }
      }
      const saved = await db
        .select()
        .from(schema.supplierPaymentAllocations)
        .where(eq(schema.supplierPaymentAllocations.paymentId, existing.id))
      const allocations: SupplierAllocation[] = saved.map((row) => ({
        invoiceId: String(row.invoiceId),
        invoiceNumber: String(row.invoiceNumber),
        amount: round2(Number(row.amount ?? 0)),
        settled: false,
      }))
      const summary = await payableSummary()
      const outstanding = round2(summary.suppliers.find((row) => row.supplier === supplier)?.outstanding ?? 0)
      return {
        ok: true,
        ref: String(existing.ref),
        paymentId: String(existing.id),
        allocations,
        outstanding,
        settled: [],
        // Idempotent replay: the caller must NOT re-post the journal.
        replayed: true,
      }
    }
  }

  const paymentId = randomUUID()
  const ref = requestedRef || `SP-${Date.now().toString(36).toUpperCase()}${randomUUID().slice(0, 2).toUpperCase()}`
  const now = new Date().toISOString()

  const result = await db.transaction(async (tx) => {
    // Lock the candidate rows so a concurrent payment for the same supplier
    // cannot slip in between reading the balances and writing them.
    const open = await tx
      .select()
      .from(schema.purchaseInvoices)
      .where(
        and(
          eq(schema.purchaseInvoices.supplier, supplier),
          // Exactly the invoices the Payables report treats as payable: a
          // draft/void/refunded invoice is not money owed, so a payment must
          // never allocate to one.
          sql`lower(coalesce(${schema.purchaseInvoices.status}, '')) not in ('paid', 'settled', 'cancelled', 'void', 'draft', 'refunded')`,
        ),
      )
      .orderBy(asc(schema.purchaseInvoices.date))
      .for('update')

    // Purchase returns/credit notes reduce what is owed. They are applied to
    // their invoice when one is named; an unlinked supplier credit is applied
    // oldest-invoice-first, exactly like the Payables report. Ignoring them
    // here would let a supplier payment exceed the true outstanding balance.
    const returnRows = await tx
      .select({ invoiceId: schema.purchaseReturns.invoiceId, amount: schema.purchaseReturns.amount, status: schema.purchaseReturns.status })
      .from(schema.purchaseReturns)
      .where(eq(schema.purchaseReturns.supplier, supplier))
    const inactiveReturns = new Set(['cancelled', 'rejected', 'pending', 'approved'])
    const invoiceCredits = new Map<string, number>()
    let supplierCredit = 0
    for (const row of returnRows) {
      if (inactiveReturns.has(String(row.status ?? '').toLowerCase())) continue
      const credit = round2(Number(row.amount ?? 0))
      if (credit <= 0) continue
      if (row.invoiceId) {
        invoiceCredits.set(String(row.invoiceId), round2((invoiceCredits.get(String(row.invoiceId)) ?? 0) + credit))
      } else {
        supplierCredit = round2(supplierCredit + credit)
      }
    }
    const balances = new Map<string, number>()
    const supplierCreditsApplied = new Map<string, number>()
    for (const inv of open) {
      balances.set(inv.id, invoicePayable(inv, new Map(), invoiceCredits.get(inv.id) ?? 0))
    }
    for (const inv of open) {
      if (supplierCredit <= 0.009) break
      const balance = balances.get(inv.id) ?? 0
      const applied = round2(Math.min(balance, supplierCredit))
      if (applied <= 0) continue
      balances.set(inv.id, round2(balance - applied))
      supplierCreditsApplied.set(inv.id, applied)
      supplierCredit = round2(supplierCredit - applied)
    }

    const eligible = open
      .filter((inv) => (balances.get(inv.id) ?? 0) > 0)
      .filter((inv) => !input.allocate || input.allocate.map(String).includes(inv.id))
    if (eligible.length === 0) return { ok: false as const, error: 'No outstanding invoices for this supplier' }

    const outstanding = round2(eligible.reduce((a, inv) => a + (balances.get(inv.id) ?? 0), 0))
    if (amount > outstanding + 0.01) {
      return { ok: false as const, error: `Amount exceeds outstanding (${outstanding.toFixed(2)})` }
    }

    const allocations: SupplierAllocation[] = []
    let remaining = amount
    for (const inv of eligible) {
      if (remaining <= 0.009) break
      const balance = balances.get(inv.id) ?? 0
      const applied = round2(Math.min(balance, remaining))
      if (applied <= 0) continue
      remaining = round2(remaining - applied)
      const paidSoFar = round2(Number(inv.paidAmount ?? 0) + applied)
      const netTotal = round2(Math.max(0,
        Number(inv.total ?? 0) + Number(inv.tcsAmount ?? 0)
        - (invoiceCredits.get(inv.id) ?? 0)
        - (supplierCreditsApplied.get(inv.id) ?? 0),
      ))
      const fullySettled = paidSoFar >= netTotal - 0.01
      allocations.push({ invoiceId: inv.id, invoiceNumber: inv.number, amount: applied, settled: fullySettled })
      await tx
        .update(schema.purchaseInvoices)
        .set({ paidAmount: paidSoFar, status: fullySettled ? 'paid' : 'partial' })
        .where(eq(schema.purchaseInvoices.id, inv.id))
    }

    // Ledger row and its allocations commit with the balances above, or not at all.
    await tx.insert(schema.supplierPayments).values({
      id: paymentId,
      ref,
      supplier,
      amount,
      method: input.method,
      note: input.note ?? null,
      date: now,
      createdBy: input.createdBy ?? null,
    } as any)
    for (const a of allocations) {
      await tx.insert(schema.supplierPaymentAllocations).values({
        id: randomUUID(),
        paymentId,
        invoiceId: a.invoiceId,
        invoiceNumber: a.invoiceNumber,
        amount: a.amount,
      })
    }

    return { ok: true as const, outstanding, allocations }
  })

  if (!result.ok) return result

  const { outstanding, allocations } = result
  logger.info({ supplier, amount, ref, allocations }, 'Supplier payment recorded')
  return {
    ok: true,
    ref,
    paymentId,
    allocations,
    outstanding: round2(outstanding - amount),
    settled: allocations.filter((a) => a.settled).map((a) => a.invoiceNumber),
    replayed: false,
  }
}

export async function getSupplierPayments(supplier?: string | null, limit = 50) {
  if (!db) return []
  return db
    .select()
    .from(schema.supplierPayments)
    .where(supplier ? eq(schema.supplierPayments.supplier, supplier) : undefined)
    .orderBy(desc(schema.supplierPayments.date))
    .limit(limit)
}

export async function getPaymentAllocations(paymentId: string) {
  if (!db) return []
  return db
    .select()
    .from(schema.supplierPaymentAllocations)
    .where(eq(schema.supplierPaymentAllocations.paymentId, paymentId))
}

// ─── Dues + aging ───────────────────────────────────────────────────────────

export interface SupplierAging {
  supplier: string | null
  invoiceCount: number
  total: number
  paid: number
  balance: number
  oldestDate: string | null
  /**
   * Aging buckets, named to match the receivables aging used elsewhere in the
   * app: `current` is not yet due (0 days), `d1_30` is 1–30 days past the due
   * date, `d31_60` is 31–60 and `d60plus` is over 60.
   */
  current: number
  d1_30: number
  d31_60: number
  d60plus: number
}

/** Days since a date, in whole days (0 for today). */
function daysSince(value: string | null | undefined): number {
  if (!value) return 0
  const then = new Date(value).getTime()
  if (!Number.isFinite(then)) return 0
  return Math.max(0, Math.floor((Date.now() - then) / 86_400_000))
}

/**
 * Outstanding supplier dues with an aging split. Cancelled invoices are
 * excluded — they were previously counted as money owed, which meant the
 * headline total could never be paid off.
 */
export type AgingBucketKey = 'current' | 'd1_30' | 'd31_60' | 'd60plus'

/**
 * Which aging bucket an invoice of a given age falls into. Boundaries match
 * the receivables aging: today is `current`, then 1–30, 31–60 and 60+.
 */
export function agingBucketFor(ageDays: number): AgingBucketKey {
  const age = Number(ageDays)
  if (!Number.isFinite(age) || age <= 0) return 'current'
  if (age <= 30) return 'd1_30'
  if (age <= 60) return 'd31_60'
  return 'd60plus'
}

const INACTIVE_PAYABLE_INVOICE_STATUSES = new Set(['cancelled', 'void', 'draft', 'refunded', 'paid', 'settled'])
const INACTIVE_PAYABLE_RETURN_STATUSES = new Set(['cancelled', 'rejected', 'pending', 'approved'])

/**
 * Accepted purchase returns reduce what is owed. A return that names its
 * invoice credits that invoice; an unlinked return is a supplier credit that
 * settles invoices oldest-first — the same rule the payment allocator and the
 * Payables report use, so every surface quotes one payable.
 */
function payableReturnCredits(
  returns: Array<{ invoiceId?: string | null; amount?: unknown; status?: string | null }>,
): { byInvoice: Map<string, number>; unlinked: number } {
  const byInvoice = new Map<string, number>()
  let unlinked = 0
  for (const row of returns) {
    if (INACTIVE_PAYABLE_RETURN_STATUSES.has(String(row.status ?? '').toLowerCase())) continue
    const amount = round2(Number(row.amount ?? 0))
    if (amount <= 0) continue
    if (row.invoiceId) {
      const key = String(row.invoiceId)
      byInvoice.set(key, round2((byInvoice.get(key) ?? 0) + amount))
    } else {
      unlinked = round2(unlinked + amount)
    }
  }
  return { byInvoice, unlinked }
}

/** Gross payable of an invoice: total + TCS, matching the payables report. */
const payableGross = (row: { total?: unknown; tcsAmount?: unknown }) =>
  round2(Math.max(0, round2(Number(row.total ?? 0)) + round2(Number(row.tcsAmount ?? 0))))

export async function collectSupplierDues(): Promise<SupplierAging[]> {
  if (!db) return []
  const [rows, returns] = await Promise.all([
    db
      .select({
        id: schema.purchaseInvoices.id,
        supplier: schema.purchaseInvoices.supplier,
        number: schema.purchaseInvoices.number,
        status: schema.purchaseInvoices.status,
        date: schema.purchaseInvoices.date,
        total: schema.purchaseInvoices.total,
        tcsAmount: schema.purchaseInvoices.tcsAmount,
        paidAmount: schema.purchaseInvoices.paidAmount,
      })
      .from(schema.purchaseInvoices),
    db
      .select({
        invoiceId: schema.purchaseReturns.invoiceId,
        supplier: schema.purchaseReturns.supplier,
        amount: schema.purchaseReturns.amount,
        status: schema.purchaseReturns.status,
      })
      .from(schema.purchaseReturns),
  ])

  const creditsBySupplier = new Map<string, { byInvoice: Map<string, number>; unlinked: number }>()
  for (const row of returns) {
    const key = supplierName(row.supplier)
    const current = creditsBySupplier.get(key) ?? { byInvoice: new Map<string, number>(), unlinked: 0 }
    if (!INACTIVE_PAYABLE_RETURN_STATUSES.has(String(row.status ?? '').toLowerCase())) {
      const amount = round2(Number(row.amount ?? 0))
      if (amount > 0) {
        if (row.invoiceId) {
          current.byInvoice.set(String(row.invoiceId), round2((current.byInvoice.get(String(row.invoiceId)) ?? 0) + amount))
        } else {
          current.unlinked = round2(current.unlinked + amount)
        }
      }
    }
    creditsBySupplier.set(key, current)
  }

  const bySupplier = new Map<string, typeof rows>()
  for (const row of rows) {
    if (INACTIVE_PAYABLE_INVOICE_STATUSES.has(String(row.status ?? '').toLowerCase())) continue
    const key = supplierName(row.supplier)
    bySupplier.set(key, [...(bySupplier.get(key) ?? []), row])
  }

  const result: SupplierAging[] = []
  for (const [key, supplierRows] of bySupplier) {
    const credits = creditsBySupplier.get(key) ?? { byInvoice: new Map<string, number>(), unlinked: 0 }
    let unlinked = credits.unlinked
    const entry: SupplierAging = {
      supplier: supplierRows[0]?.supplier ?? null,
      invoiceCount: 0,
      total: 0,
      paid: 0,
      balance: 0,
      oldestDate: null,
      current: 0,
      d1_30: 0,
      d31_60: 0,
      d60plus: 0,
    }
    const ordered = [...supplierRows].sort((a, b) =>
      String(a.date ?? '').localeCompare(String(b.date ?? ''))
      || String(a.number ?? '').localeCompare(String(b.number ?? ''))
      || String(a.id).localeCompare(String(b.id)),
    )
    for (const r of ordered) {
      const gross = payableGross(r)
      const invoiceCredit = Math.min(gross, credits.byInvoice.get(String(r.id)) ?? 0)
      let balance = round2(Math.max(0, gross - round2(Number(r.paidAmount ?? 0)) - invoiceCredit))
      const applied = round2(Math.min(balance, unlinked))
      balance = round2(balance - applied)
      unlinked = round2(unlinked - applied)
      if (balance <= 0) continue
      const age = daysSince(r.date)
      entry.invoiceCount += 1
      entry.total = round2(entry.total + gross)
      entry.paid = round2(entry.paid + round2(Number(r.paidAmount ?? 0)))
      entry.balance = round2(entry.balance + balance)
      const bucket = agingBucketFor(age)
      entry[bucket] = round2(entry[bucket] + balance)
      const oldestDate = r.date ? String(r.date).slice(0, 10) : null
      entry.oldestDate = !entry.oldestDate || (oldestDate && oldestDate < entry.oldestDate) ? oldestDate : entry.oldestDate
    }
    if (entry.invoiceCount > 0) result.push(entry)
  }
  return result.sort((a, b) => b.balance - a.balance)
}

/** Open invoices for one supplier, oldest first — for the payment dialog. */
export async function getSupplierOpenInvoices(supplier: string) {
  if (!db) return []
  const [rows, returns] = await Promise.all([
    db
      .select()
      .from(schema.purchaseInvoices)
      .where(eq(schema.purchaseInvoices.supplier, supplier))
      .orderBy(asc(schema.purchaseInvoices.date)),
    db
      .select({
        invoiceId: schema.purchaseReturns.invoiceId,
        amount: schema.purchaseReturns.amount,
        status: schema.purchaseReturns.status,
      })
      .from(schema.purchaseReturns)
      .where(eq(schema.purchaseReturns.supplier, supplier)),
  ])
  const credits = payableReturnCredits(returns)
  let unlinked = credits.unlinked
  const open: Array<{
    id: string
    number: string
    date: string | null
    total: number
    paidAmount: number
    balance: number
    ageDays: number
  }> = []
  for (const r of rows) {
    if (INACTIVE_PAYABLE_INVOICE_STATUSES.has(String(r.status ?? '').toLowerCase())) continue
    const gross = payableGross(r)
    const invoiceCredit = Math.min(gross, credits.byInvoice.get(String(r.id)) ?? 0)
    let balance = round2(Math.max(0, gross - round2(Number(r.paidAmount ?? 0)) - invoiceCredit))
    const applied = round2(Math.min(balance, unlinked))
    balance = round2(balance - applied)
    unlinked = round2(unlinked - applied)
    if (balance <= 0) continue
    open.push({
      id: r.id,
      number: r.number,
      date: r.date ?? null,
      total: gross,
      paidAmount: round2(Number(r.paidAmount ?? 0)),
      balance,
      ageDays: daysSince(r.date),
    })
  }
  return open
}

// ─── Auto invoice: purchase order → purchase invoice ────────────────────────

export type EnsurePurchaseInvoiceResult =
  | { ok: true; action: 'created' | 'refreshed'; invoice: typeof schema.purchaseInvoices.$inferSelect }
  | { ok: false; skipped: string }

/**
 * Raise (and keep in step) the purchase invoice linked to a purchase order.
 *
 * Called every time a PO's lines are saved: a new order gets its invoice
 * immediately, and editing the order refreshes the one it already has — one
 * live invoice per order (cancelled ones are ignored), idempotent under
 * retries. The invoice mirrors the manual POST /db/purchase-invoices flow:
 *
 *  - line weight is the TOTAL for the line (qty × per-piece weight), which is
 *    what reconcileOrder compares ordered weight against;
 *  - tax carries the order's GST rate per line, so the invoice total matches
 *    the order's grand total (the PO discount has no invoice column — same as
 *    the manual flow);
 *  - stock moves now, because in this app a purchase invoice IS the receipt
 *    (cancel or delete the invoice to take the stock back out).
 *
 * Skips (never errors) when the order has no supplier or no line items — a
 * header-only row can't be billed.
 */
export async function ensurePurchaseInvoiceForOrder(orderId: string): Promise<EnsurePurchaseInvoiceResult> {
  if (!db) return { ok: false, skipped: 'database unavailable' }
  const [order] = await db.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, orderId)).limit(1)
  if (!order) return { ok: false, skipped: 'order not found' }
  const supplier = String(order.supplier ?? '').trim()
  if (!supplier) return { ok: false, skipped: 'order has no supplier' }
  const lines = await getOrderLines([orderId])
  if (lines.length === 0) return { ok: false, skipped: 'order has no line items' }

  // GST rate on the order (NULL predates the columns — 3% is the app default,
  // same rule as poGstRate in the route file). The cast keeps the legacy
  // empty-string guard: numeric columns have come back as '' before.
  const gstRaw = order.gst as unknown
  const gstRate = gstRaw == null || gstRaw === '' ? 3 : Number(gstRaw) || 0

  // PO line amount is qty × per-piece weight × rate; invoice cost is
  // total-weight × rate, so the weight must be the line total here. A Piece
  // Rate line has no weight/rate pair at all — its amount IS the price — so
  // it must survive the conversion at the value the PO agreed, not collapse
  // to a ₹0 cost.
  const items = normalizePurchaseItems(
    lines.map((l) => {
      const qty = Math.max(1, Math.floor(Number(l.qty ?? 1) || 1))
      const perPieceWeight = Number(l.weight ?? 0) || 0
      const rate = Number(l.rate ?? 0) || 0
      const weighted = perPieceWeight > 0 && rate > 0
      const weight = weighted ? round2(qty * perPieceWeight) : 0
      const cost = weighted ? round2(weight * rate) : round2(Number(l.amount ?? 0) || 0)
      return {
        product: l.product ?? '',
        sku: l.sku ?? '',
        productId: (l.productId as string | null) ?? null,
        variantId: (l.variantId as string | null) ?? null,
        qty,
        weight,
        rate: weighted ? rate : 0,
        cost,
        tax: round2((cost * gstRate) / 100),
      }
    }),
  )
  if (items.length === 0) return { ok: false, skipped: 'order has no billable lines' }
  const totals = purchaseTotals(items)

  const linked = await db
    .select()
    .from(schema.purchaseInvoices)
    .where(eq(schema.purchaseInvoices.orderId, orderId))
  const existing = linked.find((i) => String(i.status ?? '').toLowerCase() !== 'cancelled') ?? null

  const locationId = await resolveMovementLocation(null)

  if (existing) {
    // Same guard as the manual PATCH: never drop the total below what has
    // already been paid against the invoice.
    const paid = Number(existing.paidAmount ?? 0)
    if (paid > 0 && totals.total + 0.01 < paid) {
      return { ok: false, skipped: `linked invoice ${existing.number} is paid more than the new total` }
    }
    const gstSplit = splitInputGst(totals.tax, existing.supplierGstin, await getBusinessState())
    const invoice = await db.transaction(async (tx) => {
      // Replace the lines exactly like the manual edit does: reverse the old
      // stock, rewrite the lines, re-apply stock.
      await reversePurchaseStock(existing.id, tx as never)
      await tx.delete(schema.purchaseInvoiceItems).where(eq(schema.purchaseInvoiceItems.invoiceId, existing.id))
      const [row] = await tx
        .update(schema.purchaseInvoices)
        .set({
          supplier,
          items: totals.qty,
          qty: totals.qty,
          weight: totals.weight,
          rate: totals.rate,
          cost: totals.cost,
          tax: totals.tax,
          total: totals.total,
          supplierState: gstSplit.supplierState || null,
          cgst: gstSplit.cgst,
          sgst: gstSplit.sgst,
          igst: gstSplit.igst,
        })
        .where(eq(schema.purchaseInvoices.id, existing.id))
        .returning()
      await saveInvoiceItems(tx as never, existing.id, items, { addStock: true, locationId: existing.locationId ?? locationId })
      return row
    })
    if (!invoice) return { ok: false, skipped: 'invoice refresh failed' }
    return { ok: true, action: 'refreshed', invoice }
  }

  const id = randomUUID()
  const number = await mintPurchaseInvoiceNumber()
  const gstSplit = splitInputGst(totals.tax, null, await getBusinessState())
  const invoice = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.purchaseInvoices)
      .values({
        id,
        number,
        supplier,
        items: totals.qty,
        qty: totals.qty,
        weight: totals.weight,
        rate: totals.rate,
        cost: totals.cost,
        tax: totals.tax,
        total: totals.total,
        paidAmount: 0,
        supplierGstin: null,
        supplierState: gstSplit.supplierState || null,
        cgst: gstSplit.cgst,
        sgst: gstSplit.sgst,
        igst: gstSplit.igst,
        tcsRate: 0,
        tcsAmount: 0,
        // Link back so reconcileOrder counts it as received against the order.
        orderId: order.id,
        // 'pending' is the manual endpoint's default for an unpaid invoice.
        status: 'pending',
        date: order.date ? String(order.date) : new Date().toISOString(),
        locationId,
      })
      .returning()
    await saveInvoiceItems(tx as never, id, items, { addStock: true, locationId })
    return row
  })
  if (!invoice) return { ok: false, skipped: 'invoice create failed' }
  return { ok: true, action: 'created', invoice }
}

/**
 * `PI-YYYY-NNNN` — the same shape the New Invoice dialog mints. The
 * count-based suffix can collide after a delete, so the first free number
 * wins here; the unique index backs the whole thing up.
 */
async function mintPurchaseInvoiceNumber(): Promise<string> {
  if (!db) throw new Error('database unavailable')
  const year = new Date().getFullYear()
  const used = new Set(
    (await db.select({ number: schema.purchaseInvoices.number }).from(schema.purchaseInvoices)).map((r) => String(r.number)),
  )
  for (let n = 1; n < 100000; n++) {
    const candidate = `PI-${year}-${String(n).padStart(4, '0')}`
    if (!used.has(candidate)) return candidate
  }
  throw new Error('could not mint a purchase invoice number')
}

/**
 * Next supplier invoice number when recreating a cancelled one: keep
 * everything up to the LAST digit run and bump that run, preserving width
 * (INV-005 → INV-006, PI-2026-0007 → PI-2026-0008). A number with no digits
 * at all falls back to a dated suffix.
 *
 * The trailing run is located with /(\d+)(\D*)$/ plus index arithmetic rather
 * than a splitting pattern: every splitting attempt is either too greedy
 * (a greedy prefix steals the run down to its last digit: PI-2026-0019 →
 * PI-2026-00110) or too lazy (a lazy \D* prefix cannot cross a digit, so
 * multi-run numbers like the minted PI-YYYY-NNNN shape never matched and
 * fell through to the date-suffix fallback).
 *
 * Pure and synchronous — the route owns the clash-retry loop.
 */
export function bumpPurchaseInvoiceNumber(number: string, bump = 1): string {
  const trimmed = String(number ?? '').trim()
  const tail = trimmed.match(/(\d+)(\D*)$/)
  if (!tail || tail.index == null) {
    const now = new Date()
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    return bump === 1 ? `${trimmed}-${stamp}` : `${trimmed}-${stamp}-${bump}`
  }
  const digits = tail[1]
  const next = String(Number(digits) + bump)
  // padStart only pads, never truncates: on overflow (9999 + 1 = 10000) the
  // widened result must win, or we'd emit a mangled extra-digit prefix.
  const width = Math.max(digits.length, next.length)
  return `${trimmed.slice(0, tail.index)}${next.padStart(width, '0')}${tail[2]}`
}

