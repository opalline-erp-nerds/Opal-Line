import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildOrderPatch,
  isCashOnDelivery,
  paymentForGateways,
  snapshotFromRestOrder,
  type LocalOrder,
  type OrderSnapshot,
} from './shopifyOrderPipeline'

/**
 * Order parity between Shopify and the ERP (Batch 3):
 *   - COD is detected from `payment_gateway_names`, never from a prepaid
 *     gateway or a financial status that already collected money;
 *   - an order discount edited in Shopify propagates through the diff-only
 *     patch (same rule as the total);
 *   - a local dispatch outranks a lagging Shopify payload: `fulfilled` is kept
 *     (and reported) instead of being reverted when a shipment exists.
 *
 * Pure: no database, no network — only the patch builder and the snapshot.
 */

function localOrder(overrides: Partial<Record<string, unknown>> = {}): LocalOrder {
  return {
    id: 'local-1',
    shopifyId: '#1027',
    shopifyGid: null,
    internalId: 'SO-1027',
    customer: 'Asha',
    value: 100,
    discount: 0,
    payment: 'pending',
    fulfillment: 'unfulfilled',
    invoice: null,
    status: 'processing',
    date: '2026-01-01T00:00:00.000Z',
    items: 1,
    currency: 'INR',
    lineItems: null,
    shopifyFinancialStatus: 'PENDING',
    shopifyFulfillmentStatus: 'UNFULFILLED',
    trackingNumber: null,
    trackingCompany: null,
    trackingUrl: null,
    fulfillmentIds: [],
    cancelledAt: null,
    closedAt: null,
    shopifySyncedAt: null,
    locationId: null,
    ...overrides,
  } as unknown as LocalOrder
}

function snapshot(overrides: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    name: '#1027',
    gid: 'gid://shopify/Order/1027',
    currency: 'INR',
    total: 100,
    financialStatus: 'PENDING',
    fulfillmentStatus: 'UNFULFILLED',
    cancelledAt: null,
    closedAt: null,
    tracking: { number: null, company: null, url: null },
    fulfillmentIds: [],
    lines: null,
    ...overrides,
  }
}

// ── COD detection ────────────────────────────────────────────────────────────

test('COD is recognised from the gateway list and never from a prepaid one', () => {
  assert.equal(isCashOnDelivery(['Cash on Delivery']), true)
  assert.equal(isCashOnDelivery(['COD']), true)
  assert.equal(isCashOnDelivery(['cod']), true)
  assert.equal(isCashOnDelivery(['Collect on Delivery']), true)
  assert.equal(isCashOnDelivery(['Razorpay']), false, 'a prepaid gateway is never COD')
  assert.equal(isCashOnDelivery(['shopify_payments']), false)
  assert.equal(isCashOnDelivery(['Codat']), false, 'word-bounded: a gateway merely starting with "cod" does not match')
  assert.equal(isCashOnDelivery([]), false)
  assert.equal(isCashOnDelivery(null), false)
  assert.equal(isCashOnDelivery('Cash on Delivery'), false, 'only the gateway array Shopify sends is accepted')
})

test('paymentForGateways records COD only while nothing has been collected', () => {
  // The pay-on-delivery case: pending + COD gateway → `cod`.
  assert.equal(paymentForGateways('pending', ['Cash on Delivery']), 'cod')
  assert.equal(paymentForGateways(null, ['Cash on Delivery']), 'cod', 'an unknown status with a COD gateway is still COD')
  // Already collected → the money state wins; COD must not hide it.
  assert.equal(paymentForGateways('paid', ['Cash on Delivery']), 'paid')
  assert.equal(paymentForGateways('refunded', ['COD']), 'refunded')
  assert.equal(paymentForGateways('partial', ['COD']), 'partial')
  // Prepaid orders are untouched.
  assert.equal(paymentForGateways('pending', ['Razorpay']), 'pending')
  assert.equal(paymentForGateways('pending', null), 'pending')
  assert.equal(paymentForGateways(null, null), null)
})

// ── Snapshot parity ──────────────────────────────────────────────────────────

test('the REST snapshot carries the gateway list and the discount', () => {
  const snap = snapshotFromRestOrder({
    id: 1027,
    name: '#1027',
    total_price: '100.00',
    total_discounts: '12.50',
    financial_status: 'pending',
    fulfillment_status: 'unfulfilled',
    payment_gateway_names: ['Cash on Delivery'],
    line_items: [],
  })
  assert.deepEqual(snap.gatewayNames, ['Cash on Delivery'])
  assert.equal(snap.discount, 12.5)
})

test('a payload without gateways/discounts yields nulls (never a stale value)', () => {
  const snap = snapshotFromRestOrder({ id: 1028, name: '#1028', total_price: '50.00', line_items: [] })
  assert.equal(snap.gatewayNames, null)
  assert.equal(snap.discount, null)
})

// ── Discount propagation ────────────────────────────────────────────────────

