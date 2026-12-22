/**
 * Order Pipeline: the one place that translates Shopify's order state into the
 * ERP order row (and reports what changed).
 *
 * The bulk import in `shopify.ts` is a pull; webhooks, the per-order refresh and
 * the reconciliation sweep all need the same mapping, from two different payload
 * shapes (REST webhook JSON and GraphQL nodes). Duplicating that mapping is what
 * produced the drift this module removes:
 *
 *   - `partially_refunded` was written as "refunded" (a partial refund looked
 *     like a full one),
 *   - a closed/archived order was written as "fulfilled" (archive ≠ fulfilment),
 *   - a partially fulfilled order lost the distinction entirely,
 *   - tracking and per-line fulfilled quantities were never stored, and
 *   - every order update reset the operator's ERP pipeline stage back to
 *     "imported".
 *
 * Rules encoded here:
 *   - Shopify's statuses are stored verbatim (`shopify_financial_status`,
 *     `shopify_fulfillment_status`). The ERP `status` column stays the
 *     operator's stage and is only moved by Shopify when the order is genuinely
 *     fulfilled / cancelled (or when a Shopify fulfilment is cancelled and the
 *     stage it set has to be recalculated).
 *   - Every apply is a DIFF: an identical payload writes nothing and emits no
 *     timeline event, so webhook retries are idempotent.
 *   - Nothing here touches stock. The import owns the one-time deduction; a
 *     state sync must never deduct (or restock) a second time.
 */
import { and, desc, eq, inArray, or } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { db } from './db/client'
import * as s from './db/schema'
import { logger } from './logger'
import { adminGraphQL, type ShopifyGraphQLResult } from './shopifyRefunds'

export type LocalOrder = typeof s.salesOrders.$inferSelect

// ─── Stages ─────────────────────────────────────────────────────────────────

/**
 * The page's tabs, resolved to exactly one value per order.
 *
 * Shopify's own tabs overlap (an unfulfilled order is also "open"), which makes
 * counts impossible to reconcile. These buckets are disjoint:
 *   cancelled → archived → fulfilled → partially_fulfilled → in_progress →
 *   unfulfilled (paid, ready to ship) → open (new / not paid yet).
 *
 * `in_progress` is the ERP's own stage, deliberately kept separate from
 * Shopify's: confirming an order internally does not fulfil it in Shopify, and
 * a Shopify fulfilment does not erase the operator's stage.
 */
export type PipelineStage =
  | 'open'
  | 'in_progress'
  | 'unfulfilled'
  | 'partially_fulfilled'
  | 'fulfilled'
  | 'cancelled'
  | 'archived'

export interface StageInput {
  status?: string | null
  fulfillment?: string | null
  cancelledAt?: string | null
  closedAt?: string | null
  shopifyFulfillmentStatus?: string | null
  shopifyFinancialStatus?: string | null
}

/** Money was actually collected (an authorization is not a payment). */
const PAID_FINANCIAL_STATUSES = new Set(['PAID', 'PARTIALLY_PAID', 'PARTIALLY_REFUNDED'])

export function deriveStage(order: StageInput): PipelineStage {
  const erp = String(order.status ?? '').trim().toLowerCase()
  const native = String(order.shopifyFulfillmentStatus ?? '').trim().toUpperCase()
  const financial = String(order.shopifyFinancialStatus ?? '').trim().toUpperCase()

  const coarseFulfillment = String(order.fulfillment ?? '').toLowerCase()
  const coarsePayment = String((order as StageInput & { payment?: string | null }).payment ?? '').toLowerCase()
  if (order.cancelledAt || erp === 'cancelled') return 'cancelled'
  if (order.closedAt) return 'archived'
  // FULFILLMENT_NOT_REQUIRED (2026-10) has nothing pending: bucket it with
  // the fulfilled orders instead of falling through to `open`.
  if (
    native === 'FULFILLED' ||
    native === 'FULFILLMENT_NOT_REQUIRED' ||
    (!native && coarseFulfillment === 'fulfilled') ||
    erp === 'fulfilled'
  )
    return 'fulfilled'
  if (native === 'PARTIALLY_FULFILLED' || (!native && coarseFulfillment === 'partial')) return 'partially_fulfilled'
  if (erp === 'confirmed' || erp === 'processing') return 'in_progress'
  if (native === 'IN_PROGRESS' || native === 'ON_HOLD' || native === 'SCHEDULED') return 'in_progress'
  // Paid but not shipped: the order is ready to fulfil. Legacy rows have no
  // native financial status yet, so retain their existing coarse payment.
  if ((PAID_FINANCIAL_STATUSES.has(financial) || (!financial && coarsePayment === 'paid')) && (native === 'UNFULFILLED' || !native)) return 'unfulfilled'
  return 'open'
}

// ─── Status mapping ─────────────────────────────────────────────────────────

const FINANCIAL_ENUM: Record<string, string> = {
  paid: 'PAID',
  pending: 'PENDING',
  authorized: 'AUTHORIZED',
  partially_paid: 'PARTIALLY_PAID',
  partially_refunded: 'PARTIALLY_REFUNDED',
  refunded: 'REFUNDED',
  voided: 'VOIDED',
  expired: 'EXPIRED',
}

/**
 * REST sends `partially_refunded`, GraphQL sends `PARTIALLY_REFUNDED`. Both
 * become the GraphQL enum so the stored value, the badge lookup and the
 * round-trip comparison all agree.
 */
export function normalizeFinancialStatus(value: unknown): string | null {
  const text = String(value ?? '').trim().replace(/[\s-]+/g, '_')
  if (!text) return null
  return FINANCIAL_ENUM[text.toLowerCase()] ?? text.toUpperCase()
}

/**
 * Spellings that are aliases of one canonical `displayFulfillmentStatus`.
 *
 * `FULFILLMENT_NOT_REQUIRED` joined the enum in API `2026-10`: an order whose
 * lines need no fulfilment at all (services, digital goods). It has to survive
 * as itself — not fall through as an unknown status, and never read as "not
 * yet fulfilled".
 */
const FULFILLMENT_ENUM: Record<string, string> = {
  PARTIAL: 'PARTIALLY_FULFILLED',
  NOT_REQUIRED: 'FULFILLMENT_NOT_REQUIRED',
  FULFILLMENT_NOT_REQUIRED: 'FULFILLMENT_NOT_REQUIRED',
}

/** REST's `partial` and GraphQL's `PARTIALLY_FULFILLED` are the same state. */
export function normalizeFulfillmentStatus(value: unknown): string | null {
  const text = String(value ?? '').trim().replace(/[\s-]+/g, '_').toUpperCase()
  if (!text) return null
  return FULFILLMENT_ENUM[text] ?? text
}

/** True when Shopify says the order has nothing to fulfil (2026-10 enum). */
export function isFulfillmentNotRequired(status: unknown): boolean {
  return normalizeFulfillmentStatus(status) === 'FULFILLMENT_NOT_REQUIRED'
}

/**
 * ERP stage for a freshly imported Shopify order.
 *
 * This reads the SAME canonical snapshot that is written to `cancelled_at`, so
 * the status and the cancellation timestamp can never disagree. Only a real
 * Shopify cancellation timestamp cancels an order. Payment status (voided,
 * refunded, pending) and fulfillment status are never cancellations. Shopify's
 * `closed_at` means archived, not fulfilled, and archive is persisted in its
 * own column without moving the ERP's manual processing stage.
 */
