import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { get as httpGet } from 'node:http'
import { inArray } from 'drizzle-orm'

// Customer 360 is keyed by the stable `customers.id`, not by the text stored
// on orders/invoices: Shopify-redacted rows have a blank name and two rows can
// share one. These integration tests pin blank/whitespace isolation, duplicate
// names and the 404 for an unknown id. Skipped unless
// DASHBOARD_TEST_DATABASE_URL points at a scratch database with the schema
// applied — never the app database.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const skip = testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set'

// The shared postgres client is torn down once for the whole file: ending it
// after each test would break the next test in the same module.
after(async () => {
  const { getRawClient } = await import('../db/client')
  await getRawClient()?.end({ timeout: 5 })
})

async function startApp(userId: string) {
  const express = (await import('express')).default
  const { dbRouter } = await import('./db')
  const app = express()
  app.use((req, _res, next) => {
    ;(req as { userId?: string }).userId = userId
    next()
  })
  app.use(dbRouter)
  const server = app.listen(0)
  const port = Number((server.address() as { port: number }).port)
  // node:http with agent:false rather than global fetch: on Windows the pooled
  // undici handles left by fetch can be closed twice by the test runner's
  // force-exit, aborting the process after all assertions pass.
  const get = (path: string) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = httpGet({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }))
      })
      req.on('error', reject)
    })
  const close = () => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
  return { get, close }
}

test(
  'customer summary resolves by customer id, including blank and duplicate names',
  { skip },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('../db/client')
    assert.ok(db, 'test database client did not initialize')

    const marker = `custsum-${Date.now()}`
    const userId = `${marker}-admin`
    const blankId = `${marker}-blank`
    const dupA = `${marker}-dup-a`
    const dupB = `${marker}-dup-b`
    const sharedName = `${marker}-Shared`
    const now = new Date().toISOString()
    const blankName = '   '
    const blankEmail = `${marker}@redacted.test`
    const blankPhone = '9000000000'
    const orderIds = [`${marker}-o-blank`, `${marker}-o-a`, `${marker}-o-b`]
    const invoiceId = `${marker}-inv`
    const invoiceNumber = `${marker}-INV`
    const paymentId = `${marker}-pay`

    const { get, close } = await startApp(userId)
    try {
      await db!.insert(schema.users).values({
        id: userId,
        name: 'Customer Summary Tester',
        email: `${marker}-tester@test.local`,
        role: 'Super Admin',
        status: 'active',
      })
      await db!.insert(schema.customers).values([
        { id: blankId, name: blankName, email: blankEmail, phone: blankPhone, status: 'active' },
        { id: dupA, name: sharedName, email: `${marker}-a@test.local`, status: 'active' },
        { id: dupB, name: sharedName, email: `${marker}-b@test.local`, status: 'active' },
      ])
      // A redacted name is not an identity. These rows are reachable only
      // through the customer's non-empty contact details.
      await db!.insert(schema.salesOrders).values([
        {
          id: orderIds[0]!, customer: blankName, customerEmail: blankEmail,
          customerPhone: blankPhone, value: 250, date: now, status: 'fulfilled',
        },
        { id: orderIds[1]!, customer: sharedName, value: 100, date: now, status: 'fulfilled' },
        { id: orderIds[2]!, customer: sharedName, value: 900, date: now, status: 'fulfilled' },
      ])
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId,
        number: invoiceNumber,
        customer: blankName,
        customerEmail: blankEmail,
        customerPhone: blankPhone,
        grandTotal: 300,
        paymentStatus: 'pending',
        status: 'issued',
        date: now,
      })
      await db!.insert(schema.payments).values({
        id: paymentId,
        invoice: invoiceNumber,
        customer: blankName,
        amount: 50,
        status: 'paid',
        method: 'UPI',
        date: now,
      })

      const blank = await get(`/customers/${blankId}/summary`)
      assert.equal(blank.status, 200, JSON.stringify(blank.body))
      assert.equal(blank.body.customer, blankName, 'the stored blank name is returned as-is')
      assert.equal(blank.body.totalOrders, 1)
      assert.equal(blank.body.lifetimeValue, 250)
      assert.equal(blank.body.invoices.length, 1)
      assert.equal(blank.body.payments.length, 1)
      assert.equal(blank.body.outstanding, 250, 'grand total minus the collected partial payment')

      // Same name, different ids: the id resolves the row, so both links open
      // reliably even though orders still store the shared name as text and
      // therefore aggregate into one summary.
      const second = await get(`/customers/${dupB}/summary`)
      assert.equal(second.status, 200)
      assert.equal(second.body.customer, sharedName)
      assert.equal(second.body.totalOrders, 2)
      assert.equal(second.body.lifetimeValue, 1000)

      const missing = await get(`/customers/${marker}-does-not-exist/summary`)
      assert.equal(missing.status, 404, 'an unknown id is a 404, not an empty 200')
      assert.equal(missing.body.error, 'Customer not found')
    } finally {
      await db!.delete(schema.payments).where(inArray(schema.payments.id, [paymentId])).catch(() => undefined)
      await db!.delete(schema.salesInvoices).where(inArray(schema.salesInvoices.id, [invoiceId])).catch(() => undefined)
      await db!.delete(schema.salesOrders).where(inArray(schema.salesOrders.id, orderIds)).catch(() => undefined)
      await db!.delete(schema.customers).where(inArray(schema.customers.id, [blankId, dupA, dupB])).catch(() => undefined)
      await db!.delete(schema.users).where(inArray(schema.users.id, [userId])).catch(() => undefined)
      await close()
    }
  },
)

