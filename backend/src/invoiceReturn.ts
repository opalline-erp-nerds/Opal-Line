/**
 * Invoice returns: quantity-aware, per-line, idempotent.
 *
 * The old POST /invoices/:id/return clamped each item only to the *sold*
 * quantity and never looked at previous returns, so two partial returns of the
 * same SKU could restock inventory twice and an invoice stayed 'paid' after a
 * full return. Everything that is easy to get subtly wrong lives here:
 *
 *  - which stored credits count against an invoice (non-cancelled returns only)
 *  - per-SKU rollup of previously returned quantities (variants included — the
 *    rollup is keyed by the exact invoice-item SKU)
 *  - validation of a requested return against sold minus already returned
 *  - the derived invoice status after any return: no returns means keep the
 *    invoice's normal status (paid/issued/…); only returns produce
 *    'partially_returned' / 'fully_returned' — never a blanket
 *    "Refunded/Closed" state for one returned piece.
 *
 * The transactional core (applyInvoiceReturn) receives the caller's Drizzle
 * transaction, so the credit note, the (-amount) payment trail, the inventory
 * restock and the invoice status update all commit or roll back together, and
 * duplicate submissions are rejected by the remaining-quantity check instead
 * of being double-applied.
 *
 * The pure helpers import nothing at runtime (schema.ts is table definitions
 * only), so they are unit-testable without a database; applyInvoiceReturn
 * pulls the stock writer in lazily for the same reason.
 */
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import * as schema from './db/schema'
import type { Tx } from './stock'
import { gstOn } from './invoiceTotals'

/** The invoice-line fields the return logic needs. */
export interface InvoiceLineLike {
  product?: string | null
  sku?: string | null
  /** The exact variant billed. Authoritative for restocking when present. */
  variantId?: string | null
  qty?: number | null
  amount?: number | null
}

/** A persisted sales_returns row: only the fields the rollup reads. */
export interface StoredReturnLike {
  status?: string | null
  returnItems?: unknown
}

/** One entry of a stored return_items jsonb payload (or a legacy {sku, qty}). */
interface StoredReturnItemLike {
  sku?: unknown
  variantId?: unknown
  qty?: unknown
}

/** What the UI needs per invoice line to show sold / returned / remaining. */
export interface ReturnLineSummary {
  sku: string
  /** Null for legacy lines whose invoice item had no stored variant. */
  variantId: string | null
  product: string
  sold: number
  returned: number
  remaining: number
  /** Pro-rata unit value of the line, used for the credit-note amount. */
  unitAmount: number
}

export type InvoiceReturnStatus = 'partially_returned' | 'fully_returned'