export function importedErpStatus(
  snapshot: { cancelledAt?: string | null; fulfillmentStatus?: string | null } | null | undefined,
): string {
  if (String(snapshot?.cancelledAt ?? '').trim()) return 'cancelled'
  const fulfillment = String(snapshot?.fulfillmentStatus ?? '').trim().toUpperCase()
  if (fulfillment === 'FULFILLED' || fulfillment === 'FULFILLMENT_NOT_REQUIRED') return 'fulfilled'
  if (fulfillment === 'PARTIALLY_FULFILLED') return 'processing'
  return 'imported'
}

/** ERP `payment` column: the coarse state the rest of the ERP already renders. */
export function erpPaymentFor(financial: string | null | undefined): string | null {
  switch (String(financial ?? '').toUpperCase()) {
    case 'REFUNDED':
      return 'refunded'
    // A voided/expired authorisation never collected money. Calling it
    // "refunded" made the Payment Status card report cash that never existed.
    case 'VOIDED':
    case 'EXPIRED':
      return 'failed'
    case 'PAID':
    case 'PARTIALLY_REFUNDED':
      return 'paid'
    // A part-paid order is not fully settled. Flattening it to "paid" used to
    // make both the invoice and the dashboard claim the whole balance was
    // collected.
    case 'PARTIALLY_PAID':
      return 'partial'
    case 'PENDING':
    case 'AUTHORIZED':
      return 'pending'
    default:
      return null
  }
}

/** ERP `fulfillment` column. */
export function erpFulfillmentFor(status: string | null | undefined): string | null {
  switch (String(status ?? '').toUpperCase()) {
    case 'FULFILLED':
      return 'fulfilled'
    case 'PARTIALLY_FULFILLED':
      return 'partial'
    case 'IN_PROGRESS':
      return 'processing'
    case 'RESTOCKED':
      return 'returned'
    // Nothing to fulfil (2026-10). The coarse column must not sit at
    // "unfulfilled" — no shipment is pending — and returning null would make
    // the status read as unknown to `deriveStage` and the Order board.
    case 'FULFILLMENT_NOT_REQUIRED':
      return 'fulfilled'
    case 'UNFULFILLED':
    case 'ON_HOLD':
    case 'SCHEDULED':
    case 'PENDING_FULFILLMENT':
      return 'unfulfilled'
    default:
      return null
  }
}

/**
 * Gateways Shopify reports for pay-on-delivery orders in
 * `payment_gateway_names` (the human name, e.g. "Cash on Delivery"). The bare
 * `cod` alternative is word-bounded so a gateway like "Codat" never matches.
 */
const COD_GATEWAY_PATTERN = /cash on delivery|collect on delivery|\bcod\b/i

/** True when the order's gateway list says the customer pays on delivery. */
export function isCashOnDelivery(gateways: unknown): boolean {
  return (Array.isArray(gateways) ? gateways : []).some((g) => COD_GATEWAY_PATTERN.test(String(g ?? '').trim()))
}

/**
 * The ERP `payment` value for an order we only know through Shopify.
 *
 * COD is recorded only while nothing has been collected (`pending` or an
 * unknown financial status): a prepaid gateway must never read as COD, and a
 * COD order that was already collected stays `paid`. The `cod` marker is the
 * same one the email ingest writes, so both paths agree.
 */
export function paymentForGateways(derived: string | null, gateways: unknown): string | null {
  if (derived && derived !== 'pending') return derived
  if (isCashOnDelivery(gateways)) return 'cod'
  return derived
}

// ─── Snapshots ──────────────────────────────────────────────────────────────

export interface SnapshotLine {
  shopifyLineItemId?: string
  sku: string
  title?: string
  quantity: number
  price?: number
  /** Units already fulfilled in Shopify (per line). */
  fulfilledQuantity?: number
}

export interface OrderSnapshot {
  name: string | null
  gid: string | null
  currency: string | null
  total: number | null
  /** Shopify's `total_discounts` (REST payloads; a GraphQL refresh omits it). */
  discount?: number | null
  /** Shopify's `payment_gateway_names` (REST payloads) — the COD signal. */
  gatewayNames?: string[] | null
  financialStatus: string | null
  fulfillmentStatus: string | null
  cancelledAt: string | null
  closedAt: string | null
  tracking: { number: string | null; company: string | null; url: string | null }
  fulfillmentIds: string[]
  lines: SnapshotLine[] | null
}

function cleanText(value: unknown): string {
  return typeof value === 'string' && value.trim() && value.trim() !== 'undefined' ? value.trim() : ''
}

/**
 * A timestamp is written only when Shopify actually sent a date.
 *
 * Dev stores, proxies and partial payloads send literal "null"/"undefined"
 * strings and booleans. `Date.parse` rejects every one of those, so a field that
 * merely *looks* present can never be mistaken for a real cancellation.
 */
