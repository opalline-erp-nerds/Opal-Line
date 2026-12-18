import { randomUUID } from 'node:crypto'
import { and, eq, ne } from 'drizzle-orm'
import { db } from './db/client'
import * as s from './db/schema'
import { logger } from './logger'

/**
 * Shipment dispatch / delivery — shared by the routes and the regression
 * tests. Kept in one place so the rules are the same whether the caller is
 * the UI, an API client, or a test harness:
 *
 *  - A cancelled order cannot be dispatched (nothing went out).
 *  - A delivered shipment cannot be re-dispatched (its status would silently
 *    downgrade and the delivery date would be lost).
 *  - Dispatch is an upsert per order: repeated clicks, retries and refreshes
 *    update the one shipment instead of piling up rows, and the auto-invoice
 *    it raises stays idempotent (createInvoiceForOrderRow claims the order's
 *    invoice column inside its own transaction).
 *  - Shipment upsert → order fulfilment → timeline event run in ONE
 *    transaction, so a crash cannot leave a shipment without a fulfilled
 *    order (or the reverse).
 *
 * Shipment statuses stay exactly what the schema/pages know: 'dispatched'
 * and 'delivered' (the column default 'pending' appears when a row is
 * seeded by other flows). No new transition is invented here.
 */

export interface DispatchInput {
  courier?: string | null
  trackingNumber?: string | null
  expectedDelivery?: string | null
  notes?: string | null
}

export interface DispatchActor {
  userId?: string | null
  ip?: string | null
}

export class DispatchError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

/** Transaction handle drizzle hands to db.transaction callbacks (types as
 * the loose handle the repo's other transaction consumers accept). */
type Tx = any

async function eventInTx(
  tx: Tx,
  orderId: string,
  event: string,
  details: string,
  actor: string,
): Promise<void> {
  await tx.insert(s.orderEvents).values({
    id: randomUUID(),
    orderId,
    event,
    details,
    actor,
    createdAt: new Date().toISOString(),
  })
}

export interface DispatchResult {
  shipmentId: string
  orderStatus: string
  created: boolean
  updated: boolean
  invoiceNumber: string | null
  /**
   * Outcome of the post-commit Shopify fulfilment push. `attempted: false`
   * means the order is not linked to Shopify (nothing to push); a rejection is
   * reported here and in Sync Logs — it never rolls back the local shipment.
   */
  shopify?: { attempted: boolean; ok: boolean; skipped?: boolean; message?: string }
}

/**
 * Mark an order dispatched: upsert its shipment row, fulfil the order,
 * record the timeline event, then (after the transaction commits, best
 * effort) auto-raise the sales invoice and notify the customer.
 */