function num(v: unknown, fallback = 0): number {
  const n = Number(v ?? fallback)
  return Number.isFinite(n) ? n : 0
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Case-insensitive SKU key — invoice items and return payloads may differ in case. */
export function lineKey(sku: unknown): string {
  return String(sku ?? '').trim().toLowerCase()
}

/**
 * Identity used for return quantities and restock plans.
 *
 * A line with a stored variant is identified by that variant, NOT by the SKU
 * printed on the document: SKUs get renamed, reused or left blank, and two
 * variants can legitimately share one. Legacy lines (variantId NULL) keep the
 * old case-insensitive SKU key, so historical payloads behave exactly as before.
 */
export function returnIdentityKey(sku: unknown, variantId?: unknown): string {
  const variant = String(variantId ?? '').trim()
  return variant ? `variant:${variant}` : lineKey(sku)
}

/**
 * Resolve a request's identity against the lines actually on the document.
 *
 * Clients (and older saved payloads) still send a SKU alone, even when that
 * invoice line is keyed by its immutable variant id. A unique SKU match adopts
 * that line's variant identity, so SKU-only requests keep working for variant
 * lines. An explicit variant always wins; a SKU shared by several variants is
 * ambiguous and must be narrowed by the caller with a variant id.
 */
export function resolveReturnIdentity(
  sku: unknown,
  variantId: unknown,
  lines: Array<{ sku?: unknown; variantId?: unknown }>,
): { key: string; ambiguous: boolean } {
  const explicit = String(variantId ?? '').trim()
  if (explicit) return { key: returnIdentityKey('', explicit), ambiguous: false }

  const key = lineKey(sku)
  if (!key) return { key, ambiguous: false }
  const matches = lines.filter((line) => lineKey(line.sku) === key)
  if (matches.length === 0) return { key, ambiguous: false }

  const variants = new Set(
    matches.map((line) => String(line.variantId ?? '').trim()).filter(Boolean),
  )
  if (variants.size === 0) return { key, ambiguous: false }
  if (variants.size === 1) return { key: returnIdentityKey('', [...variants][0]), ambiguous: false }
  return { key, ambiguous: true }
}

/** The invoice header fields needed to turn returned pieces into a credit note. */
export interface ReturnInvoiceLike {
  subtotal?: unknown
  discount?: unknown
  gst?: unknown
  gstAmount?: unknown
  tdsAmount?: unknown
  grandTotal?: unknown
}

export interface ReturnTotals {
  /** Ex-GST value of the pieces returned (net revenue before discount). */
  taxable: number
  /** Proportional GST liability being reversed. */
  gst: number
  discount: number
  tds: number
  /** Credit-note value: ex-GST line amount + its GST − discount + TDS/TCS — the receivable it reverses. */
  amount: number
}

/**
 * A credit note reverses the customer's RECEIVABLE, not just the ex-GST line
 * amount. GST is taken from the stored invoice `gstAmount` pro-rata (so a full
 * return reverses every paisa of it), falling back to the invoice rate for
 * legacy headers that have no stored GST. Discount and TDS/TCS are reversed on
 * the same basis, which makes a full return credit exactly `grandTotal +
 * tdsAmount` — the same figure `postings.ts` debits to Receivable for the sale
 * and `outstanding.ts` counts as the invoice total, so a full return leaves ₹0
 * due instead of a 2 × tds residue.
 */
export function returnTotals(exGstReturned: number, invoice: ReturnInvoiceLike): ReturnTotals {
  const taxable = round2(num(exGstReturned))
  const invoiceTaxable = round2(num(invoice.subtotal))
  const ratio = invoiceTaxable > 0 ? Math.min(1, Math.max(0, taxable / invoiceTaxable)) : 1
  const full = ratio >= 0.9999
  const storedGst = num(invoice.gstAmount)
  const gst = full
    ? round2(storedGst || gstOn(invoiceTaxable || taxable, num(invoice.gst, 3)))
    : storedGst > 0
      ? round2(storedGst * ratio)
      : gstOn(taxable, num(invoice.gst, 3))
  const discount = round2(num(invoice.discount) * ratio)
  const tds = round2(num(invoice.tdsAmount) * ratio)
  return { taxable, gst, discount, tds, amount: round2(taxable + gst - discount + tds) }
}

/**
 * Journal amounts for one credit note. The return entry mirrors the invoice
 * posting (Dr Receivable `grandTotal + tds`, Dr TDS, Cr Revenue `subtotal -
 * discount`, Cr GST Output), so all three books land back at zero.
 */
export function returnJournalAmounts(creditAmount: number, invoice: ReturnInvoiceLike) {
  const amount = round2(num(creditAmount))
  // The same receivable the sale posted (postings.ts) and outstanding.ts counts.
  const invoiceReceivable = round2(num(invoice.grandTotal) + num(invoice.tdsAmount))
  const ratio = invoiceReceivable > 0 ? Math.min(1, Math.max(0, amount / invoiceReceivable)) : 1
  const storedGst = num(invoice.gstAmount)
  const gst = round2(storedGst > 0
    ? storedGst * ratio
    : gstOn(round2(num(invoice.subtotal) * ratio), num(invoice.gst, 3)))
  const tds = round2(num(invoice.tdsAmount) * ratio)
  // Revenue is the balancing figure: Dr Revenue + Dr GST + Dr TDS = Cr Receivable.
  return { amount, gst, tds, revenue: round2(amount - gst - tds) }
}

const RETURN_STATUSES_EXCLUDED = new Set(['cancelled'])

/** Parse one stored sales_returns.return_items jsonb payload into {sku, qty} rows. */
export function parseStoredReturnItems(raw: unknown): Array<{ sku: string; qty: number; variantId?: string }> {
  if (!raw) return []
  let arr: unknown = raw
  // Tolerate a payload shaped {items:[…]} as well as a plain list of rows.
  if (!Array.isArray(arr)) {
    const items = (raw as Record<string, unknown>).items
    arr = Array.isArray(items) ? items : [raw]
  }
  const out: Array<{ sku: string; qty: number; variantId?: string }> = []
  for (const entry of arr as unknown[]) {
    if (!entry || typeof entry !== 'object') continue
    const it = entry as StoredReturnItemLike
    const sku = String(it.sku ?? '').trim()
    const variantId = String(it.variantId ?? '').trim()
    const qty = Math.floor(num(it.qty))
    if ((!sku && !variantId) || qty <= 0) continue
    out.push({
      sku: lineKey(sku),
      qty,
      ...(variantId ? { variantId } : {}),
    })
  }
  return out
}

/**
 * Roll up the quantities already returned against an invoice, across all
 * persisted returns. Cancelled returns are excluded — they never merged
 * inventory in, so they must not consume returnable quantity either.
 */
export function aggregateReturnedBySku(
  rows: Array<StoredReturnLike | null | undefined>,
  lines: Array<{ sku?: unknown; variantId?: unknown }> = [],
): Map<string, number> {
  const returned = new Map<string, number>()
  for (const row of rows) {
    if (!row || RETURN_STATUSES_EXCLUDED.has(String(row.status ?? '').toLowerCase())) continue
    for (const { sku, qty, variantId } of parseStoredReturnItems(row.returnItems)) {
      // Legacy rows name only the SKU; resolve it to the variant-keyed line
      // when there is one, exactly as a fresh request would.
      const { key, ambiguous } = resolveReturnIdentity(sku, variantId, lines)
      if (ambiguous) continue
      returned.set(key, (returned.get(key) ?? 0) + qty)
    }
  }
  return returned
}

/** Merge a freshly processed return into an existing rollup. */
export function addReturnedQty(returned: Map<string, number>, sku: string, qty: number, variantId?: string | null): void {
  const key = returnIdentityKey(sku, variantId)
  if (!key || qty <= 0) return
  returned.set(key, (returned.get(key) ?? 0) + qty)
}

/**
 * Where the parts of ONE returned SKU line should be restocked (Phase 4).
 *
 * The original invoice item's location is the primary source of truth:
 *   • an explicit operator choice (`explicitLocationId`, RMA receipt) wins;
 *   • otherwise the returned quantity is distributed across that SKU's
 *     invoice items IN ORDER, each leg returning to its own fulfilment
 *     store — cumulative across repeated returns, so a 5@Main + 5@Counter
 *     line sends the first 5 back to Main and the next 5 to Counter;
 *   • items with no stored location (every historical invoice) and SKUs with
 *     no invoice items at all fall back to `fallbackLocationId` (the order's
 *     own store) — and finally to nothing, which is exactly the legacy
 *     default-store behaviour. Nothing is ever guessed: a NULL here has the
 *     same meaning it always had.
 *
 * Pure — shared by the credit-note flow and the RMA flow so both reverse to
 * the same stores.
 */
export function planReturnRestock(
  invoiceItems: Array<{ sku?: string | null; variantId?: string | null; qty?: number | null; locationId?: string | null }>,
  sku: string,
  qty: number,
  opts: {
    /** Stored variant identity. When set, SKU is only a legacy fallback. */
    variantId?: string | null
    explicitLocationId?: string | null
    fallbackLocationId?: string | null
    /**
     * What EARLIER returns on this invoice already put back, per store
     * (`priorRestockLegs`). Distribution continues where they left off, so a
     * second partial return can never re-fill the first store past what that
     * store actually sold.
     */
    prior?: Array<{ locationId?: string | null; qty: number }>
  } = {},
): Array<{ qty: number; locationId?: string | null }> {
  const amount = Math.max(0, Math.floor(Number(qty) || 0))
  if (amount === 0) return []
  if (opts.explicitLocationId) return [{ qty: amount, locationId: opts.explicitLocationId }]
  const fallback = opts.fallbackLocationId ?? null
  const key = lineKey(sku)
  const wantedVariant = String(opts.variantId ?? '').trim()
  // A renamed or blank SKU must not redirect the restock: the stored variant
  // wins. A NULL-variant historical row is consulted only when no row carries
  // that exact variant, and then only if its SKU still matches.
  const hasExactVariant = Boolean(wantedVariant) && invoiceItems.some(
    (row) => String(row.variantId ?? '').trim() === wantedVariant,
  )
  const skuItems = invoiceItems
    .filter((row) => {
      const rowVariant = String(row.variantId ?? '').trim()
      if (wantedVariant) {
        if (rowVariant === wantedVariant) return true
        return !hasExactVariant && !rowVariant && lineKey(row.sku) === key
      }
      // No stored variant on the return = legacy SKU-only behaviour: a SKU
      // match (variant or product row) is deliberately still allowed.
      return lineKey(row.sku) === key
    })
    // Deterministic order (by store id): the first return fills the first
    // store and every later return continues in the same order — combined
    // with the prior-capacity check below, each store stays within what it
    // actually sold, run after run. The stable sort keeps legacy
    // NULL-location rows in their original order.
    .sort((a, b) => String(a.locationId ?? '').localeCompare(String(b.locationId ?? '')))
  if (skuItems.length === 0) return [{ qty: amount, locationId: fallback }]
  const prior = opts.prior ?? []
  const priorAt = (bucket: string | null) =>
    prior.filter((p) => (p.locationId ?? null) === bucket).reduce((a, p) => a + Math.max(0, Math.floor(Number(p.qty) || 0)), 0)
  const legs: Array<{ qty: number; locationId?: string | null }> = []
  let remaining = amount
  for (const row of skuItems) {
    if (remaining <= 0) break
    const soldHere = Math.max(0, Math.floor(Number(row.qty ?? 0)))
    if (soldHere <= 0) continue
    const bucket = row.locationId ?? fallback
    const capacity = Math.max(0, soldHere - priorAt(bucket))
    const take = Math.min(remaining, capacity)
    if (take <= 0) continue
    legs.push({ qty: take, locationId: bucket })
    remaining -= take
  }
  // Validation upstream caps a return at sold − already-returned, so this
  // only fires on a plan-less legacy row whose earlier returns were booked
  // against a different bucket: send the remainder the legacy way rather
  // than silently dropping it.
  if (remaining > 0) legs.push({ qty: remaining, locationId: fallback })
  return legs
}

/**
 * What earlier returns on an invoice actually restocked, per SKU and store —
 * the input `planReturnRestock` needs so repeated partial returns continue
 * where the last one left off.
 *
 * Reads each prior return's stored `restockPlan` (written by the credit-note
 * flow and by RMA receipts since Phase 4). Rows without a plan are booked
 * against `unplannedLocationId` — exactly where those legacy returns put
 * their stock (default store for credit notes, the order's own store for
 * RMAs). Cancelled credit notes are skipped, matching `aggregateReturnedBySku`.
 * RMA rows only count once received (their `receivedItems`); rejected-after-
 * receipt rows have had their restock undone and carry none.
 */
export function priorRestockLegs(
  rows: Array<{ id?: string; status?: string | null; restocked?: boolean | null; returnItems?: unknown; receivedItems?: unknown }>,
  unplannedLocationId: string | null,
  opts: { excludeId?: string } = {},
): Map<string, Array<{ locationId?: string | null; qty: number }>> {
  const out = new Map<string, Array<{ locationId?: string | null; qty: number }>>()
  for (const row of rows) {
    if (!row || RETURN_STATUSES_EXCLUDED.has(String(row.status ?? '').toLowerCase())) continue
    if (opts.excludeId && row.id === opts.excludeId) continue
    // Only a return that ACTUALLY restocked stock contributes: an RMA still
    // in transit (restocked null) or a credit note raised with restock:false
    // moved nothing, so it consumes no store capacity.
    if (row.restocked !== true) continue
    const received = Array.isArray(row.receivedItems) ? (row.receivedItems as Array<Record<string, unknown>>) : []
    const entries = received.length > 0
      ? received
      : Array.isArray(row.returnItems) ? (row.returnItems as Array<Record<string, unknown>>) : []
    for (const entry of entries) {
      const key = returnIdentityKey(String(entry?.sku ?? ''), entry?.variantId)
      const qty = Math.max(0, Math.floor(num(entry?.qty)))
      if (!key || qty <= 0) continue
      const planned = Array.isArray(entry?.restockPlan)
        ? (entry.restockPlan as Array<Record<string, unknown>>)
            .filter((l) => Number(l?.qty) > 0)
            .map((l) => ({ locationId: (l?.locationId as string | null | undefined) ?? null, qty: Math.floor(Number(l.qty)) }))
        : []
      const legs = planned.length > 0 ? planned : [{ locationId: unplannedLocationId, qty }]
      const list = out.get(key)
      if (list) list.push(...legs)
      else out.set(key, legs)
    }
  }
  return out
}

/**
 * Per-line summaries: sold, previously returned, remaining. Every consumer
 * (return endpoint, return-status endpoint, UI) shares these, so the numbers
 * can never drift between what was validated and what is shown.
 *
 * Rows are grouped BY SKU first (Phase 4): a fulfilment split stores the same
 * SKU as one invoice item per store, and returnable quantity is per SKU ACROSS
 * the invoice — never the last row's share of it. Distinct-SKU invoices
 * (every historical one) produce exactly the same summaries as before.
 */
export function summarizeReturnLines(
  invoiceLines: Array<InvoiceLineLike | null | undefined>,
  returnedBySku: Map<string, number>,
): ReturnLineSummary[] {
  const grouped = new Map<string, {
    sku: string
    product: string
    sold: number
    amount: number
    variantIds: Set<string>
  }>()
  for (const line of invoiceLines) {
    if (!line) continue
    const sku = String(line.sku ?? '').trim()
    const variantId = String(line.variantId ?? '').trim()
    // A stored variant is enough to return a legacy row whose SKU was blank.
    if (!sku && !variantId) continue
    const sold = Math.max(1, Math.floor(num(line.qty, 1)))
    const amount = num(line.amount, 0)
    const key = returnIdentityKey(sku, variantId)
    const existing = grouped.get(key)
    if (existing) {
      existing.sold += sold
      existing.amount += amount
      if (variantId) existing.variantIds.add(variantId)
    } else {
      grouped.set(key, {
        sku,
        product: String(line.product ?? '').trim(),
        sold,
        amount,
        variantIds: new Set(variantId ? [variantId] : []),
      })
    }
  }
  const out: ReturnLineSummary[] = []
  for (const [key, g] of grouped) {
    const prev = returnedBySku.get(key) ?? 0
    out.push({
      sku: g.sku,
      variantId: g.variantIds.size === 1 ? [...g.variantIds][0]! : null,
      product: g.product,
      sold: g.sold,
      returned: Math.min(prev, g.sold),
      remaining: Math.max(0, g.sold - prev),
      unitAmount: g.sold > 0 ? round2(g.amount / g.sold) : 0,
    })
  }
  return out
}

/**
 * The invoice status a return implies. Null means "no returns anywhere — leave
 * the invoice's normal status (paid/issued/…) untouched", so one returned
 * piece never forces the invoice into a Frankenstein 'closed'/'refunded'
 * state the old UI's blanket Refund button produced.
 */
export function nextInvoiceStatus(lines: Array<ReturnLineSummary>): InvoiceReturnStatus | null {
  if (lines.length === 0) return null
  const anyReturned = lines.some((l) => l.returned > 0)
  const fullyReturned = lines.every((l) => l.remaining === 0)
  if (fullyReturned) return 'fully_returned'
  if (anyReturned) return 'partially_returned'
  return null
}

/** The credit-note value of a set of returned quantities (pro-rata per line, as before). */
export function creditAmountFor(returnedQtys: Map<string, number>, lines: Array<ReturnLineSummary>): number {
  let total = 0
  for (const line of lines) {
    const qty = Math.min(returnedQtys.get(returnIdentityKey(line.sku, line.variantId)) ?? 0, line.remaining)
    if (qty <= 0) continue
    total += Math.round(line.unitAmount * qty * 100) / 100
  }
  return round2(total)
}

export interface ParsedReturnRequest {
  /** Present when the request is invalid — the human-readable API error. */
  error?: string
  /** Requested quantity per SKU key (case-insensitive), aggregated across entries. */
  qtyBySku?: Map<string, number>
  /** Non-zero request lines aligned to invoice lines, with their credit value. */
  items?: Array<{ sku: string; product: string; qty: number; amount: number; variantId?: string }>
}

/**
 * Validate a return request against sold minus already-returned.
 *
 * Accepts an explicit items list (partial return) or null/undefined — the
 * whole invoice, but "whole" respects what is still returnable, so a
 * whole-invoice return after a partial return only returns the leftovers.
 */
export function parseReturnRequest(
  rawItems: unknown,
  lines: Array<ReturnLineSummary>,
): ParsedReturnRequest {
  if (lines.length === 0) return { error: 'Invoice has no line items to return' }

  const entries: Array<{ sku: string; qty: number; variantId: string | null }> = []
  if (Array.isArray(rawItems) && rawItems.length > 0) {
    for (const entry of rawItems) {
      const it = (entry && typeof entry === 'object' ? entry : {}) as StoredReturnItemLike
      const sku = String(it.sku ?? '').trim()
      const variantId = String(it.variantId ?? '').trim() || null
      if (!sku && !variantId) continue
      const qtyRaw = num(it.qty)
      // A piece cannot be returned in fractions; 1.5 silently floored to 1
      // would neither honour nor reject the request.
      if (!Number.isFinite(qtyRaw) || !Number.isInteger(qtyRaw) || qtyRaw <= 0) {
        return { error: `Return quantity must be a positive whole number for SKU ${sku || variantId}` }
      }
      entries.push({ sku, qty: qtyRaw, variantId })
    }
    if (entries.length === 0) return { error: 'No matching items to return (SKU + qty required)' }
  } else {
    // Whole-invoice return: everything still returnable, nothing returned twice.
    for (const line of lines) {
      if (line.remaining > 0) entries.push({ sku: line.sku, qty: line.remaining, variantId: line.variantId })
    }
    if (entries.length === 0) return { error: 'Nothing left to return on this invoice' }
  }

  // Aggregate duplicate entries for the same line (two rows returning 2 = 4).
  const qtyBySku = new Map<string, number>()
  for (const { sku, qty, variantId } of entries) {
    const resolved = resolveReturnIdentity(sku, variantId, lines)
    if (resolved.ambiguous) {
      return { error: `SKU "${sku}" matches more than one variant — include variantId` }
    }
    qtyBySku.set(resolved.key, (qtyBySku.get(resolved.key) ?? 0) + qty)
  }

  const byKey = new Map(lines.map((l) => [returnIdentityKey(l.sku, l.variantId), l]))
  for (const [key, qty] of qtyBySku) {
    const line = byKey.get(key)
    if (!line) return { error: `SKU "${key}" is not a line on this invoice` }
    if (line.remaining <= 0) {
      return { error: `All ${line.sold} of ${line.sku || key} have already been returned — nothing remains to return` }
    }
    if (qty > line.remaining) {
      return {
        error: `Cannot return ${qty} of ${line.sku || key} — sold ${line.sold}, ${line.returned} already returned, ${line.remaining} remaining`,
      }
    }
  }

  const items = lines
    .filter((line) => (qtyBySku.get(returnIdentityKey(line.sku, line.variantId)) ?? 0) > 0)
    .map((line) => {
      const qty = Math.min(qtyBySku.get(returnIdentityKey(line.sku, line.variantId)) ?? 0, line.remaining)
      return {
        sku: line.sku,
        ...(line.variantId ? { variantId: line.variantId } : {}),
        product: line.product,
        qty,
        amount: Math.round(line.unitAmount * qty * 100) / 100,
      }
    })
    .filter((it) => it.qty > 0)

  if (items.length === 0) return { error: 'No matching items to return (SKU + qty required)' }
  return { qtyBySku, items }
}

// ─── Transactional core ─────────────────────────────────────────────────────

export interface InvoiceReturnResult {
  returnId: string
  creditNoteNumber: string
  invoiceNumber: string
  amount: number
  /** Total quantity accepted on this return (sum across all SKUs). */
  quantity: number
  restocked: boolean
  /** True when the request was a duplicate submission replayed from its
   * idempotency key — nothing was re-applied or double-stocked. */
  replayed?: boolean
  /** Status the invoice carries after this return (null = status unchanged). */
  status: InvoiceReturnStatus | null
  /** Per-line sold/returned/remaining AFTER this return was accepted. */
  lines: ReturnLineSummary[]
}

type Result =
  | { ok: true; result: InvoiceReturnResult }
  | { ok: false; status: number; error: string }

/**
 * Process a return inside the caller's transaction.
 *
 * The caller must have locked the invoice row FOR UPDATE inside the same
 * transaction, so two rapid submissions of the same partial return are applied
 * one after the other — the second either merges into the first (different
 * SKUs) or is rejected by the remaining-quantity check, never restocking
 * inventory twice. Any failure (bad quantity, failed insert, failed stock
 * write) rolls the whole return back: no credit note without its payment
 * trail, no restock without a return record.
 */
export async function applyInvoiceReturn(
  tx: Tx,
  invoiceId: string,
  payload: { items?: unknown; restock?: unknown; idempotencyKey?: unknown },
): Promise<Result> {
  const [invoice] = await tx.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1)
  if (!invoice) return { ok: false, status: 404, error: 'Invoice not found' }

  const invItems = await tx.select().from(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoice.id as string))
  if (invItems.length === 0) return { ok: false, status: 400, error: 'Invoice has no line items to return' }

  // Previously returned quantities count against the sold quantity, so a
  // partial return can be resumed later without over-returning — and a
  // duplicate submission is rejected instead of restocking inventory twice.
  const priorRows = await tx
    .select({
      id: schema.salesReturns.id,
      status: schema.salesReturns.status,
      restocked: schema.salesReturns.restocked,
      returnItems: schema.salesReturns.returnItems,
      receivedItems: schema.salesReturns.receivedItems,
    })
    .from(schema.salesReturns)
    .where(eq(schema.salesReturns.invoiceId, invoice.id as string))
  const alreadyReturned = aggregateReturnedBySku(priorRows, invItems)
  const lines = summarizeReturnLines(invItems, alreadyReturned)

  // Idempotency: the same submission (save, retry, second POST of the same
  // dialog) replays its original credit note and re-derives the current
  // state — it must never add inventory or a second credit note. NULL keys
  // (older returns, or the whole-invoice endpoint default) never match.
  const idempotencyKey = typeof payload?.idempotencyKey === 'string' && payload.idempotencyKey.trim() !== ''
    ? payload.idempotencyKey.trim()
    : null
  if (idempotencyKey) {
    const [prior] = await tx
      .select({
        id: schema.salesReturns.id,
        number: schema.salesReturns.number,
        creditNoteNumber: schema.salesReturns.creditNoteNumber,
        amount: schema.salesReturns.amount,
        restocked: schema.salesReturns.restocked,
        returnItems: schema.salesReturns.returnItems,
      })
      .from(schema.salesReturns)
      .where(eq(schema.salesReturns.idempotencyKey, idempotencyKey))
      .limit(1)
    if (prior) {
      const currentStatus = String(invoice.status ?? '').toLowerCase()
      return {
        ok: true,
        result: {
          returnId: prior.id as string,
          creditNoteNumber: String(prior.creditNoteNumber ?? prior.number ?? ''),
          invoiceNumber: String(invoice.number ?? ''),
          amount: round2(num(prior.amount, 0)),
          quantity: parseStoredReturnItems(prior.returnItems).reduce((a, it) => a + it.qty, 0),
          restocked: prior.restocked !== false,
          replayed: true,
          status: currentStatus === 'cancelled' || currentStatus === 'refunded' ? null : nextInvoiceStatus(lines),
          lines,
        },
      }
    }
  }

  const parsed = parseReturnRequest(payload?.items, lines)
  if (parsed.error) return { ok: false, status: 400, error: parsed.error }
  const returnItems = parsed.items!
  if (!returnItems) return { ok: false, status: 400, error: 'No matching items to return (SKU + qty required)' }

  // Calculate the credit note from the ex-GST value of the returned items.
  const returnedExGst = round2(
    returnItems.reduce((total, item) => total + item.amount, 0),
  )
  const credit = returnTotals(returnedExGst, invoice)
  const amount = credit.amount

  const restock = payload?.restock !== false
  // PHASE 4: plan the restock ONCE per SKU, then both execute it and store it
  // on the credit note. Each returned part goes back to THE STORE ITS UNITS
  // WERE FULFILLED FROM (the original invoice item's location), continuing
  // where earlier restocked returns left off — so a second partial return
  // cannot re-fill the first store past what that store actually sold.
  // Historical items (NULL location) fall back exactly as before: no
  // location argument → the legacy default store.
  const priorBySku = priorRestockLegs(priorRows, null)
  const plansBySku = new Map<string, Array<{ qty: number; locationId?: string | null }>>()
  for (const it of returnItems) {
    const key = returnIdentityKey(it.sku, it.variantId)
    plansBySku.set(
      key,
      planReturnRestock(invItems, it.sku, it.qty, {
        variantId: it.variantId ?? null,
        prior: priorBySku.get(key) ?? priorBySku.get(lineKey(it.sku)) ?? [],
      }),
    )
  }
  if (restock) {
    // Ledger-correct restock: applyStockMovement writes the stock_movements
    // audit row and the stock_levels balance, and products.stock stays a
    // consistent rollup.
    const { applyStockMovement } = await import('./stock')

    // Resolve variant IDs to their parent product SKUs for stock movements.
    const ledgerSkus = new Map<string, string>()

    for (const item of returnItems) {
      const variantId = String(item.variantId ?? '').trim()
      if (!variantId || ledgerSkus.has(variantId)) continue

      const [variant] = await tx
        .select({ productId: schema.productVariants.productId })
        .from(schema.productVariants)
        .where(eq(schema.productVariants.id, variantId))
        .limit(1)

      if (!variant) continue

      const [parent] = await tx
        .select({ sku: schema.products.sku })
        .from(schema.products)
        .where(eq(schema.products.id, variant.productId))
        .limit(1)

      if (parent?.sku) {
        ledgerSkus.set(variantId, String(parent.sku))
      }
    }

    // Execute the planned stock movements for each returned item.
    for (const it of returnItems) {
      for (const leg of plansBySku.get(returnIdentityKey(it.sku, it.variantId)) ?? []) {
        await applyStockMovement({
          sku: it.variantId ? (ledgerSkus.get(it.variantId) ?? it.sku) : it.sku,
          ...(it.variantId ? { variantId: it.variantId } : {}),
          qty: leg.qty,
          type: 'sale_return_in',
          refType: 'invoice',
          refId: invoice.id as string,
          ...(leg.locationId ? { locationId: leg.locationId } : {}),
          tx,
        })
      }
    }
  }

  // The executed plan travels with the credit note so the NEXT return on this
  // invoice can account for it. With restock:false nothing moved, so an empty
  // plan is recorded (and none is counted as prior stock later). The stored
  // value is ALWAYS the canonical return-line array — never the `restock`
  // boolean: `aggregateReturnedBySku` and `priorRestockLegs` both read it to
  // cap the next partial return and to continue the restock where this one
  // left off.
  const storedReturnItems = returnItems.map((it) => ({
    ...it,
    restockPlan: restock ? plansBySku.get(returnIdentityKey(it.sku, it.variantId)) ?? [] : [],
  }))
  const now = new Date()
  const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
  let number = `CR${ym}-${Math.floor(100000 + Math.random() * 900000)}`
  for (let attempt = 0; attempt < 3; attempt++) {
    const [dup] = await tx.select({ id: schema.salesReturns.id }).from(schema.salesReturns).where(eq(schema.salesReturns.number, number)).limit(1)
    if (!dup) break
    number = `CR${ym}-${Math.floor(100000 + Math.random() * 900000)}`
  }

  const [ret] = await tx.insert(schema.salesReturns).values({
    id: randomUUID(),
    number,
    invoiceId: invoice.id as string,
    creditNoteNumber: number,
    restocked: restock,
    returnItems: storedReturnItems,
    order: invoice.shopifyOrder ?? null,
    customer: invoice.customer ?? null,
    items: returnItems.reduce((a, it) => a + it.qty, 0),
    amount,
    status: 'processed',
    date: now.toISOString(),
    idempotencyKey,
  }).returning()

  // Accounting trail: negative payment against the invoice (the credit note).
  // The credit note carries the WHOLE receivable (`grandTotal + tds`), so the
  // trail mirrors it exactly: a full return satisfies the invoice's ENTIRE
  // gross balance for consumers that still read the legacy `gateway = 'return'`
  // trail, while outstanding.ts nets the stored credit note itself.
  const creditTrailAmount = -round2(amount)
  await tx.insert(schema.payments).values({
    id: randomUUID(),
    ref: number,
    invoice: invoice.number ?? null,
    customer: invoice.customer ?? null,
    amount: creditTrailAmount,
    method: 'Credit Note',
    gateway: 'return',
    status: 'refunded',
    date: now.toISOString(),
  })

  // Recompute per-line quantities with THIS return merged in — the derived
  // status is always the cumulative truth, never a stale snapshot.
  const returnedBySku = new Map(alreadyReturned)
  for (const it of returnItems) addReturnedQty(returnedBySku, it.sku, it.qty)
  const linesAfter = summarizeReturnLines(invItems, returnedBySku)
  const nextStatus = nextInvoiceStatus(linesAfter)

  // One returned piece never flips a cancelled/refunded invoice (existing
  // business rules own those statuses); every other status moves to the
  // quantity-derived one.
  const currentStatus = String(invoice.status ?? '').toLowerCase()
  const statusChanged = nextStatus !== null && currentStatus !== 'cancelled' && currentStatus !== 'refunded'
  if (statusChanged) {
    await tx.update(schema.salesInvoices).set({ status: nextStatus }).where(eq(schema.salesInvoices.id, invoice.id as string))
  }
  return {
    ok: true,
    result: {
      returnId: ret.id as string,
      creditNoteNumber: number,
      invoiceNumber: String(invoice.number ?? ''),
      amount,
      quantity: returnItems.reduce((a, it) => a + it.qty, 0),
      restocked: restock,
      replayed: false,
      status: statusChanged ? nextStatus : null,
      lines: linesAfter,
    },
  }
}