function timestampText(value: unknown): string | null {
  const text = cleanText(value)
  if (!text) return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * Compare a Postgres timestamp (`2026-11-19 04:12:30`) with a Shopify ISO one.
 * Without this, the same instant in two formats looked different on every sync
 * and rewrote the row (and emitted a timeline event) forever.
 */
function instantOf(value: unknown): number | null {
  let text = String(value ?? '').trim()
  if (!text || text.toLowerCase() === 'null' || text.toLowerCase() === 'undefined') return null
  // Postgres `timestamp` strings carry no zone. They were written from UTC ISO
  // values, so read the bare form as UTC; otherwise a non-UTC host parses the
  // same instant differently and rewrites it (and emits an event) on every sync.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)) {
    text = `${text.replace(' ', 'T')}Z`
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function num(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function gidFrom(kind: string, gid: unknown, id: unknown): string | null {
  if (typeof gid === 'string' && gid.startsWith('gid://')) return gid
  return id != null && String(id).trim() ? `gid://shopify/${kind}/${String(id).trim()}` : null
}

function trackingFromFulfillments(
  fulfillments: Array<{ status?: unknown; trackingInfo?: { number?: unknown; company?: unknown; url?: unknown } | null; tracking_number?: unknown; tracking_company?: unknown; tracking_url?: unknown }>,
): { number: string | null; company: string | null; url: string | null } {
  // The newest fulfilment that actually carries a number wins; a cancelled
  // fulfilment's tracking is history, not the shipment's current tracking.
  for (const f of [...fulfillments].reverse()) {
    if (String(f?.status ?? '').trim().toLowerCase() === 'cancelled') continue
    const number = cleanText(f?.trackingInfo?.number ?? f?.tracking_number)
    if (!number) continue
    return {
      number,
      company: cleanText(f?.trackingInfo?.company ?? f?.tracking_company) || null,
      url: cleanText(f?.trackingInfo?.url ?? f?.tracking_url) || null,
    }
  }
  return { number: null, company: null, url: null }
}

/** Snapshot from a Shopify REST order payload (webhooks, REST import). */
export function snapshotFromRestOrder(raw: unknown): OrderSnapshot {
  const o = (raw ?? {}) as Record<string, any>
  const fulfillments: any[] = Array.isArray(o.fulfillments) ? o.fulfillments : []
  const lines: any[] = Array.isArray(o.line_items) ? o.line_items : []
  return {
    name: cleanText(o.name) || null,
    gid: gidFrom('Order', o.admin_graphql_api_id, o.id),
    currency: cleanText(o.currency) || cleanText(o.presentment_currency) || null,
    total: num(o.total_price),
    discount: o.total_discounts == null ? null : Math.round(Number(o.total_discounts) * 100) / 100,
    gatewayNames: Array.isArray(o.payment_gateway_names)
      ? o.payment_gateway_names.map((g: unknown) => String(g ?? '').trim()).filter(Boolean)
      : null,
    financialStatus: normalizeFinancialStatus(o.financial_status),
    fulfillmentStatus: normalizeFulfillmentStatus(o.fulfillment_status ?? 'unfulfilled'),
    // Webhook order payloads are complete, so a null here means "not cancelled"
    // / "not closed" — never "unknown". Only a parseable date is a date.
    cancelledAt: timestampText(o.cancelled_at),
    closedAt: timestampText(o.closed_at),
    tracking: trackingFromFulfillments(fulfillments),
    fulfillmentIds: fulfillments
      .map((f) => gidFrom('Fulfillment', f?.admin_graphql_api_id, f?.id))
      .filter((x): x is string => Boolean(x)),
    lines: lines.length
      ? lines.map((li) => {
          const quantity = Math.max(0, Number(li?.quantity ?? 0))
          const fulfillable = num(li?.fulfillable_quantity)
          return {
            shopifyLineItemId: gidFrom('LineItem', li?.admin_graphql_api_id, li?.id) ?? undefined,
            sku: cleanText(li?.sku),
            title: cleanText(li?.title) || undefined,
            quantity,
            price: num(li?.price) ?? undefined,
            // fulfillable_quantity is what is LEFT; fulfilled is the difference.
            fulfilledQuantity: fulfillable == null ? undefined : Math.max(0, Math.min(quantity, quantity - fulfillable)),
          }
        })
      : null,
  }
}

/**
 * Snapshot from a GraphQL order node that was selected with
 * `ORDER_STATE_FIELDS` below. Per-line fulfilled counts are derived from the
 * fulfillment orders (total − remaining), which stays correct across partial
 * fulfilments, cancelled fulfilments and splits.
 */
export function snapshotFromGraphqlOrder(node: unknown): OrderSnapshot | null {
  const o = (node ?? {}) as Record<string, any>
  if (!o.id) return null
  const fulfillments: any[] = Array.isArray(o.fulfillments) ? o.fulfillments : o.fulfillments?.nodes ?? []
  const fulfillmentOrders: any[] = o.fulfillmentOrders?.nodes ?? []

  const byLineId = new Map<string, { total: number; remaining: number }>()
  for (const fo of fulfillmentOrders) {
    for (const li of fo?.lineItems?.nodes ?? []) {
      const lineId = cleanText(li?.lineItem?.id)
      if (!lineId) continue
      const prev = byLineId.get(lineId) ?? { total: 0, remaining: 0 }
      prev.total += Math.max(0, Number(li?.totalQuantity ?? 0))
      prev.remaining += Math.max(0, Number(li?.remainingQuantity ?? 0))
      byLineId.set(lineId, prev)
    }
  }

  const lineNodes: any[] = o.lineItems?.nodes ?? []
  const lines = lineNodes.length
    ? lineNodes.map((li) => {
        const quantity = Math.max(0, Number(li?.quantity ?? 0))
        const lineId = cleanText(li?.id)
        const sku = cleanText(li?.sku)
        const agg = byLineId.get(lineId)
        const fulfilled = agg ? Math.max(0, Math.min(quantity, agg.total - agg.remaining)) : undefined
        return {
          shopifyLineItemId: lineId || undefined,
          sku,
          title: cleanText(li?.name) || undefined,
          quantity,
          price: num(li?.originalUnitPriceSet?.shopMoney?.amount) ?? undefined,
          fulfilledQuantity: fulfilled,
        }
      })
    : null

  return {
    name: cleanText(o.name) || null,
    gid: cleanText(o.id) || null,
    currency: cleanText(o.totalPriceSet?.shopMoney?.currencyCode) || cleanText(o.currencyCode) || null,
    total: num(o.totalPriceSet?.shopMoney?.amount),
    financialStatus: normalizeFinancialStatus(o.displayFinancialStatus),
    fulfillmentStatus: normalizeFulfillmentStatus(o.displayFulfillmentStatus ?? 'UNFULFILLED'),
    cancelledAt: timestampText(o.cancelledAt),
    closedAt: timestampText(o.closedAt),
    tracking: trackingFromFulfillments(fulfillments),
    fulfillmentIds: fulfillments.map((f) => cleanText(f?.id)).filter(Boolean),
    lines,
  }
}

/** The selection used by every single-order / sweep query in this module. */
const BASE_ORDER_STATE_FIELDS = `#graphql
  id
  name
  createdAt
  cancelledAt
  closedAt
  displayFinancialStatus
  displayFulfillmentStatus
  currencyCode
  totalPriceSet { shopMoney { amount currencyCode } }
  lineItems(first: 100) {
    nodes { id name sku quantity originalUnitPriceSet { shopMoney { amount } } }
  }
  # Order.fulfillments is a plain list in this API version. Asking for nodes
  # fails the whole query, so tracking never loaded.
  fulfillments(first: 20) {
    id
    status
    trackingInfo { number company url }
  }
`

/**
 * Full state query fields. `fulfillmentOrders` is a separate permission from
 * orders; a token without it must still be able to read/cancel/refresh an order.
 */
export const ORDER_STATE_FIELDS = `${BASE_ORDER_STATE_FIELDS}
  fulfillmentOrders(first: 20) {
    nodes {
      id
      status
      requestStatus
      supportedActions { action }
      lineItems(first: 100) {
        nodes { id sku totalQuantity remainingQuantity lineItem { id name sku } }
      }
    }
  }
`

/** Same order state minus the permission-gated fulfillment-order lines. */
const BASIC_ORDER_STATE_FIELDS = BASE_ORDER_STATE_FIELDS

// ─── Patch building (pure) ──────────────────────────────────────────────────

export type OrderPatch = Partial<typeof s.salesOrders.$inferInsert>

export interface PatchResult {
  patch: OrderPatch
  /** Machine keys of what actually differs — used for timeline events. */
  changes: string[]
}

/**
 * Context the caller can supply when it knows more than the order row does.
 */
export interface BuildOrderPatchContext {
  /**
   * True when a local shipment row (dispatched/delivered) proves the goods
   * already left. A local dispatch is ERP truth: Shopify's next payload can
   * still say UNFULFILLED (the push failed or lags behind), and overwriting
   * the row back made the Order board flicker while `shipments` still said
   * shipped — the same drift the cancellation preservation below prevents.
   */
  hasLocalShipment?: boolean
}

/**
 * Compare a Shopify snapshot with the local row and return ONLY the columns
 * that differ. An unchanged payload produces an empty patch, which is what
 * makes duplicate webhook deliveries free (no write, no event).
 */
export function buildOrderPatch(
  local: LocalOrder,
  snap: OrderSnapshot,
  nowIso = new Date().toISOString(),
  context: BuildOrderPatchContext = {},
): PatchResult {
  const patch: OrderPatch = {}
  const changes: string[] = []

  const setText = (key: keyof OrderPatch, next: string | null, change: string) => {
    const current = (local as Record<string, unknown>)[key as string]
    if (String(current ?? '') === String(next ?? '')) return
    ;(patch as Record<string, unknown>)[key as string] = next
    if (!changes.includes(change)) changes.push(change)
  }

  if (snap.gid) setText('shopifyGid', snap.gid, 'gid')
  if (snap.currency) setText('currency', snap.currency.toUpperCase(), 'currency')

  if (snap.total != null) {
    const next = round2(snap.total)
    const current = round2(Number(local.value ?? 0))
    if (Math.abs(next - current) > 0.005) {
      patch.value = next
      changes.push('total')
    }
  }

  // A discount edited in Shopify must reach the ERP: it used to be written only
  // by the bulk import, so a webhook-edited order kept a stale discount until
  // the next full pull. Same diff-only rule as `total`.
  if (snap.discount != null) {
    const next = round2(snap.discount)
    const current = round2(Number(local.discount ?? 0))
    if (Math.abs(next - current) > 0.005) {
      patch.discount = next
      if (!changes.includes('discount')) changes.push('discount')
    }
  }

  if (snap.financialStatus) {
    setText('shopifyFinancialStatus', snap.financialStatus, 'financial')
    // COD comes from the gateway list, not from the financial status: a
    // pay-on-delivery order sits at `pending` until the goods are collected.
    const payment = paymentForGateways(erpPaymentFor(snap.financialStatus), snap.gatewayNames)
    // A pending -> paid move is a real change; refunds are reconciled by the
    // refund ledger, so this must not fight it (both agree on "refunded").
    if (payment && String(local.payment ?? '') !== payment) {
      patch.payment = payment
      if (!changes.includes('financial')) changes.push('financial')
    }
  }

  if (snap.fulfillmentStatus) {
    const previousNative = String(local.shopifyFulfillmentStatus ?? '').toUpperCase()
    setText('shopifyFulfillmentStatus', snap.fulfillmentStatus, 'fulfillment')
    const fulfillment = erpFulfillmentFor(snap.fulfillmentStatus)
    // A local dispatch outranks a lagging Shopify payload: while a shipment
    // row says the goods left, `fulfillment = 'fulfilled'` is kept instead of
    // being reverted to unfulfilled/partial (the mismatch is reported as a
    // `dispatch-kept` timeline entry rather than a silent clobber).
    const preserveLocalDispatch =
      context.hasLocalShipment === true &&
      String(local.fulfillment ?? '') === 'fulfilled' &&
      fulfillment !== 'fulfilled'
    if (fulfillment && String(local.fulfillment ?? '') !== fulfillment) {
      if (preserveLocalDispatch) {
        if (!changes.includes('dispatch-kept')) changes.push('dispatch-kept')
      } else {
        patch.fulfillment = fulfillment
        if (!changes.includes('fulfillment')) changes.push('fulfillment')
      }
    }
    // Only a real transition is an event. Pushing 'fulfilled' on every delivery
    // (as an unconditional check would) makes a retried webhook raise the invoice
    // and email the customer again for an order that already shipped.
    const nativeChanged = previousNative !== snap.fulfillmentStatus
    if (nativeChanged && snap.fulfillmentStatus === 'PARTIALLY_FULFILLED' && !changes.includes('partial')) changes.push('partial')
    if (nativeChanged && snap.fulfillmentStatus === 'FULFILLED' && !changes.includes('fulfilled')) {
      changes.push('fulfilled')
      // 'fulfilled' is also the first-sync label for a legacy row whose previous
      // state was unknown. Side effects (invoice, customer email) must wait for a
      // transition from a KNOWN unfulfilled/partial state.
      if (previousNative && !changes.includes('became-fulfilled')) changes.push('became-fulfilled')
    }
    // A FULFILLMENT_NOT_REQUIRED transition is not a cancelled fulfilment: it
    // must never raise the "Fulfilment Cancelled — the order is open again"
    // timeline entry for an order that was never fulfilled by us.
    if (
      previousNative === 'FULFILLED' &&
      snap.fulfillmentStatus !== 'FULFILLED' &&
      !isFulfillmentNotRequired(snap.fulfillmentStatus) &&
      !preserveLocalDispatch &&
      !changes.includes('unfulfilled')
    ) {
      changes.push('unfulfilled')
    }
  }

  // A manual ERP cancellation, or one already backed by a timestamp, is not
  // erased just because a Shopify payload has no cancellation date. This is
  // what keeps an intentional ERP cancel (and a real Shopify one) intact.
  const currentStatus = String(local.status ?? '').toLowerCase()
  const isManualErpOrder =
    String(local.internalId ?? '').toUpperCase().startsWith('MO-') ||
    String(local.tags ?? '').toLowerCase().includes('manual-order')
  const hasVerifiedCancellation = instantOf(local.cancelledAt) != null
  const preserveLocalCancellation =
    currentStatus === 'cancelled' &&
    !snap.cancelledAt &&
    (hasVerifiedCancellation || isManualErpOrder)

  // Lifecycle. Snapshot nulls are authoritative (an order can be reopened with
  // orderOpen), so the column is cleared when Shopify says it is. Compare the
  // instants, not the strings: Postgres returns `2026-11-19 04:12:30` while
  // Shopify sends an ISO timestamp, and a string comparison rewrote the same
  // value (with a timeline event) on every sync.
  if (!preserveLocalCancellation && instantOf(local.cancelledAt) !== instantOf(snap.cancelledAt)) {
    patch.cancelledAt = snap.cancelledAt
    changes.push(snap.cancelledAt ? 'cancelled' : 'uncancelled')
  }
  if (instantOf(local.closedAt) !== instantOf(snap.closedAt)) {
    patch.closedAt = snap.closedAt
    changes.push(snap.closedAt ? 'archived' : 'reopened')
  }

  // Tracking: only ever write a real number. A payload without tracking (e.g.
  // a partial fulfilment of one line) must not blank the shipment already known.
  if (snap.tracking.number) {
    const current = String(local.trackingNumber ?? '')
    if (current !== snap.tracking.number) {
      patch.trackingNumber = snap.tracking.number
      patch.trackingCompany = snap.tracking.company
      patch.trackingUrl = snap.tracking.url
      changes.push('tracking')
    } else if (String(local.trackingCompany ?? '') !== String(snap.tracking.company ?? '')) {
      patch.trackingCompany = snap.tracking.company
      changes.push('tracking')
    }
  }

  if (snap.fulfillmentIds.length) {
    const current = Array.isArray(local.fulfillmentIds) ? (local.fulfillmentIds as string[]) : []
    const merged = [...new Set([...current.map(String), ...snap.fulfillmentIds])]
    if (merged.length !== current.length) {
      patch.fulfillmentIds = merged
      if (!changes.includes('fulfillment')) changes.push('fulfillment')
    }
  }

  // Per-line fulfilled quantities (the "partially fulfilled quantities" view).
  if (snap.lines?.length) {
    const stored = Array.isArray(local.lineItems) ? (local.lineItems as Array<Record<string, unknown>>) : []
    let linesChanged = false
    const merged = stored.map((li) => {
      const sku = cleanText(li.sku)
      const lineId = cleanText(li.shopifyLineItemId)
      const match = snap.lines!.find((l) => (lineId && l.shopifyLineItemId === lineId) || (!lineId && cleanText(l.sku) === sku))
      if (!match) return li
      const next: Record<string, unknown> = {
        ...li,
        ...(match.shopifyLineItemId ? { shopifyLineItemId: match.shopifyLineItemId } : {}),
        ...(match.title ? { title: match.title } : {}),
        ...(match.quantity >= 0 ? { quantity: match.quantity } : {}),
        ...(match.price != null ? { price: match.price } : {}),
      }
      if (match.fulfilledQuantity != null) {
        next.fulfilledQuantity = Math.max(0, Math.min(match.fulfilledQuantity, match.quantity))
      }
      const changed = JSON.stringify(next) !== JSON.stringify(li)
      if (changed) linesChanged = true
      return next
    })
    // Products Shopify added after the first import still belong on the order.
    for (const l of snap.lines) {
      const alreadyStored = merged.some((li) =>
        (l.shopifyLineItemId && cleanText(li.shopifyLineItemId) === l.shopifyLineItemId) ||
        (!l.shopifyLineItemId && cleanText(li.sku) === cleanText(l.sku)),
      )
      if (!cleanText(l.sku) || alreadyStored) continue
      merged.push({ shopifyLineItemId: l.shopifyLineItemId, title: l.title ?? '', sku: l.sku, quantity: l.quantity, price: l.price ?? 0, fulfilledQuantity: l.fulfilledQuantity ?? 0 })
      linesChanged = true
    }
    if (linesChanged) {
      patch.lineItems = merged
      if (!changes.includes('lines')) changes.push('lines')
    }
  }

  // ERP stage. Shopify may only move it for a genuine fulfilment/cancellation.
  // A manual ERP order is allowed to be cancelled locally even if Shopify has
  // not caught up yet. A Shopify-imported order, by contrast, is authoritative:
  // if it has no cancellation instant, `cancelled` is stale state, not a
  // cancellation. This is what kept re-used/legacy rows cancelled forever.
  const erp = currentStatus
  let nextStatus: string | null = null
  if (snap.cancelledAt) nextStatus = 'cancelled'
  else if (erp === 'cancelled' && (hasVerifiedCancellation || isManualErpOrder)) nextStatus = 'cancelled'
  else if (snap.fulfillmentStatus === 'FULFILLED' || isFulfillmentNotRequired(snap.fulfillmentStatus)) nextStatus = 'fulfilled'
  else if (erp === 'cancelled') {
    // Shopify says this order is live and there is no cancellation timestamp:
    // the flag came from stale data (the old voided mapping or an unverified
    // local cancel). Put it back in the New/Processing pipeline.
    nextStatus =
      snap.fulfillmentStatus === 'PARTIALLY_FULFILLED'
        ? 'processing'
        : isFulfillmentNotRequired(snap.fulfillmentStatus)
          ? 'fulfilled'
          : 'imported'
    changes.push('status-reopened')
  }
  // A fulfilment cancelled in Shopify must recalculate the stage it set — but a
  // stage the operator set by hand is not ours to undo, and a switch to
  // FULFILLMENT_NOT_REQUIRED is not a fulfilment being cancelled either.
  else if (
    erp === 'fulfilled' &&
    String(local.shopifyFulfillmentStatus ?? '').toUpperCase() === 'FULFILLED' &&
    !isFulfillmentNotRequired(snap.fulfillmentStatus)
  )
    nextStatus = 'processing'
  if (nextStatus && nextStatus !== (local.status ?? '')) {
    patch.status = nextStatus
    changes.push('status')
  }

  if (changes.length > 0) patch.shopifySyncedAt = nowIso
  return { patch, changes }
}

// ─── Persistence ────────────────────────────────────────────────────────────

export interface ApplyResult {
  ok: boolean
  found: boolean
  updated: boolean
  changed: string[]
  orderId?: string
  error?: string
}

async function insertEvent(orderId: string, event: string, details: string, actor: string): Promise<void> {
  // Dynamic import: routes/db imports this module for its endpoints, so a
  // static import would close the cycle.
  try {
    const { insertOrderEvent } = await import('./routes/db')
    await insertOrderEvent(orderId, event, details, actor)
  } catch (err) {
    logger.warn({ err, orderId }, 'Order Pipeline: timeline event could not be written')
  }
}

export function describeChanges(changes: string[], snap: OrderSnapshot): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const tracking = snap.tracking.number ? ` — tracking ${snap.tracking.number}${snap.tracking.company ? ` (${snap.tracking.company})` : ''}` : ''
  if (changes.includes('cancelled')) out.push(['Cancelled', `Order cancelled in Shopify${tracking}`])
  if (changes.includes('archived')) out.push(['Archived', 'Order closed (archived) in Shopify'])
  if (changes.includes('reopened')) out.push(['Reopened', 'Order reopened in Shopify'])
  if (changes.includes('uncancelled')) out.push(['Reopened', 'Cancellation reversed in Shopify'])
  if (changes.includes('status-reopened')) out.push(['Reopened', 'Shopify reports this order as live — the stale cancellation was cleared'])
  if (changes.includes('fulfilled')) out.push(['Fulfilled', `Shopify fulfilment complete${tracking}`])
  if (changes.includes('partial')) out.push(['Partially Fulfilled', `Part of the order was fulfilled in Shopify${tracking}`])
  if (changes.includes('unfulfilled')) out.push(['Fulfilment Cancelled', 'A Shopify fulfilment was cancelled — the order is open again'])
  if (changes.includes('tracking') && !changes.includes('fulfilled') && !changes.includes('partial')) {
    out.push(['Tracking Updated', `Shopify tracking${tracking}`])
  }
  if (changes.includes('financial')) out.push(['Payment Updated', `Shopify payment status: ${snap.financialStatus ?? 'unknown'}`])
  if (changes.includes('discount')) out.push(['Discount Updated', `Shopify discount updated: ${round2(snap.discount ?? 0)}`])
  if (changes.includes('dispatch-kept')) {
    out.push([
      'Dispatch Kept',
      'A local shipment exists but Shopify still reports this order unfulfilled — the ERP fulfilment state was kept (check the fulfilment push in Sync Logs)',
    ])
  }
  return out
}

export async function applyOrderSnapshot(
  local: LocalOrder,
  snap: OrderSnapshot,
  opts: { actor?: string } = {},
): Promise<{ updated: boolean; changes: string[] }> {
  if (!db) return { updated: false, changes: [] }
  // Row lock and recompute inside the transaction: orders/updated and
  // fulfillments/create can arrive concurrently with two different webhook
  // delivery ids. Without this lock both would observe the same old row and
  // write duplicate timeline events (or overwrite partial quantities).
  // A Shopify cancellation must release ERP stock BEFORE the patch marks the
  // row cancelled. The webhook handler used to apply the cancellation first and
  // then call cancelLocalOrderOnce, which saw status='cancelled' and skipped the
  // restock entirely. Doing it here also covers reconciliation and edited
  // payloads, not just the orders/cancelled topic.
  if (snap.cancelledAt) {
    try {
      const { cancelLocalOrderOnce } = await import('./shopifyOrderActions')
      await cancelLocalOrderOnce(local.id)
    } catch (err) {
      logger.warn({ err, orderId: local.id }, 'Order Pipeline: cancellation stock restore failed')
    }
  }
  const applied = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(s.salesOrders).where(eq(s.salesOrders.id, local.id)).limit(1).for('update')
    if (!current) return { updated: false, changes: [] as string[] }
    // Look the shipment up inside the same transaction: `fulfilled` rows are
    // the only ones worth preserving, and the flag must agree with the patch.
    let hasLocalShipment = false
    if (String(current.fulfillment ?? '') === 'fulfilled') {
      const [shipment] = await tx
        .select({ id: s.shipments.id })
        .from(s.shipments)
        .where(and(eq(s.shipments.orderId, current.id), inArray(s.shipments.status, ['dispatched', 'delivered'])))
        .limit(1)
      hasLocalShipment = Boolean(shipment)
    }
    const { patch, changes } = buildOrderPatch(current, snap, new Date().toISOString(), { hasLocalShipment })
    if (changes.length === 0) return { updated: false, changes }
    await tx.update(s.salesOrders).set(patch).where(eq(s.salesOrders.id, current.id))
    return { updated: true, changes }
  })
  if (applied.changes.includes('dispatch-kept')) {
    // The clobber was avoided; make the disagreement visible instead of silent.
    logger.warn(
      { orderId: local.id, order: local.internalId ?? local.shopifyId, shopifyFulfillment: snap.fulfillmentStatus },
      'Order Pipeline: Shopify reports unfulfilled but a local shipment exists — kept fulfillment=fulfilled',
    )
  }
  if (!applied.updated) return applied
  for (const [event, details] of describeChanges(applied.changes, snap)) {
    await insertEvent(local.id, event, details, opts.actor ?? 'shopify')
  }
  // The order row and its invoice are one sale. Keep the invoice's payment
  // state level when Shopify reports PAID/PARTIALLY_PAID/REFUNDED.
  if (applied.changes.includes('financial') || applied.changes.includes('cancelled')) {
    try {
      const { syncInvoicePaymentFromOrder } = await import('./orderEmailIngest')
      await syncInvoicePaymentFromOrder(local.id)
    } catch (err) {
      logger.warn({ err, orderId: local.id }, 'Order Pipeline: linked invoice payment sync failed')
    }
  }
  logger.info({ orderId: local.id, order: local.internalId ?? local.shopifyId, changes: applied.changes }, 'Order Pipeline: local order updated from Shopify')
  return applied
}

