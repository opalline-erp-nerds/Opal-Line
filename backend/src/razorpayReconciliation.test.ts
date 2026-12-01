import 'dotenv/config'
import assert from 'node:assert/strict'
import test from 'node:test'
import { and, eq } from 'drizzle-orm'
import postgres from 'postgres'
import { FetchTimeoutError } from './lib/fetchTimeout'

// Razorpay reconciliation is money movement, so it is exercised end to end
// against the real schema in a THROWAWAY scratch database (same pattern as
// dues.test.ts). Nothing here may run against the desktop/dev shop databases.

const baseDbUrl = process.env.DATABASE_URL?.trim() ?? ''
const TEST_DB = 'opal_line_razorpay_test'

function scratchUrl(base: string): string {
  const url = new URL(base)
  url.pathname = `/${TEST_DB}`
  return url.toString()
}

test(
  'razorpay: signed webhook and manual poll share one idempotent money path',
  { skip: baseDbUrl ? false : 'DATABASE_URL is not set — needs a local PostgreSQL to create the scratch database' },
  async () => {
    const admin = postgres(baseDbUrl, { max: 1 })
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
      await admin.unsafe(`CREATE DATABASE ${TEST_DB}`)
    } finally {
      await admin.end({ timeout: 5 })
    }

    process.env.DATABASE_URL = scratchUrl(baseDbUrl)
    process.env.LOYALTY_ENABLED = 'false'
    process.env.LOG_LEVEL = 'fatal'
    process.env.RAZORPAY_KEY_ID = 'rzp_test_key'
    process.env.RAZORPAY_KEY_SECRET = 'test-key-secret'

    let closeClient: (() => Promise<void>) | null = null
    try {
      const { bootstrapDatabase } = await import('./db/bootstrap')
      const boot = await bootstrapDatabase()
      assert.equal(boot.tablesCreated, true, 'fresh scratch schema must be created')

      const { db, schema, getRawClient } = await import('./db/client')
      const client = getRawClient()
      closeClient = async () => { if (client) await client.end({ timeout: 5 }) }
      assert.ok(db, 'test database client did not initialize')

      const {
        reconcileRazorpayPayment,
        handleRazorpayWebhook,
        parseRazorpayWebhook,
        syncRazorpayPaymentLink,
      } = await import('./razorpayReconciliation')
      const { fetchRazorpayPaymentLink, parseRazorpayLinkStatus } = await import('./paymentLinks')

      const token = Date.now().toString(36).replace(/[^a-z0-9]/g, '')
      const customer = `${token} Buyer`
      const adminId = `${token}-admin`
      const linkBooking = `pl_${token}b`
      const payBooking = `pay_${token}b`
      const linkInvoice = `pl_${token}i`
      const payInvoice = `pay_${token}i`
      const linkConverted = `pl_${token}c`
      const payConverted = `pay_${token}c`
      const linkWebhook = `pl_${token}w`
      const payWebhook = `pay_${token}w`
      const linkOnly = `plink_${token}l`
      const linkManual = `pl_${token}m`
      const payManual = `pay_${token}m`
      const now = new Date().toISOString()

      const bookingId = `${token}-book`
      await db.insert(schema.salesOrders).values({
        id: bookingId,
        internalId: `${token}-BK`,
        customer,
        value: 1000,
        advancePaid: 0,
        payment: 'pending',
        fulfillment: 'pending',
        status: 'confirmed',
        date: now,
        isBooking: true,
        paymentLinkId: linkBooking,
      })

      const invoiceId = `${token}-inv`
      const invoiceNumber = `${token}-INV`
      await db.insert(schema.salesInvoices).values({
        id: invoiceId,
        number: invoiceNumber,
        customer,
        subtotal: 500,
        grandTotal: 500,
        gst: 0,
        gstAmount: 0,
        discount: 0,
        paymentMethod: 'Razorpay',
        paymentStatus: 'pending',
        paymentLinkId: linkInvoice,
        status: 'issued',
        date: now,
      })

      // A converted booking must credit the linked INVOICE, not re-open its
      // advance ledger. This is the safety net for link.paid arriving after
      // the operator converted the booking.
      const convertedBookingId = `${token}-conv`
      const convertedInvoiceId = `${token}-convinv`
      const convertedInvoiceNumber = `${token}-CONV-INV`
      await db.insert(schema.salesOrders).values({
        id: convertedBookingId,
        internalId: `${token}-CB`,
        customer,
        value: 500,
        advancePaid: 100,
        payment: 'partial',
        fulfillment: 'fulfilled',
        status: 'fulfilled',
        invoice: convertedInvoiceNumber,
        date: now,
        isBooking: true,
        paymentLinkId: linkConverted,
      })
      await db.insert(schema.salesInvoices).values({
        id: convertedInvoiceId,
        number: convertedInvoiceNumber,
        customer,
        subtotal: 500,
        grandTotal: 500,
        gst: 0,
        gstAmount: 0,
        discount: 0,
        paymentStatus: 'pending',
        status: 'issued',
        date: now,
      })

      const paymentByGatewayId = async (id: string) => (await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.gatewayPaymentId, id)))[0]
      const paymentByRowId = async (id: string) => (await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.id, id)))[0]
      const journalCount = async (paymentRowId: string) => (await db
        .select({ id: schema.journalEntries.id })
        .from(schema.journalEntries)
        .where(and(
          eq(schema.journalEntries.referenceType, 'payment'),
          eq(schema.journalEntries.referenceId, paymentRowId),
        ))).length

      // ── Booking: paise → rupees, advance row + accounting journal ───────
      const bookingInput = {
        paymentLinkId: linkBooking,
        paymentId: payBooking,
        amountPaise: 25000,
        status: 'captured',
      }
      const bookingResult = await reconcileRazorpayPayment(bookingInput, { actor: 'tester' })
      assert.equal(bookingResult.ok, true, JSON.stringify(bookingResult))
      assert.equal(bookingResult.duplicate, false)
      assert.equal(bookingResult.amount, 250, '25000 paise is ₹250, not ₹2,500,000')
      assert.equal(bookingResult.entityType, 'booking')
      const bookingPay = await paymentByGatewayId(payBooking)
      assert.ok(bookingPay)
      assert.equal(Number(bookingPay.amount), 250)
      assert.equal(bookingPay.method, 'Advance', 'online advance must reuse the booking ledger identity')
      assert.equal(bookingPay.gateway, 'booking')
      assert.equal(bookingPay.status, 'paid')
      assert.equal(bookingPay.paymentLinkId, linkBooking)
      assert.equal(bookingPay.reconciled, true)
      const [bookingAfter] = await db.select().from(schema.salesOrders).where(eq(schema.salesOrders.id, bookingId))
      assert.equal(Number(bookingAfter.advancePaid), 250)
      assert.equal(await journalCount(`rzp_${payBooking}`), 1, 'one balanced payment journal')

      // Replay / duplicate webhook: same gateway id, no second row or journal.
      const replay = await reconcileRazorpayPayment(bookingInput, { actor: 'tester' })
      assert.equal(replay.ok, true)
      assert.equal(replay.duplicate, true)
      assert.equal((await db.select().from(schema.payments).where(eq(schema.payments.gatewayPaymentId, payBooking))).length, 1)
      assert.equal(await journalCount(`rzp_${payBooking}`), 1)

      // Strict ids: a non-gateway identifier can never create a payment.
      const bogus = await reconcileRazorpayPayment({ paymentLinkId: 'not-a-link', amountPaise: 1000 })
      assert.equal(bogus.ok, false)
      assert.match(String(bogus.reason), /gateway id/)

      // ── Invoice: concurrent duplicates collapse to one payment + journal ─
      const invoiceInput = {
        paymentLinkId: linkInvoice,
        paymentId: payInvoice,
        amountPaise: 12345,
        status: 'captured',
      }
      const concurrent = await Promise.all([
        reconcileRazorpayPayment(invoiceInput, { actor: 'tester' }),
        reconcileRazorpayPayment(invoiceInput, { actor: 'tester' }),
        reconcileRazorpayPayment(invoiceInput, { actor: 'tester' }),
      ])
      assert.equal(concurrent.filter((r) => r.ok && !r.duplicate).length, 1, JSON.stringify(concurrent))
      assert.equal(concurrent.filter((r) => r.duplicate).length, 2)
      const invoicePay = await paymentByGatewayId(payInvoice)
      assert.ok(invoicePay)
      assert.equal(Number(invoicePay.amount), 123.45, '12345 paise is ₹123.45')
      assert.equal(invoicePay.invoice, invoiceNumber, 'payments.invoice stores the invoice NUMBER')
      assert.equal(invoicePay.method, 'Razorpay')
      assert.equal(invoicePay.gateway, 'razorpay')
      const [invoiceAfter] = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
      assert.equal(invoiceAfter.paymentStatus, 'partial')
      assert.equal(invoiceAfter.paymentMethod, 'Razorpay')
      assert.equal(invoiceAfter.paymentId, payInvoice, 'a real pay_… id is required for the gateway claim')
      assert.equal(invoiceAfter.status, 'issued', 'a part payment must not mark the document paid')
      assert.equal(await journalCount(`rzp_${payInvoice}`), 1, 'concurrent retries post one journal')

      // ── Converted booking: credit the invoice and leave advance alone ───
      const convertedResult = await reconcileRazorpayPayment({
        paymentLinkId: linkConverted,
        paymentId: payConverted,
        amountPaise: 20000,
        status: 'captured',
      }, { actor: 'tester' })
      assert.equal(convertedResult.ok, true)
      assert.equal(convertedResult.entityType, 'invoice')
      assert.equal(convertedResult.entityId, convertedInvoiceId)
      const convertedPay = await paymentByGatewayId(payConverted)
      assert.ok(convertedPay)
      assert.equal(convertedPay.invoice, convertedInvoiceNumber)
      const [convertedAfter] = await db.select().from(schema.salesOrders).where(eq(schema.salesOrders.id, convertedBookingId))
      assert.equal(Number(convertedAfter.advancePaid), 100, 'converted booking advance is untouched')

      // ── Signed webhook: parsed events, auto-reconcile gate, replay ──────
      const webhookPayload = (opts: {
        event: string
        linkId: string
        payId: string | null
        entityType: string
        entityId: string
        amountPaise: number
      }) => ({
        id: `evt_${opts.payId ?? opts.linkId}`,
        event: opts.event,
        payload: {
          payment: {
            entity: {
              ...(opts.payId ? { id: opts.payId } : {}),
              amount: opts.amountPaise,
              status: 'captured',
              notes: { entityType: opts.entityType, entityId: opts.entityId },
            },
          },
          payment_link: {
            entity: {
              id: opts.linkId,
              amount: opts.amountPaise,
              status: 'paid',
              reference_id: opts.entityType === 'invoice' ? `INV-${opts.entityId}` : `BK-${opts.entityId}`,
              notes: { entityType: opts.entityType, entityId: opts.entityId },
            },
          },
        },
      })

      for (const event of ['payment_link.paid', 'payment_link.partially_paid', 'payment.captured']) {
        const parsed = parseRazorpayWebhook(webhookPayload({
          event, linkId: linkWebhook, payId: payWebhook,
          entityType: 'invoice', entityId: invoiceId, amountPaise: 100000,
        }))
        assert.ok(parsed, `${event} is a money event`)
        assert.equal(parsed.paymentId, payWebhook)
        assert.equal(parsed.amountPaise, 100000)
      }
      assert.equal(parseRazorpayWebhook({ event: 'payment.failed', payload: {} }), null)

      const webhookInvoiceId = `${token}-webinv`
      const webhookInvoiceNumber = `${token}-WEB-INV`
      await db.insert(schema.salesInvoices).values({
        id: webhookInvoiceId,
        number: webhookInvoiceNumber,
        customer,
        subtotal: 1000,
        grandTotal: 1000,
        gst: 0,
        gstAmount: 0,
        discount: 0,
        paymentStatus: 'pending',
        status: 'issued',
        date: now,
        paymentLinkId: linkWebhook,
      })
      const webhookBody = webhookPayload({
        event: 'payment.captured', linkId: linkWebhook, payId: payWebhook,
        entityType: 'invoice', entityId: webhookInvoiceId, amountPaise: 100000,
      })

      // Operator disabled auto-reconcile: ACK 200 with skipped, no money write.
      await db.update(schema.settings).set({ autoReconcileRazorpay: false }).where(eq(schema.settings.id, 'app'))
      const gated = await handleRazorpayWebhook(webhookBody, 'tester')
      assert.equal(gated.ok, true)
      assert.equal(gated.skipped, true)
      assert.equal(gated.result, undefined)
      assert.equal(await paymentByGatewayId(payWebhook), undefined)

      // Toggle back on: the same payload now settles the invoice once.
      await db.update(schema.settings).set({ autoReconcileRazorpay: true }).where(eq(schema.settings.id, 'app'))
      const webhookResult = await handleRazorpayWebhook(webhookBody, 'tester')
      assert.equal(webhookResult.ok, true)
      assert.equal(webhookResult.result?.duplicate, false)
      assert.equal((await paymentByGatewayId(payWebhook))?.amount, 1000)
      const [webhookInvoiceAfter] = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.id, webhookInvoiceId))
      assert.equal(webhookInvoiceAfter.paymentStatus, 'paid')
      assert.equal(webhookInvoiceAfter.paymentId, payWebhook)
      const webhookReplay = await handleRazorpayWebhook(webhookBody, 'tester')
      assert.equal(webhookReplay.result?.duplicate, true)
      assert.equal((await db.select().from(schema.payments).where(eq(schema.payments.gatewayPaymentId, payWebhook))).length, 1)

      // plink_… link-id-only settlement (no pay_… in the webhook payload).
      const linkOnlyInvoiceId = `${token}-linkinv`
      await db.insert(schema.salesInvoices).values({
        id: linkOnlyInvoiceId,
        number: `${token}-LINK-INV`,
        customer,
        subtotal: 100,
        grandTotal: 100,
        gst: 0,
        gstAmount: 0,
        discount: 0,
        paymentStatus: 'pending',
        status: 'issued',
        date: now,
        paymentLinkId: linkOnly,
      })
      const linkOnlyResult = await reconcileRazorpayPayment({
        paymentLinkId: linkOnly,
        amountPaise: 2500,
        status: 'paid',
      }, { actor: 'tester' })
      assert.equal(linkOnlyResult.ok, true)
      assert.equal(linkOnlyResult.amount, 25)
      const linkOnlyPay = await paymentByRowId(`rzp-link_${linkOnly}`)
      assert.ok(linkOnlyPay)
      assert.equal(linkOnlyPay.gatewayPaymentId, null)
      assert.equal(await journalCount(`rzp-link_${linkOnly}`), 1)

      // ── Manual poll: paid, unpaid and upstream timeout ──────────────────
      const manualBookingId = `${token}-manualbook`
      await db.insert(schema.salesOrders).values({
        id: manualBookingId,
        internalId: `${token}-MB`,
        customer,
        value: 100,
        advancePaid: 0,
        payment: 'pending',
        fulfillment: 'pending',
        status: 'confirmed',
        date: now,
        isBooking: true,
        paymentLinkId: linkManual,
      })
      const manualPaid = await syncRazorpayPaymentLink(linkManual, 'tester', async () => ({
        id: linkManual,
        status: 'paid',
        amountPaise: 5000,
        payments: [{ id: payManual, amountPaise: 5000, status: 'captured' }],
      }))
      assert.equal(manualPaid.ok, true)
      assert.equal(manualPaid.paid, true)
      assert.equal(manualPaid.reconciled[0]?.ok, true)
      assert.equal((await paymentByGatewayId(payManual))?.amount, 50)
      const [manualBookingAfter] = await db.select().from(schema.salesOrders).where(eq(schema.salesOrders.id, manualBookingId))
      assert.equal(Number(manualBookingAfter.advancePaid), 50)

      const unpaid = await syncRazorpayPaymentLink(`pl_${token}unpaid`, 'tester', async () => ({
        id: `pl_${token}unpaid`,
        status: 'created',
        amountPaise: 5000,
        payments: [],
      }))
      assert.equal(unpaid.ok, true)
      assert.equal(unpaid.paid, false, 'a created link never claims money')
      assert.equal(unpaid.reconciled.length, 0)

      const timedOut = await syncRazorpayPaymentLink(`pl_${token}timeout`, 'tester', async () => {
        throw new FetchTimeoutError(15_000, 'Razorpay')
      })
      assert.equal(timedOut.ok, false)
      assert.equal(timedOut.timeout, true)
      assert.equal(timedOut.status, 'unknown')

      // The real fetch helper must use the shared 15s timeout guard.
      const timeouts: number[] = []
      const fetched = await fetchRazorpayPaymentLink(linkManual, (async (_url: Parameters<typeof fetch>[0], _init: RequestInit | undefined, timeoutMs: number) => {
        timeouts.push(timeoutMs)
        return new Response(JSON.stringify({
          id: linkManual,
          status: 'paid',
          amount: 5000,
          payments: [{ id: payManual, amount: 5000, status: 'captured' }],
        }), { status: 200 })
      }) as never)
      assert.equal(timeouts[0], 15_000)
      assert.equal(fetched?.payments[0]?.id, payManual)
      assert.equal(parseRazorpayLinkStatus({ id: linkManual, status: 'paid', amount: 5000 }, linkManual).amountPaise, 5000)

      // ── Settings surface: toggle persists, secret column never leaks ───
      await db.update(schema.settings).set({
        autoReconcileRazorpay: false,
        razorpayWebhookSecretEncrypted: 'encV1:not-a-real-secret',
      }).where(eq(schema.settings.id, 'app'))
      const { ENV_CONFIG_DEFS } = await import('./routes/envConfig')
      assert.equal(ENV_CONFIG_DEFS.find((d) => d.key === 'RAZORPAY_WEBHOOK_SECRET')?.secret, true)

      const express = (await import('express')).default
      const { dbRouter } = await import('./routes/db')
      await db.insert(schema.users).values({
        id: adminId,
        name: 'Razorpay Admin',
        email: `${token}-admin@test.local`,
        role: 'Super Admin',
        status: 'active',
      })
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => {
        ;(req as { userId?: string }).userId = req.header('x-test-user') ?? undefined
        next()
      })
      app.use('/db', dbRouter)
      const server = app.listen(0, '127.0.0.1')
      await new Promise<void>((resolve) => server.once('listening', () => resolve()))
      const port = Number((server.address() as { port: number }).port)
      const call = async (method: 'GET' | 'PUT', path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: {
            'x-test-user': adminId,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        return { status: res.status, body: (await res.json()) as Record<string, any> }
      }
      try {
        const getRes = await call('GET', '/db/settings')
        assert.equal(getRes.status, 200, JSON.stringify(getRes.body))
        assert.equal(getRes.body.autoReconcileRazorpay, false)
        assert.equal('razorpayWebhookSecretEncrypted' in getRes.body, false)

        const putRes = await call('PUT', '/db/settings', {
          ...getRes.body,
          razorpayWebhookSecretEncrypted: 'plain-secret',
          autoReconcileRazorpay: true,
        })
        assert.equal(putRes.status, 200, JSON.stringify(putRes.body))
        assert.equal('razorpayWebhookSecretEncrypted' in putRes.body, false)
        const [settingsAfter] = await db.select().from(schema.settings).where(eq(schema.settings.id, 'app'))
        assert.equal(settingsAfter.autoReconcileRazorpay, true, 'toggle round-trips')
        assert.equal(settingsAfter.razorpayWebhookSecretEncrypted, 'encV1:not-a-real-secret', 'generic settings write cannot overwrite the secret')
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    } finally {
      if (closeClient) await closeClient().catch(() => undefined)
      const cleanup = postgres(baseDbUrl, { max: 1 })
      try {
        await cleanup.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
      } finally {
        await cleanup.end({ timeout: 5 })
      }
    }
  },
)