export async function dispatchOrder(
  orderId: unknown,
  input: DispatchInput,
  actor: DispatchActor,
): Promise<DispatchResult> {
  if (!db) throw new DispatchError('Database unavailable', 503)
  const id = String(orderId ?? '').trim()
  if (!id) throw new DispatchError('orderId is required')

  /** Upsert contract so a partial correction (e.g. a corrected AWB sent
   * alone) never erases the rest of the shipment: a key ABSENT from the
   * input keeps the stored value; a PRESENT key always wins, with an empty
   * string or null meaning "clear it". Without this, re-dispatching to
   * update the tracking silently nulled the notes and expected date too. */
  const keepIfAbsent = (fallback: string | null, incoming: unknown): string | null => {
    if (incoming === undefined) return fallback
    const str = String(incoming ?? '').trim()
    return str || null
  }

  // Everything that decides WHICH shipment exists runs inside one transaction.
  // Locking the order row serialises concurrent dispatches; the unique index on
  // shipments.order_id is the final backstop if a legacy row escaped the lock.
  const outcome = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(s.salesOrders)
      .where(eq(s.salesOrders.id, id))
      .limit(1)
      .for('update')
    if (!order) throw new DispatchError('Order not found', 404)
    if (order.status === 'cancelled') {
      throw new DispatchError('Cancelled orders cannot be dispatched')
    }

    const [existing] = await tx
      .select()
      .from(s.shipments)
      .where(eq(s.shipments.orderId, id))
      .limit(1)
      .for('update')
    if (existing?.status === 'delivered') {
      throw new DispatchError('This order has already been delivered — it cannot be dispatched again')
    }

    const courier = keepIfAbsent(existing?.courier ?? null, input?.courier)
    const trackingNumber = keepIfAbsent(existing?.trackingNumber ?? null, input?.trackingNumber)
    const notes = keepIfAbsent(existing?.notes ?? null, input?.notes)
    const expected =
      input === undefined || input.expectedDelivery === undefined
        ? existing?.expectedDelivery
          ? String(existing.expectedDelivery).slice(0, 10)
          : null
        : input.expectedDelivery
          ? String(input.expectedDelivery).slice(0, 10) || null
          : null
    const values = {
      orderRef: order.internalId ?? order.shopifyId ?? id,
      customer: order.customer,
      courier,
      trackingNumber,
      status: 'dispatched',
      dispatchedAt: new Date().toISOString(),
      expectedDelivery: expected,
      notes,
    }

    let shipment: typeof s.shipments.$inferSelect | undefined
    if (existing) {
      const [row] = await tx
        .update(s.shipments)
        .set(values)
        .where(eq(s.shipments.id, existing.id))
        .returning()
      shipment = row
    } else {
      // Insert-if-absent is enforced by the unique index too: if another writer
      // won the race before our order lock, update THEIR row instead of
      // throwing or creating a second shipment.
      const [inserted] = await tx
        .insert(s.shipments)
        .values({ id: randomUUID(), orderId: id, ...values })
        .onConflictDoNothing({ target: s.shipments.orderId })
        .returning()
      if (inserted) {
        shipment = inserted
      } else {
        const [row] = await tx
          .update(s.shipments)
          .set(values)
          .where(eq(s.shipments.orderId, id))
          .returning()
        shipment = row
      }
    }
    if (!shipment) throw new DispatchError('Shipment could not be saved', 500)

    // Keep order fulfilment in sync.
    const [updated] = await tx
      .update(s.salesOrders)
      .set({
        fulfillment: 'fulfilled',
        status: order.status === 'imported' ? 'processing' : order.status,
      })
      .where(eq(s.salesOrders.id, id))
      .returning()
    const finalOrder = updated ?? order
    await eventInTx(
      tx,
      id,
      'Dispatched',
      `Dispatched via ${courier ?? 'courier'}${trackingNumber ? ` — tracking ${trackingNumber}` : ''}`,
      actor.userId ?? 'system',
    )
    return {
      shipment,
      finalOrder,
      courier,
      trackingNumber,
      created: !existing,
      updated: Boolean(existing),
    }
  })

  // Dispatch means the goods went out — the sales invoice is raised
  // automatically (idempotent, same pipeline as the manual button). It runs
  // after the transaction because it performs its own inserts and rolls
  // back independently.
  let invoiceNumber: string | null = null
  try {
    const { autoInvoiceFulfilledOrder } = await import('./routes/db')
    invoiceNumber = await autoInvoiceFulfilledOrder(outcome.finalOrder, actor)
  } catch (err) {
    logger.error({ err, orderId: id }, 'dispatch auto-invoice failed')
  }

  // Customer notification with tracking details (best-effort, never blocks).
  void import('./statusNotifications')
    .then((m) => m.notifyOrderFulfilled({
      ...outcome.finalOrder,
      trackingId: outcome.trackingNumber,
      carrier: outcome.courier,
    }))
    .catch(() => undefined)

  // Report the shipment to Shopify AFTER the commit: the local dispatch is
  // atomic and must never roll back because the storefront is unreachable, and
  // a rejection is surfaced (here + Sync Logs) instead of thrown. Non-Shopify
  // orders skip the push entirely.
  let shopifyPush: DispatchResult['shopify']
  if (outcome.finalOrder.shopifyId) {
    try {
      const [{ pushDispatchFulfilment }, { trackingUrlFor }] = await Promise.all([
        import('./shopifyOrderActions'),
        import('./statusNotifications'),
      ])
      const pushed = await pushDispatchFulfilment(id, {
        courier: outcome.courier,
        trackingNumber: outcome.trackingNumber,
        trackingUrl: trackingUrlFor(outcome.trackingNumber),
      })
      shopifyPush = {
        attempted: true,
        ok: pushed.ok,
        skipped: pushed.skipped,
        message: pushed.message ?? pushed.error,
      }
      if (!pushed.ok) {
        logger.warn(
          { orderId: id, reason: pushed.error },
          'dispatch → Shopify fulfilment push rejected (local shipment kept)',
        )
      }
    } catch (err) {
      logger.warn({ err, orderId: id }, 'dispatch → Shopify fulfilment push failed (local shipment kept)')
      shopifyPush = { attempted: true, ok: false, message: err instanceof Error ? err.message : 'Unknown error' }
    }
  } else {
    shopifyPush = { attempted: false, ok: true, message: 'Not a Shopify order — no fulfilment to push' }
  }

  return {
    shipmentId: outcome.shipment.id,
    orderStatus: String(outcome.finalOrder.status ?? ''),
    created: outcome.created,
    updated: outcome.updated,
    invoiceNumber,
    shopify: shopifyPush,
  }
}