export async function findLocalOrder(refs: { name?: string | null; gid?: string | null }): Promise<LocalOrder | null> {
  if (!db) return null
  const name = cleanText(refs.name)
  const gid = cleanText(refs.gid)
  if (!name && !gid) return null
  const clauses = []
  if (name) clauses.push(eq(s.salesOrders.shopifyId, name))
  if (gid) clauses.push(eq(s.salesOrders.shopifyGid, gid))
  if (!clauses.length) return null
  const [row] = await db.select().from(s.salesOrders).where(clauses.length === 1 ? clauses[0] : or(...clauses)).limit(1)
  return row ?? null
}

/** Apply a REST order payload (any `orders/*` webhook). */
export async function applyShopifyOrderPayload(raw: unknown, opts: { actor?: string } = {}): Promise<ApplyResult> {
  if (!db) return { ok: false, found: false, updated: false, changed: [], error: 'Database is not configured' }
  const snap = snapshotFromRestOrder(raw)
  if (!snap.name && !snap.gid) return { ok: false, found: false, updated: false, changed: [], error: 'The payload carries no order reference' }
  const local = await findLocalOrder({ name: snap.name, gid: snap.gid })
  if (!local) return { ok: true, found: false, updated: false, changed: [] }
  const res = await applyOrderSnapshot(local, snap, opts)
  return { ok: true, found: true, updated: res.updated, changed: res.changes, orderId: local.id }
}

