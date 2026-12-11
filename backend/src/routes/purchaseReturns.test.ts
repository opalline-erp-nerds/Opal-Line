import test from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'

// Purchase-return stock moves with the RECEIVED transition only. Cancelling a
// return that never arrived must not remove stock, and repeating a cancel must
// not move it again.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()

test(
  'purchase return stock moves only when received, and only once per transition',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const express = (await import('express')).default
    const { db, schema, getRawClient } = await import('../db/client')
    const { dbRouter } = await import('./db')
    const { ensureDefaultAccounts, removeJournalEntry } = await import('../accounting/journal')
    const { eq, inArray, like } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultAccounts()

    const marker = `pret-stock-${Date.now()}`
    const userId = `${marker}-admin`
    const sku = `${marker}-SKU`
    const productId = `${marker}-prod`
    const supplier = `${marker} Supplier`
    const returnIds: string[] = []

    const stockOf = async () => {
      const [row] = await db!
        .select({ stock: schema.products.stock })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1)
      return Number(row?.stock ?? 0)
    }

    let server: Server | null = null
    try {
      await db.insert(schema.users).values({
        id: userId,
        name: `${marker} Administrator`,
        email: `${marker}@test.local`,
        role: 'Super Admin',
        status: 'active',
      } as any)
      await db.insert(schema.products).values({
        id: productId,
        name: `${marker} Ring`,
        sku,
        category: 'Tests',
        stock: 10,
        status: 'active',
      } as any)

      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => {
        ;(req as { userId?: string }).userId = userId
        next()
      })
      app.use(dbRouter)
      server = app.listen(0)
      const port = Number((server.address() as { port: number }).port)
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        return { status: res.status, body: (await res.json()) as any }
      }
      const createReturn = async (suffix: string, qty: number) => {
        const created = await call('POST', '/purchase-returns', {
          number: `${marker}-${suffix}`,
          supplier,
          status: 'pending',
          items: [{ product: 'Ring', sku, qty, weight: 1, rate: 100 }],
        })
        assert.equal(created.status, 201, JSON.stringify(created.body))
        returnIds.push(created.body.id)
        return created.body.id as string
      }

      // Never received → cancelling is paperwork only.
      const pendingId = await createReturn('A', 2)
      assert.equal(await stockOf(), 10)
      const cancelledPending = await call('PATCH', `/purchase-returns/${pendingId}`, { status: 'cancelled' })
      assert.equal(cancelledPending.status, 200, JSON.stringify(cancelledPending.body))
      assert.equal(await stockOf(), 10, 'a never-received return moves no stock when cancelled')

      // Received → stock leaves; cancelled → it comes back exactly once.
      const receivedId = await createReturn('B', 3)
      const received = await call('PATCH', `/purchase-returns/${receivedId}`, { status: 'received' })
      assert.equal(received.status, 200, JSON.stringify(received.body))
      assert.equal(await stockOf(), 7, 'receiving removes the returned units')
      const cancelledReceived = await call('PATCH', `/purchase-returns/${receivedId}`, { status: 'cancelled' })
      assert.equal(cancelledReceived.status, 200, JSON.stringify(cancelledReceived.body))
      assert.equal(await stockOf(), 10, 'cancelling a received return restores the units')
      const cancelledAgain = await call('PATCH', `/purchase-returns/${receivedId}`, { status: 'cancelled' })
      assert.equal(cancelledAgain.status, 200, JSON.stringify(cancelledAgain.body))
      assert.equal(await stockOf(), 10, 'repeating the cancel never moves stock again')
    } finally {
      for (const id of returnIds) {
        await removeJournalEntry('purchase-return', id, 'test').catch(() => undefined)
      }
      await db.delete(schema.stockMovements).where(like(schema.stockMovements.sku, `${marker}%`)).catch(() => undefined)
      await db.delete(schema.stockLevels).where(eq(schema.stockLevels.productId, productId)).catch(() => undefined)
      await db.delete(schema.purchaseReturns).where(inArray(schema.purchaseReturns.id, returnIds)).catch(() => undefined)
      await db.delete(schema.products).where(eq(schema.products.id, productId)).catch(() => undefined)
      await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => undefined)
      server?.close()
      try { await getRawClient()?.end({ timeout: 5 }) } catch {}
    }
  },
)