/**
 * Confirm delivery. Idempotent: confirming an already-delivered shipment is
 * a no-op success, so refreshes and retries never duplicate the timeline
 * event or the customer notification.
 */
export async function confirmShipmentDelivered(
  shipmentId: unknown,
  actor: DispatchActor,
): Promise<{ shipment: typeof s.shipments.$inferSelect; alreadyDelivered: boolean }> {
  if (!db) throw new DispatchError('Database unavailable', 503)
  const id = String(shipmentId ?? '').trim()
  if (!id) throw new DispatchError('shipment id is required')

  const outcome = await db.transaction(async (tx) => {
    const [ship] = await tx
      .select()
      .from(s.shipments)
      .where(eq(s.shipments.id, id))
      .limit(1)
      .for('update')
    if (!ship) throw new DispatchError('Shipment not found', 404)
    if (ship.status === 'delivered') {
      return { shipment: ship, alreadyDelivered: true, notify: false }
    }

    // Compare-and-set: only the caller that actually flips the row owns the
    // event and the notification. A concurrent confirmation sees an empty
    // returning() and becomes a no-op instead of duplicating both.
    const [updated] = await tx
      .update(s.shipments)
      .set({ status: 'delivered', deliveredAt: new Date().toISOString() })
      .where(and(eq(s.shipments.id, id), ne(s.shipments.status, 'delivered')))
      .returning()
    if (!updated) {
      const [current] = await tx.select().from(s.shipments).where(eq(s.shipments.id, id)).limit(1)
      return { shipment: current ?? ship, alreadyDelivered: true, notify: false }
    }

    await tx.insert(s.orderEvents).values({
      id: randomUUID(),
      orderId: updated.orderId,
      event: 'Delivered',
      details: `Delivery confirmed${updated.trackingNumber ? ` (tracking ${updated.trackingNumber})` : ''}`,
      actor: actor.userId ?? 'system',
      createdAt: new Date().toISOString(),
    })
    return { shipment: updated, alreadyDelivered: false, notify: true }
  })

  if (outcome.notify) {
    // Customer notification (fire-and-forget, only on the real transition).
    void import('./statusNotifications')
      .then((m) => m.notifyOrderDelivered({
        internalId: outcome.shipment.orderRef,
        customer: outcome.shipment.customer,
        trackingId: outcome.shipment.trackingNumber,
        courier: outcome.shipment.courier,
      }))
      .catch(() => undefined)
  }

  return { shipment: outcome.shipment, alreadyDelivered: outcome.alreadyDelivered }
}

/** Whether an order still needs to go out (the rule the UI and API agree on). */
export function isDispatchable(
  orderPick: { status: string | null },
  shipmentStatus: string | null | undefined,
): boolean {
  return orderPick.status !== 'cancelled' && shipmentStatus !== 'delivered'
}