// ─── GraphQL reads ──────────────────────────────────────────────────────────

export interface FulfillableLine {
  fulfillmentOrderId: string
  fulfillmentOrderLineItemId: string
  sku: string
  name: string
  /** Units still fulfillable on this fulfillment order. */
  remaining: number
  /** Units on the order line (across fulfillment orders). */
  total: number
}

export interface ShopifyOrderState {
  ok: boolean
  error?: string
  orderId?: string
  orderGid?: string
  orderName?: string
  currency?: string
  financialStatus?: string | null
  fulfillmentStatus?: string | null
  cancelledAt?: string | null
  closedAt?: string | null
  tracking?: { number: string | null; company: string | null; url: string | null }
  fulfillments?: Array<{ id: string; status: string; tracking: { number: string | null; company: string | null; url: string | null } | null }>
  /** False when Shopify did not grant fulfillmentOrders access. */
  fulfillmentDataAvailable?: boolean
  lines?: FulfillableLine[]
  snapshot?: OrderSnapshot
  raw?: unknown
}

const STATE_QUERY = `#graphql
  query OrderState($id: ID!) {
    order(id: $id) { ${ORDER_STATE_FIELDS} }
  }
`

const BASIC_STATE_QUERY = `#graphql
  query BasicOrderState($id: ID!) {
    order(id: $id) { ${BASIC_ORDER_STATE_FIELDS} }
  }
`