test('a discount edited in Shopify reaches the ERP through the diff-only patch', () => {
  const { patch, changes } = buildOrderPatch(localOrder({ discount: 0 }), snapshot({ discount: 12.5 }))
  assert.equal(patch.discount, 12.5)
  assert.ok(changes.includes('discount'))

  // Idempotent: the same payload again produces no write.
  const again = buildOrderPatch(localOrder({ discount: 12.5 }), snapshot({ discount: 12.5 }))
  assert.equal(again.patch.discount, undefined)
  assert.ok(!again.changes.includes('discount'))

  // A GraphQL refresh (no discount field) never clears the stored value.
  const withoutDiscount = buildOrderPatch(localOrder({ discount: 12.5 }), snapshot({ discount: undefined }))
  assert.equal(withoutDiscount.patch.discount, undefined)
})

test('the COD signal reaches the payment column on the webhook path', () => {
  const cod = buildOrderPatch(localOrder({ payment: 'pending' }), snapshot({ financialStatus: 'PENDING', gatewayNames: ['Cash on Delivery'] }))
  assert.equal(cod.patch.payment, 'cod')
  assert.ok(cod.changes.includes('financial'))

  // A prepaid pending order keeps `pending` — no patch at all.
  const prepaid = buildOrderPatch(localOrder({ payment: 'pending' }), snapshot({ financialStatus: 'PENDING', gatewayNames: ['Razorpay'] }))
  assert.equal(prepaid.patch.payment, undefined)

  // Collected money is never re-labelled as COD.
  const paid = buildOrderPatch(localOrder({ payment: 'pending' }), snapshot({ financialStatus: 'PAID', gatewayNames: ['Cash on Delivery'] }))
  assert.equal(paid.patch.payment, 'paid')

  // Already `cod` → no churn.
  const stillCod = buildOrderPatch(localOrder({ payment: 'cod' }), snapshot({ financialStatus: 'PENDING', gatewayNames: ['COD'] }))
  assert.equal(stillCod.patch.payment, undefined)
})

// ── Local dispatch preservation (P1-5) ──────────────────────────────────────

const dispatched = () => localOrder({ fulfillment: 'fulfilled', shopifyFulfillmentStatus: 'FULFILLED', payment: 'paid' })

test('a lagging Shopify payload does not revert a locally dispatched order', () => {
  const snap = snapshot({ financialStatus: 'PAID', fulfillmentStatus: 'UNFULFILLED' })
  const { patch, changes } = buildOrderPatch(dispatched(), snap, new Date().toISOString(), { hasLocalShipment: true })

  assert.equal(patch.fulfillment, undefined, 'fulfilled is kept — the goods left the building')
  assert.ok(changes.includes('dispatch-kept'), 'the disagreement is reported')
  assert.ok(!changes.includes('unfulfilled'), 'no false "Fulfilment Cancelled" timeline event')
  // Shopify's own native status still lands, so the next sync is idempotent.
  assert.equal(patch.shopifyFulfillmentStatus, 'UNFULFILLED')
})

test('a partial Shopify state also loses to a local dispatch', () => {
  const snap = snapshot({ financialStatus: 'PAID', fulfillmentStatus: 'PARTIALLY_FULFILLED' })
  const { patch, changes } = buildOrderPatch(dispatched(), snap, new Date().toISOString(), { hasLocalShipment: true })
  assert.equal(patch.fulfillment, undefined, 'local dispatch truth wins over a partial payload')
  assert.ok(changes.includes('dispatch-kept'))
})

test('without a shipment row the original behaviour is unchanged', () => {
  const snap = snapshot({ financialStatus: 'PAID', fulfillmentStatus: 'UNFULFILLED' })
  const { patch, changes } = buildOrderPatch(dispatched(), snap)
  assert.equal(patch.fulfillment, 'unfulfilled', 'no shipment proof → Shopify still wins')
  assert.ok(changes.includes('fulfillment'))
  assert.ok(changes.includes('unfulfilled'))
  assert.ok(!changes.includes('dispatch-kept'))
})

test('an order fulfilled BY Shopify (no local shipment) still follows Shopify', () => {
  // Local says fulfilled because a webhook said so, and Shopify now says it is
  // open again (a fulfilment was cancelled): without a shipment there is no
  // local truth to preserve, so the revert must happen.
  const snap = snapshot({ financialStatus: 'PAID', fulfillmentStatus: 'UNFULFILLED' })
  const { patch } = buildOrderPatch(dispatched(), snap, new Date().toISOString(), { hasLocalShipment: false })
  assert.equal(patch.fulfillment, 'unfulfilled')
})

test('an unchanged dispatched order produces an empty patch (webhook retries stay free)', () => {
  // The local row already reflects everything this snapshot says.
  const inSync = localOrder({
    fulfillment: 'fulfilled',
    shopifyFulfillmentStatus: 'FULFILLED',
    payment: 'paid',
    status: 'fulfilled',
    shopifyGid: 'gid://shopify/Order/1027',
    shopifyFinancialStatus: 'PAID',
  })
  const { patch, changes } = buildOrderPatch(
    inSync,
    snapshot({ financialStatus: 'PAID', fulfillmentStatus: 'FULFILLED' }),
    new Date().toISOString(),
    { hasLocalShipment: true },
  )
  assert.deepEqual(patch, {})
  assert.deepEqual(changes, [])
})