test(
  'blank and whitespace-only customers never leak each other’s records',
  { skip },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('../db/client')
    assert.ok(db, 'test database client did not initialize')

    const marker = `custiso-${Date.now()}`
    const userId = `${marker}-admin`
    const now = new Date().toISOString()

    const cases = [
      { tag: 'empty', name: '', phoneBase: '71000' },
      { tag: 'spaces', name: '   ', phoneBase: '72000' },
    ] as const

    const customerIds: string[] = []
    const orderIds: string[] = []
    const invoiceIds: string[] = []
    const paymentIds: string[] = []
    const expectations: Array<{ id: string; orderId: string; invoiceId: string; paymentId: string; otherOrderId: string }> = []

    const { get, close } = await startApp(userId)
    try {
      await db!.insert(schema.users).values({
        id: userId,
        name: 'Customer Isolation Tester',
        email: `${marker}-tester@test.local`,
        role: 'Super Admin',
        status: 'active',
      })

      for (const item of cases) {
        const aId = `${marker}-${item.tag}-a`
        const bId = `${marker}-${item.tag}-b`
        const aEmail = `${marker}-${item.tag}-a@redacted.test`
        const bEmail = `${marker}-${item.tag}-b@redacted.test`
        const aPhone = `${item.phoneBase}1`
        const bPhone = `${item.phoneBase}2`
        const aShopify = `gid://shopify/Customer/${item.tag}-a`
        const bShopify = `gid://shopify/Customer/${item.tag}-b`
        const aOrder = `${marker}-${item.tag}-a-order`
        const bOrder = `${marker}-${item.tag}-b-order`
        const orphanOrder = `${marker}-${item.tag}-orphan-order`
        const aInvoiceId = `${marker}-${item.tag}-a-invoice`
        const bInvoiceId = `${marker}-${item.tag}-b-invoice`
        const orphanInvoiceId = `${marker}-${item.tag}-orphan-invoice`
        const aNumber = `${marker}-${item.tag}-A-INV`
        const bNumber = `${marker}-${item.tag}-B-INV`
        const orphanNumber = `${marker}-${item.tag}-ORPHAN-INV`
        const aPayment = `${marker}-${item.tag}-a-payment`
        const bPayment = `${marker}-${item.tag}-b-payment`
        const orphanPayment = `${marker}-${item.tag}-orphan-payment`

        customerIds.push(aId, bId)
        orderIds.push(aOrder, bOrder, orphanOrder)
        invoiceIds.push(aInvoiceId, bInvoiceId, orphanInvoiceId)
        paymentIds.push(aPayment, bPayment, orphanPayment)
        expectations.push({ id: aId, orderId: aOrder, invoiceId: aInvoiceId, paymentId: aPayment, otherOrderId: bOrder })

        await db!.insert(schema.customers).values([
          { id: aId, name: item.name, email: aEmail, phone: aPhone, shopifyId: aShopify, status: 'active' },
          { id: bId, name: item.name, email: bEmail, phone: bPhone, shopifyId: bShopify, status: 'active' },
        ])
        await db!.insert(schema.salesOrders).values([
          {
            id: aOrder, customer: item.name, customerShopifyId: aShopify,
            customerEmail: aEmail, customerPhone: aPhone, invoice: aNumber,
            value: 100, date: now, status: 'fulfilled',
          },
          {
            id: bOrder, customer: item.name, customerShopifyId: bShopify,
            customerEmail: bEmail, customerPhone: bPhone, invoice: bNumber,
            value: 200, date: now, status: 'fulfilled',
          },
          // No stable identifier: it must never be swept into either summary.
          { id: orphanOrder, customer: item.name, invoice: orphanNumber, value: 999, date: now, status: 'fulfilled' },
        ])
        await db!.insert(schema.salesInvoices).values([
          {
            id: aInvoiceId, number: aNumber, customer: item.name,
            customerEmail: aEmail, customerPhone: aPhone,
            grandTotal: 100, paymentStatus: 'pending', status: 'issued', date: now,
          },
          {
            id: bInvoiceId, number: bNumber, customer: item.name,
            customerEmail: bEmail, customerPhone: bPhone,
            grandTotal: 200, paymentStatus: 'pending', status: 'issued', date: now,
          },
          { id: orphanInvoiceId, number: orphanNumber, customer: item.name, grandTotal: 999, paymentStatus: 'pending', status: 'issued', date: now },
        ])
        await db!.insert(schema.payments).values([
          { id: aPayment, invoice: aNumber, customer: item.name, amount: 10, status: 'paid', method: 'UPI', date: now },
          { id: bPayment, invoice: bNumber, customer: item.name, amount: 20, status: 'paid', method: 'UPI', date: now },
          { id: orphanPayment, invoice: orphanNumber, customer: item.name, amount: 30, status: 'paid', method: 'UPI', date: now },
        ])
      }

      for (const expected of expectations) {
        const res = await get(`/customers/${expected.id}/summary`)
        assert.equal(res.status, 200, JSON.stringify(res.body))
        assert.deepEqual(res.body.orders.map((o: any) => o.id), [expected.orderId])
        assert.deepEqual(res.body.invoices.map((i: any) => i.id), [expected.invoiceId])
        assert.deepEqual(res.body.payments.map((p: any) => p.id), [expected.paymentId])
        assert.equal(res.body.totalOrders, 1)
        assert.equal(res.body.lifetimeValue, 100)
        assert.equal(res.body.outstanding, 90, 'only this customer’s invoice/payment are counted')
        const text = JSON.stringify(res.body)
        assert.ok(!text.includes(expected.otherOrderId), 'the other blank-name customer’s order leaked')
        assert.ok(!text.includes('orphan'), 'an unlinked blank-name row leaked')
      }

      // A blank/whitespace legacy name lookup must never resolve to an
      // arbitrary redacted customer.
      const blankKey = await get('/customers/%20%20%20/summary')
      assert.equal(blankKey.status, 404)
      assert.equal(blankKey.body.error, 'Customer not found')
    } finally {
      await db!.delete(schema.payments).where(inArray(schema.payments.id, paymentIds)).catch(() => undefined)
      await db!.delete(schema.salesInvoices).where(inArray(schema.salesInvoices.id, invoiceIds)).catch(() => undefined)
      await db!.delete(schema.salesOrders).where(inArray(schema.salesOrders.id, orderIds)).catch(() => undefined)
      await db!.delete(schema.customers).where(inArray(schema.customers.id, customerIds)).catch(() => undefined)
      await db!.delete(schema.users).where(inArray(schema.users.id, [userId])).catch(() => undefined)
      await close()
    }
  },
)