const STATE_BY_NAME_QUERY = `#graphql
  query OrderStateByName($q: String!) {
    orders(first: 1, query: $q) { nodes { ${ORDER_STATE_FIELDS} } }
  }
`

const BASIC_STATE_BY_NAME_QUERY = `#graphql
  query BasicOrderStateByName($q: String!) {
    orders(first: 1, query: $q) { nodes { ${BASIC_ORDER_STATE_FIELDS} } }
  }
`

/**
 * Shopify rejects the entire query when the app lacks fulfillmentOrders access.
 * That one missing scope used to break cancellation, refresh and tracking too.
 */
function isFulfillmentScopeError(message: string | undefined): boolean {
  return /access denied for fulfillmentOrders|fulfillmentOrders field|read_fulfillments|read_assigned_fulfillment_orders/i.test(String(message ?? ''))
}

function stateFromNode(node: any, fulfillmentDataAvailable = true): ShopifyOrderState {
  const snapshot = snapshotFromGraphqlOrder(node)
  if (!snapshot) return { ok: false, error: 'Shopify returned no order' }
  const lines: FulfillableLine[] = []
  for (const fo of node?.fulfillmentOrders?.nodes ?? []) {
    const open = ['OPEN', 'IN_PROGRESS', 'SCHEDULED', 'ON_HOLD'].includes(String(fo?.status ?? '').toUpperCase())
    if (!open) continue
    for (const li of fo?.lineItems?.nodes ?? []) {
      const remaining = Math.max(0, Number(li?.remainingQuantity ?? 0))
      if (remaining <= 0) continue
      lines.push({
        fulfillmentOrderId: String(fo.id),
        fulfillmentOrderLineItemId: String(li.id),
        sku: cleanText(li?.sku ?? li?.lineItem?.sku),
        name: cleanText(li?.lineItem?.name ?? li?.sku) || 'Item',
        remaining,
        total: Math.max(0, Number(li?.totalQuantity ?? 0)),
      })
    }
  }
  return {
    ok: true,
    orderGid: snapshot.gid ?? undefined,
    orderName: snapshot.name ?? undefined,
    currency: snapshot.currency ?? undefined,
    financialStatus: snapshot.financialStatus,
    fulfillmentStatus: snapshot.fulfillmentStatus,
    cancelledAt: snapshot.cancelledAt,
    closedAt: snapshot.closedAt,
    fulfillmentDataAvailable,
    tracking: snapshot.tracking,
    fulfillments: (Array.isArray(node?.fulfillments) ? node.fulfillments : node?.fulfillments?.nodes ?? []).map((f: any) => ({
      id: String(f?.id ?? ''),
      status: String(f?.status ?? ''),
      tracking: f?.trackingInfo
        ? { number: cleanText(f.trackingInfo.number) || null, company: cleanText(f.trackingInfo.company) || null, url: cleanText(f.trackingInfo.url) || null }
        : null,
    })),
    lines,
    snapshot,
    raw: node,
  }
}

