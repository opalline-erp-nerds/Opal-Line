import assert from 'node:assert/strict'
import test from 'node:test'

// ERP Dispatch → Shopify fulfilment push (P1-5) plus the pipeline's
// local-dispatch preservation, end to end against a mock Admin GraphQL API.
//
// Same scratch-DB contract as shopifyStatus.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, with DASHBOARD_TEST_CREATE=1 provisioning the
// throwaway database. No credentials, no network, no real store.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim() ?? ''
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'
const MOCK_HOST = 'mock-dispatch-push.myshopify.com'

async function ready(): Promise<void> {
  // BEFORE anything imports config/db: the mock store must win over .env.
  process.env.DATABASE_URL = testUrl
  process.env.SHOPIFY_STORE_URL = `https://${MOCK_HOST}`
  process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_mock_dispatch_push'
  process.env.SHOPIFY_API_VERSION = '2026-10'
  if (!shouldProvision) return
  const pool = (await import('postgres')).default
  const admin = pool(testUrl.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), { max: 1 })
  try {
    const dbName = testUrl.match(/\/([^/?]+)(?:[?#]|$)/)?.[1] as string
    const [present] = await admin.unsafe('select 1 from pg_database where datname = $1', [dbName])
    if (!present) await admin.unsafe(`create database "${dbName.replace(/"/g, '""')}"`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  const { bootstrapDatabase } = await import('./db/bootstrap')
  await bootstrapDatabase()
}

interface MockState {
  /** Units still fulfillable on the (single) fulfilment-order line. */
  remaining: number
  /** Live fulfilment attached to the order (null = none yet). */
  fulfillmentId: string | null
}

interface RecordedCall {
  mutation: string
  body: any
}

function makeMock(state: MockState, calls: RecordedCall[]) {
  const orderNode = (fulfillmentStatus: string) => ({
    id: 'gid://shopify/Order/7701',
    name: '#7701',
    createdAt: '2026-12-01T10:00:00.000Z',
    cancelledAt: null,
    closedAt: null,
    displayFinancialStatus: 'PAID',
    displayFulfillmentStatus: fulfillmentStatus,
    currencyCode: 'INR',
    totalPriceSet: { shopMoney: { amount: '100.00', currencyCode: 'INR' } },
    lineItems: { nodes: [] },
    fulfillments: state.fulfillmentId
      ? [{ id: state.fulfillmentId, status: 'SUCCESS', trackingInfo: { number: null, company: null, url: null } }]
      : [],
    fulfillmentOrders: {
      nodes: [
        {
          id: 'gid://shopify/FulfillmentOrder/1',
          status: state.remaining > 0 ? 'OPEN' : 'CLOSED',
          requestStatus: 'UNFULFILLED',
          supportedActions: [],
          lineItems: {
            nodes: [
              {
                id: 'gid://shopify/FulfillmentOrderLineItem/1',
                sku: 'PUSH-SKU-1',
                totalQuantity: 2,
                remainingQuantity: state.remaining,
                lineItem: { id: 'gid://shopify/LineItem/1', name: 'Push Ring', sku: 'PUSH-SKU-1' },
              },
            ],
          },
        },
      ],
    },
  })

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname !== MOCK_HOST) {
      throw new Error(`mock Shopify fetch: unexpected host "${url.hostname}" (network access in tests is forbidden)`)
    }
    if (!url.pathname.endsWith('/graphql.json')) {
      throw new Error(`mock: unexpected REST call ${url.pathname}`)
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    const query = String(body.query ?? '')

    if (query.includes('fulfillmentCreate')) {
      calls.push({ mutation: 'fulfillmentCreate', body })
      return json({
        data: { fulfillmentCreate: { fulfillment: { id: 'gid://shopify/Fulfillment/9001', status: 'SUCCESS', trackingInfo: body.variables?.fulfillment?.trackingInfo ?? null } } },
      })
    }
    if (query.includes('fulfillmentTrackingInfoUpdate')) {
      calls.push({ mutation: 'fulfillmentTrackingInfoUpdate', body })
      return json({ data: { fulfillmentTrackingInfoUpdate: { fulfillment: { id: state.fulfillmentId ?? 'gid://shopify/Fulfillment/9001' } } } })
    }
    if (query.includes('OrderState') || query.includes('BasicOrderState')) {
      // The full state query is asked for first; fulfilment status follows the
      // mock's world (unfulfilled while lines remain).
      calls.push({ mutation: 'OrderState', body })
      return json({ data: { order: orderNode(state.remaining > 0 ? 'UNFULFILLED' : 'FULFILLED') } })
    }
    throw new Error(`mock: unexpected GraphQL operation ${query.slice(0, 60)}`)
  }
}

test(
  'dispatching a Shopify order pushes the fulfilment with carrier + tracking',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const { eq } = await import('drizzle-orm')
    const { dispatchOrder } = await import('./dispatch')
    const { pushDispatchFulfilment } = await import('./shopifyOrderActions')

    const marker = `push-${Date.now()}`
    const orderId = `${marker}-shopify`
    const plainOrderId = `${marker}-plain`
    const calls: RecordedCall[] = []
    const state: MockState = { remaining: 2, fulfillmentId: null }
    const originalFetch = globalThis.fetch
    globalThis.fetch = makeMock(state, calls) as typeof globalThis.fetch

    const cleanup = async () => {
      for (const id of [orderId, plainOrderId]) {
        await db.delete(s.orderEvents).where(eq(s.orderEvents.orderId, id)).catch(() => undefined)
        await db.delete(s.shipments).where(eq(s.shipments.orderId, id)).catch(() => undefined)
        await db.delete(s.salesOrders).where(eq(s.salesOrders.id, id)).catch(() => undefined)
      }
      // The auto-invoice raised by the dispatch (when it succeeds) and the
      // push's sync-log rows both key off the Shopify order reference.
      const invoices = await db
        .select({ id: s.salesInvoices.id })
        .from(s.salesInvoices)
        .where(eq(s.salesInvoices.shopifyOrder, `#${marker}`))
        .catch(() => [] as Array<{ id: string }>)
      for (const invoice of invoices) {
        await db.delete(s.salesInvoiceItems).where(eq(s.salesInvoiceItems.invoiceId, invoice.id)).catch(() => undefined)
        await db.delete(s.journalEntryLines).where(eq(s.journalEntryLines.journalEntryId, invoice.id)).catch(() => undefined)
        await db.delete(s.journalEntries).where(eq(s.journalEntries.id, invoice.id)).catch(() => undefined)
        await db.delete(s.salesInvoices).where(eq(s.salesInvoices.id, invoice.id)).catch(() => undefined)
      }
      await db.delete(s.syncLogs).where(eq(s.syncLogs.shopifyId, `#${marker}`)).catch(() => undefined)
    }

    try {
      await db.insert(s.salesOrders).values({
        id: orderId,
        shopifyId: `#${marker}`,
        shopifyGid: 'gid://shopify/Order/7701',
        internalId: `SO-${marker}`,
        customer: 'Push Fixture',
        value: 100,
        payment: 'paid',
        fulfillment: 'unfulfilled',
        status: 'imported',
        currency: 'INR',
        date: '2026-12-01T00:00:00.000Z',
        items: 2,
        lineItems: [{ title: 'Push Ring', sku: 'PUSH-SKU-1', quantity: 2, price: 50 }],
      })

      // ── 1. A Shopify order gets its fulfilment pushed with the tracking ──
      const result = await dispatchOrder(orderId, { courier: 'Blue Dart', trackingNumber: 'AWB-771' }, { userId: 'push-test' })
      assert.equal(result.shopify?.attempted, true, 'the push was attempted')
      assert.equal(result.shopify?.ok, true, `the push succeeded: ${result.shopify?.message ?? ''}`)

      const creates = calls.filter((c) => c.mutation === 'fulfillmentCreate')
      assert.equal(creates.length, 1, 'exactly one fulfilment was created')
      const input = creates[0]!.body.variables?.fulfillment ?? {}
      assert.deepEqual(
        input.trackingInfo,
        { number: 'AWB-771', company: 'Blue Dart', url: 'https://trackcourier.pythonanywhere.com/Search/AWB/AWB-771' },
        'carrier + tracking (and the canonical tracking URL) travel with the fulfilment',
      )
      assert.equal(input.notifyCustomer, false, 'the ERP sends its own dispatch email — Shopify must not double-notify')
      const allocated = (input.lineItemsByFulfillmentOrder ?? []).flatMap((g: any) => g.fulfillmentOrderLineItems ?? [])
      assert.equal(allocated.length, 1, 'the waiting line is allocated')
      assert.equal(allocated[0].quantity, 2, 'all remaining units are fulfilled')

      // Local truth: shipment + fulfilled order, as before the push existed.
      const [shipped] = await db.select().from(s.shipments).where(eq(s.shipments.orderId, orderId)).limit(1)
      assert.equal(shipped?.trackingNumber, 'AWB-771')
      const [local] = await db.select().from(s.salesOrders).where(eq(s.salesOrders.id, orderId)).limit(1)
      assert.equal(local?.fulfillment, 'fulfilled', 'the local dispatch stands')

      // The read-back refresh after the push still sees UNFULFILLED in this
      // mock — the local dispatch must survive it (P1-5, pipeline side).
      assert.equal(local?.fulfillment, 'fulfilled', 'the post-push refresh did not clobber the local dispatch')
      const keptEvents = await db.select().from(s.orderEvents).where(eq(s.orderEvents.orderId, orderId))
      assert.ok(
        keptEvents.some((e) => String(e.event ?? '').includes('Dispatched')),
        'the dispatch timeline event exists',
      )
      assert.ok(
        keptEvents.some((e) => String(e.event ?? '').includes('Dispatch Kept')),
        'the mismatch with Shopify was reported as a timeline entry instead of silently reverted',
      )

      // ── 2. A non-Shopify order skips the push entirely ──────────────────
      await db.insert(s.salesOrders).values({
        id: plainOrderId,
        internalId: `SO-${marker}-plain`,
        customer: 'Local Only',
        value: 50,
        payment: 'paid',
        fulfillment: 'unfulfilled',
        status: 'processing',
        date: '2026-12-01T00:00:00.000Z',
        items: 1,
      })
      const before = calls.filter((c) => c.mutation === 'fulfillmentCreate').length
      const plain = await dispatchOrder(plainOrderId, { courier: 'Local Cart', trackingNumber: null }, { userId: 'push-test' })
      assert.equal(plain.shopify?.attempted, false, 'a non-Shopify order never calls Shopify')
      assert.equal(plain.shopify?.ok, true)
      assert.equal(
        calls.filter((c) => c.mutation === 'fulfillmentCreate').length,
        before,
        'no fulfilment call was made for the local order',
      )

      // ── 3. An already-fulfilled order is a clean no-op ───────────────────
      state.remaining = 0 // Shopify says nothing is waiting any more
      const already = await pushDispatchFulfilment(orderId, { courier: 'Blue Dart', trackingNumber: 'AWB-771' })
      assert.equal(already.ok, true, `no error for an already-fulfilled order: ${already.error ?? ''}`)
      assert.equal(already.skipped, true, 'and nothing was re-fulfilled')
      assert.equal(
        calls.filter((c) => c.mutation === 'fulfillmentCreate').length,
        before,
        'no second fulfilment was created',
      )

      // ── 4. …and with a live fulfilment the tracking is attached instead ──
      state.fulfillmentId = 'gid://shopify/Fulfillment/8000'
      const tracked = await pushDispatchFulfilment(orderId, { courier: 'Blue Dart', trackingNumber: 'AWB-772' })
      assert.equal(tracked.ok, true, `tracking update succeeded: ${tracked.error ?? ''}`)
      const trackingCalls = calls.filter((c) => c.mutation === 'fulfillmentTrackingInfoUpdate')
      assert.equal(trackingCalls.length, 1, 'tracking was pushed to the live fulfilment')
      assert.deepEqual(
        trackingCalls[0]!.body.variables?.trackingInfoInput,
        { number: 'AWB-772', company: 'Blue Dart' },
      )

      // ── 5. A non-Shopify order is refused by the helper too ─────────────
      const notLinked = await pushDispatchFulfilment(plainOrderId, { trackingNumber: 'X' })
      assert.equal(notLinked.notLinked, true, 'the helper reports "not linked" instead of calling Shopify')
      assert.equal(notLinked.ok, false)
    } finally {
      globalThis.fetch = originalFetch
      await cleanup()
    }
  },
)
