import { and, inArray, isNotNull, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { logger } from '../logger'
import { normalizeReportDate } from '../lib/reportDate'
import { toShopCurrencyAmount } from '../shopifyMoney'

/**
 * `POST /accounts/reconcile/shopify` — the actual comparison.
 *
 * Extracted from the route so the rules are unit-testable without mounting the
 * router (and without an auth session). What changed vs the first version:
 *
 *   - tolerance is 0.01 (the same figure the invoice-repair path uses), not 1;
 *   - money is compared in the ORDER's shop currency — refunds are converted
 *     through `shopifyMoney` instead of a raw presentment figure being summed
 *     against an INR order value;
 *   - completed refunds inside the requested window are NETTED (reported as
 *     `refundedAmount`), not merely counted, and `unmatchedRefunds` only counts
 *     completed, in-window refunds;
 *   - the `payments` table is read too: a payment row without its payment
 *     journal is reported (`missingPaymentJournal`), not just invoice journals;
 *   - split invoices are summed per order (no last-wins overwrite), and an
 *     invoice that deliberately has no journal (cancelled order, zero value)
 *     is never flagged as `missingJournal`;
 *   - refunds are indexed by order, so the loop is O(orders + refunds).
 */
export const SHOPIFY_RECONCILE_TOLERANCE = 0.01

export interface ShopifyReconcileResult {
  totalShopifyOrders: number
  matched: number
  missingInvoice: number
  mismatched: number
  /** Orders that carry at least one completed, in-window refund. */
  ordersWithRefunds: number
  /** Net completed refunds inside the window, converted to shop currency. */
  refundedAmount: number
  missingJournal: number
  /** Shopify-sourced refunds whose order is not in the (windowed) set. */
  unmatchedRefunds: number
  /** Payment rows attached to the reconciled orders. */
  paymentsChecked: number
  /** Payments whose `payment` journal is absent. */
  missingPaymentJournal: number
  /** The tolerance the mismatch flag used — surfaced so the UI can state it. */
  tolerance: number
}

const round2 = (value: number) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100

type Row<T> = T & Record<string, any>

/** Refunds count against the same window as the orders (`processedAt`, else `createdAt`). */
function refundInWindow(refund: Row<any>, from: string | null, to: string | null): boolean {
  if (!from && !to) return true
  const at = String(refund.processedAt ?? refund.createdAt ?? '').slice(0, 10)
  if (!at) return true // undated refunds stay visible rather than vanishing
  if (from && at < from) return false
  if (to && at > to) return false
  return true
}

export async function reconcileShopifyOrders(opts: { dateFrom?: string; dateTo?: string } = {}): Promise<ShopifyReconcileResult> {
  if (!db) throw new Error('Database unavailable')

  const dateFrom = normalizeReportDate(opts.dateFrom) ?? null
  const dateTo = normalizeReportDate(opts.dateTo) ?? null
  // Compose the upper bound BEFORE interpolating: a raw " 23:59:59.999" after a
  // drizzle parameter would be emitted as "$2 23:59:59.999" — invalid SQL.
  const dateToInclusive = dateTo ? `${dateTo} 23:59:59.999` : null
  const range =
    dateFrom || dateToInclusive
      ? and(
          ...(dateFrom ? [sql`${schema.salesOrders.date} >= ${dateFrom}`] : []),
          ...(dateToInclusive ? [sql`${schema.salesOrders.date} <= ${dateToInclusive}`] : []),
        )
      : undefined

  const orders = await db
    .select()
    .from(schema.salesOrders)
    .where(range ? and(isNotNull(schema.salesOrders.shopifyId), range) : isNotNull(schema.salesOrders.shopifyId))
  const invoices = await db.select().from(schema.salesInvoices).where(sql`${schema.salesInvoices.shopifyOrder} is not null`)
  const refunds = await db.select().from(schema.refunds)
  const payments = await db.select().from(schema.payments).where(isNotNull(schema.payments.invoice))
  const journals = await db
    .select({ referenceId: schema.journalEntries.referenceId, referenceType: schema.journalEntries.referenceType })
    .from(schema.journalEntries)
    .where(inArray(schema.journalEntries.referenceType, ['invoice', 'payment']))

  // ── Indexes: no O(n×m) rescans, no last-wins overwrite ─────────────────────
  const invoicesByOrder = new Map<string, Array<Row<typeof invoices[number]>>>()
  for (const invoice of invoices) {
    const key = String(invoice.shopifyOrder ?? '')
    const list = invoicesByOrder.get(key)
    if (list) list.push(invoice)
    else invoicesByOrder.set(key, [invoice])
  }
  const refundsByOrder = new Map<string, Array<Row<typeof refunds[number]>>>()
  for (const refund of refunds) {
    const key = String(refund.shopifyOrder ?? '')
    if (!key) continue
    const list = refundsByOrder.get(key)
    if (list) list.push(refund)
    else refundsByOrder.set(key, [refund])
  }
  const invoiceJournals = new Set<string>()
  const paymentJournals = new Set<string>()
  for (const entry of journals) {
    const id = String(entry.referenceId ?? '')
    if (entry.referenceType === 'invoice') invoiceJournals.add(id)
    else paymentJournals.add(id)
  }

  const orderRefs = new Set(orders.map((order) => String(order.shopifyId ?? '')))
  /** Completed AND inside the requested window — the scope both loops share. */
  const inScope = (refund: Row<typeof refunds[number]>): boolean =>
    String(refund.status ?? '') === 'completed' && refundInWindow(refund, dateFrom, dateTo)
  const result: ShopifyReconcileResult = {
    totalShopifyOrders: orders.length,
    matched: 0,
    missingInvoice: 0,
    mismatched: 0,
    ordersWithRefunds: 0,
    refundedAmount: 0,
    missingJournal: 0,
    unmatchedRefunds: 0,
    paymentsChecked: 0,
    missingPaymentJournal: 0,
    tolerance: SHOPIFY_RECONCILE_TOLERANCE,
  }

  // Refunds for orders outside the window are not "unmatched" — they simply
  // belong to another period. Completed + in-window is the same filter the
  // per-order netting below uses.
  for (const refund of refunds) {
    if (String(refund.source ?? '') !== 'shopify' || !refund.shopifyOrder) continue
    if (!inScope(refund)) continue
    if (!orderRefs.has(String(refund.shopifyOrder))) result.unmatchedRefunds++
  }

  for (const order of orders) {
    const orderRef = String(order.shopifyId ?? '')
    const orderInvoices = invoicesByOrder.get(orderRef) ?? []
    if (orderInvoices.length === 0) {
      result.missingInvoice++
      continue
    }

    // Net the completed refunds of THIS order in shop currency.
    const orderRefunds = (refundsByOrder.get(orderRef) ?? []).filter(inScope)
    if (orderRefunds.length > 0) result.ordersWithRefunds++
    for (const refund of orderRefunds) {
      const converted = await toShopCurrencyAmount({
        amount: refund.refundedAmount ?? refund.amount,
        currency: refund.currency,
        orderCurrency: order.currency,
      })
      if (converted.converted) {
        result.refundedAmount += converted.amount
      } else {
        logger.warn(
          { refund: refund.number, currency: refund.currency, orderCurrency: order.currency },
          'Shopify reconcile: refund excluded from the net total (no exchange rate)',
        )
      }
    }

    // Split invoices: the order's invoiced money is the SUM of its invoices —
    // a map keyed by order would otherwise keep only the last one.
    const invoiceTotal = round2(orderInvoices.reduce((sum, invoice) => sum + Number(invoice.grandTotal ?? 0), 0))
    const diff = Math.abs(invoiceTotal - round2(Number(order.value ?? 0)))

    // Journals are only EXPECTED for an invoice that should have produced one:
    // a cancelled order or a zero-value invoice has its journal removed on
    // purpose, so flagging it would be a false positive.
    const needsJournal = orderInvoices.some(
      (invoice) =>
        Number(invoice.grandTotal ?? 0) > 0 &&
        String(invoice.status ?? '').toLowerCase() !== 'cancelled',
    )
    const hasJournal = orderInvoices.some((invoice) => invoiceJournals.has(String(invoice.id)))
    if (needsJournal && !hasJournal) result.missingJournal++

    if (diff > SHOPIFY_RECONCILE_TOLERANCE) result.mismatched++
    else if (!needsJournal || hasJournal) result.matched++
  }

  // Payments: money received must have its `payment` journal. Scoped to the
  // invoices of the orders above (the payments table also holds manual/ERP rows).
  const invoiceNumbers = new Set<string>()
  for (const order of orders) {
    for (const invoice of invoicesByOrder.get(String(order.shopifyId ?? '')) ?? []) {
      if (invoice.number) invoiceNumbers.add(String(invoice.number))
    }
  }
  for (const payment of payments) {
    if (!invoiceNumbers.has(String(payment.invoice ?? ''))) continue
    if (Number(payment.amount ?? 0) === 0) continue
    result.paymentsChecked++
    if (!paymentJournals.has(String(payment.id))) result.missingPaymentJournal++
  }

  result.refundedAmount = round2(result.refundedAmount)
  return result
}