/**
 * Authoritative live state for one local order. The `lines` come from Shopify's
 * fulfillment orders, so the fulfil dialog can only ever offer quantities
 * Shopify says are still fulfillable.
 */
export async function fetchShopifyOrderState(localOrderId: string): Promise<ShopifyOrderState> {
  if (!db) return { ok: false, error: 'Database is not configured' }
  const [local] = await db.select().from(s.salesOrders).where(eq(s.salesOrders.id, localOrderId)).limit(1)
  if (!local) return { ok: false, error: 'Order not found' }
  return fetchShopifyOrderStateFor(local)
}

export async function fetchShopifyOrderStateFor(local: LocalOrder): Promise<ShopifyOrderState> {
  if (local.shopifyGid) {
    let res = await adminGraphQL<{ order: any }>(STATE_QUERY, { id: local.shopifyGid })
    let fulfillmentDataAvailable = true
    if (!res.ok && isFulfillmentScopeError(res.error)) {
      res = await adminGraphQL<{ order: any }>(BASIC_STATE_QUERY, { id: local.shopifyGid })
      fulfillmentDataAvailable = false
    }
    if (!res.ok) return { ok: false, error: res.error ?? 'Shopify request failed' }
    const node = res.data?.order
    if (!node) return { ok: false, error: 'That order no longer exists in Shopify' }
    return stateFromNode(node, fulfillmentDataAvailable)
  }
  const name = cleanText(local.shopifyId)
  if (!name) return { ok: false, error: 'This order is not linked to a Shopify order' }
  // A legacy row imported before `shopify_gid` existed: find it by name once,
  // then the gid is persisted by the next apply.
  let res = await adminGraphQL<{ orders: { nodes: any[] } }>(STATE_BY_NAME_QUERY, { q: `name:${name}` })
  let fulfillmentDataAvailable = true
  if (!res.ok && isFulfillmentScopeError(res.error)) {
    res = await adminGraphQL<{ orders: { nodes: any[] } }>(BASIC_STATE_BY_NAME_QUERY, { q: `name:${name}` })
    fulfillmentDataAvailable = false
  }
  if (!res.ok) return { ok: false, error: res.error ?? 'Shopify request failed' }
  const node = res.data?.orders?.nodes?.[0]
  if (!node) return { ok: false, error: `Order ${name} was not found in Shopify` }
  return stateFromNode(node, fulfillmentDataAvailable)
}

/** Re-read one order from Shopify and apply it locally. */
export async function refreshOrderFromShopify(localOrderId: string, opts: { actor?: string } = {}): Promise<ApplyResult> {
  if (!db) return { ok: false, found: false, updated: false, changed: [], error: 'Database is not configured' }
  const [local] = await db.select().from(s.salesOrders).where(eq(s.salesOrders.id, localOrderId)).limit(1)
  if (!local) return { ok: false, found: false, updated: false, changed: [], error: 'Order not found' }
  const state = await fetchShopifyOrderStateFor(local)
  if (!state.ok || !state.snapshot) {
    return { ok: false, found: true, updated: false, changed: [], orderId: local.id, error: state.error ?? 'Shopify request failed' }
  }
  const res = await applyOrderSnapshot(local, state.snapshot, opts)
  return { ok: true, found: true, updated: res.updated, changed: res.changes, orderId: local.id }
}

/**
 * Apply the order referenced by a `fulfillments/*` webhook.
 *
 * The webhook body carries `order_id` but no order name, and no line detail
 * that survives a fulfilment cancellation — so the canonical state is read back
 * from Shopify and applied. One API call per event, idempotent by construction.
 */
export async function applyFulfillmentWebhook(raw: unknown, opts: { actor?: string } = {}): Promise<ApplyResult> {
  if (!db) return { ok: false, found: false, updated: false, changed: [], error: 'Database is not configured' }
  const body = (raw ?? {}) as Record<string, any>
  const orderId = body.order_id ?? body.orderId
  if (orderId == null) return { ok: false, found: false, updated: false, changed: [], error: 'Fulfillment webhook has no order id' }
  const gid = `gid://shopify/Order/${String(orderId)}`
  // Legacy local rows may predate shopify_gid. Query the order by its stable gid
  // first; its returned name then lets us match the pre-existing display-name
  // key. No REST id → order-name assumption is made.
  let res = await adminGraphQL<{ order: any }>(STATE_QUERY, { id: gid })
  if (!res.ok && isFulfillmentScopeError(res.error)) {
    res = await adminGraphQL<{ order: any }>(BASIC_STATE_QUERY, { id: gid })
  }
  if (!res.ok) return { ok: false, found: false, updated: false, changed: [], error: res.error ?? 'Shopify request failed' }
  const snap = snapshotFromGraphqlOrder(res.data?.order)
  if (!snap) return { ok: true, found: false, updated: false, changed: [] }
  const local = await findLocalOrder({ gid, name: snap.name })
  if (!local) return { ok: true, found: false, updated: false, changed: [] }
  const applied = await applyOrderSnapshot(local, snap, opts)
  return { ok: true, found: true, updated: applied.updated, changed: applied.changes, orderId: local.id }
}

// ─── Reconciliation ─────────────────────────────────────────────────────────

export interface ReconcileResult {
  ok: boolean
  checked: number
  updated: number
  unchanged: number
  missing: number
  errors: string[]
  checkedAt: string
}

const RECENT_ORDERS_QUERY = `#graphql
  query RecentOrders($first: Int!, $after: String, $q: String!) {
    orders(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ORDER_STATE_FIELDS} }
    }
  }
`

const BASIC_RECENT_ORDERS_QUERY = `#graphql
  query BasicRecentOrders($first: Int!, $after: String, $q: String!) {
    orders(first: $first, after: $after, sortKey: UPDATED_AT, reverse: true, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { ${BASIC_ORDER_STATE_FIELDS} }
    }
  }
`

/**
 * Orders per Shopify request. Each order carries 100 line items and 20
 * fulfillment orders, and Shopify rejects a single query above 1000 cost
 * points — 250 orders in one request failed with "Query cost is 1388".
 */
const RECONCILE_PAGE_SIZE = 15

interface RecentOrdersPage {
  orders?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
    nodes: Array<Record<string, unknown>>
  }
}

/**
 * Bring recent orders level with Shopify.
 *
 * This is the backstop for a missed webhook: it re-reads the last N days of
 * orders and applies only what differs. It never imports new orders (the full
 * import owns creation + stock deduction) and never touches stock.
 */
export async function reconcileShopifyOrders(opts: { days?: number; limit?: number } = {}): Promise<ReconcileResult> {
  const startedAt = Date.now()
  const checkedAt = new Date().toISOString()
  const result: ReconcileResult = { ok: false, checked: 0, updated: 0, unchanged: 0, missing: 0, errors: [], checkedAt }
  if (!db) {
    result.errors.push('Database is not configured')
    return result
  }

  const days = Math.max(1, Math.min(365, opts.days ?? 30))
  const limit = Math.max(1, Math.min(250, opts.limit ?? 100))
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

  let after: string | null = null
  let pages = 0
  const maxPages = Math.ceil(limit / RECONCILE_PAGE_SIZE) + 1
  while (result.checked < limit && pages < maxPages) {
    pages++
    const remaining = limit - result.checked
    const variables = {
      first: Math.min(RECONCILE_PAGE_SIZE, remaining),
      after,
      q: `status:any updated_at:>=${since}`,
    }
    let res: ShopifyGraphQLResult<RecentOrdersPage> = await adminGraphQL<RecentOrdersPage>(RECENT_ORDERS_QUERY, variables)
    // Reconciliation still works without fulfillmentOrders access; the page is
    // then updated from order-level status instead of per-line quantities.
    if (!res.ok && isFulfillmentScopeError(res.error)) {
      res = await adminGraphQL<RecentOrdersPage>(BASIC_RECENT_ORDERS_QUERY, variables)
    }
    if (!res.ok) {
      result.errors.push(res.error ?? 'Shopify request failed')
      break
    }
    const page = res.data?.orders
    for (const node of page?.nodes ?? []) {
      const snap = snapshotFromGraphqlOrder(node)
      if (!snap) continue
      result.checked++
      try {
        const local = await findLocalOrder({ name: snap.name, gid: snap.gid })
        if (!local) {
          result.missing++
          continue
        }
        const applied = await applyOrderSnapshot(local, snap, { actor: 'shopify-sync' })
        if (applied.updated) result.updated++
        else result.unchanged++
      } catch (err) {
        result.errors.push(err instanceof Error ? err.message : 'Failed to apply an order')
      }
    }
    if (!page?.pageInfo?.hasNextPage || !page.pageInfo.endCursor) break
    after = page.pageInfo.endCursor
  }

  result.ok = result.errors.length === 0
  await persistReconcileLog(result, startedAt)
  return result
}

async function persistReconcileLog(result: ReconcileResult, startedAt: number): Promise<void> {
  if (!db) return
  try {
    await db.insert(s.syncLogs).values({
      id: randomUUID(),
      entity: 'Order',
      direction: 'in',
      action: 'Orders Reconciled',
      status: result.ok ? 'success' : 'failed',
      time: new Date().toISOString(),
      error: result.errors.length ? result.errors.join('; ').slice(0, 500) : null,
    })
  } catch (err) {
    logger.warn({ err }, 'Order Pipeline: reconcile log could not be written')
  }
  logger.info(
    { ...result, durationMs: Date.now() - startedAt },
    result.ok ? 'Order Pipeline: reconciliation finished' : 'Order Pipeline: reconciliation finished with errors',
  )
}

// ─── Status for the UI ──────────────────────────────────────────────────────

export interface OrderSyncStatus {
  configured: boolean
  lastSyncedAt: string | null
  syncedRecently: number
  counts: Record<PipelineStage | 'all', number>
  lastError: { at: string | null; message: string | null; action: string | null } | null
  stages: PipelineStage[]
}

export async function getOrderSyncStatus(): Promise<OrderSyncStatus> {
  const stages: PipelineStage[] = ['open', 'in_progress', 'unfulfilled', 'partially_fulfilled', 'fulfilled', 'cancelled', 'archived']
  const empty = { all: 0, open: 0, in_progress: 0, unfulfilled: 0, partially_fulfilled: 0, fulfilled: 0, cancelled: 0, archived: 0 } as Record<PipelineStage | 'all', number>
  if (!db) {
    return { configured: false, lastSyncedAt: null, syncedRecently: 0, counts: empty, lastError: null, stages }
  }

  const rows = await db
    .select({
      status: s.salesOrders.status,
      fulfillment: s.salesOrders.fulfillment,
      cancelledAt: s.salesOrders.cancelledAt,
      closedAt: s.salesOrders.closedAt,
      shopifyFulfillmentStatus: s.salesOrders.shopifyFulfillmentStatus,
      shopifyFinancialStatus: s.salesOrders.shopifyFinancialStatus,
      shopifySyncedAt: s.salesOrders.shopifySyncedAt,
    })
    .from(s.salesOrders)

  const counts = { ...empty }
  let lastSyncedAt: string | null = null
  let syncedRecently = 0
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  for (const row of rows) {
    counts.all++
    counts[deriveStage(row)]++
    const synced = row.shopifySyncedAt
    if (synced) {
      if (!lastSyncedAt || synced > lastSyncedAt) lastSyncedAt = synced
      const t = Date.parse(synced)
      if (Number.isFinite(t) && t >= cutoff) syncedRecently++
    }
  }

  // Only ORDER sync failures belong on this banner (sync_logs also records
  // price updates and other jobs), and a failure older than the newest
  // successful order sync is stale.
  const [lastFailure] = await db
    .select({ time: s.syncLogs.time, error: s.syncLogs.error, action: s.syncLogs.action })
    .from(s.syncLogs)
    .where(and(eq(s.syncLogs.status, 'failed'), eq(s.syncLogs.entity, 'Order')))
    .orderBy(desc(s.syncLogs.time))
    .limit(1)
  const failureIsCurrent = Boolean(lastFailure) && (!lastSyncedAt || String(lastFailure!.time) > String(lastSyncedAt))

  return {
    configured: true,
    lastSyncedAt,
    syncedRecently,
    counts,
    lastError: failureIsCurrent ? { at: lastFailure!.time, message: lastFailure!.error, action: lastFailure!.action } : null,
    stages,
  }
}

/** Count orders in one page filter — used by tests and the status endpoint. */
export async function countOrdersByStage(): Promise<Record<string, number>> {
  if (!db) return {}
  const rows = await db
    .select({
      status: s.salesOrders.status,
      fulfillment: s.salesOrders.fulfillment,
      cancelledAt: s.salesOrders.cancelledAt,
      closedAt: s.salesOrders.closedAt,
      shopifyFulfillmentStatus: s.salesOrders.shopifyFulfillmentStatus,
      shopifyFinancialStatus: s.salesOrders.shopifyFinancialStatus,
    })
    .from(s.salesOrders)
  const counts: Record<string, number> = { all: rows.length }
  for (const row of rows) {
    const stage = deriveStage(row)
    counts[stage] = (counts[stage] ?? 0) + 1
  }
  return counts
}
