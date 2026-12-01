import 'dotenv/config'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { and, eq, inArray } from 'drizzle-orm'

/*
 * Batch 3 route-level regressions: stock parity, variant ownership and the
 * negative purchase-return guard. These use a SCRATCH database supplied via
 * DASHBOARD_TEST_DATABASE_URL — never the app database — and the real Express
 * router so the tests pin the HTTP behaviour operators actually see.
 */
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
process.env.OPAL_DISABLE_SHOPIFY_PUSH = '1'
process.env.LOYALTY_ENABLED = 'false'

const opts = testUrl ? {} : { skip: 'DASHBOARD_TEST_DATABASE_URL is not set' }

async function startRouter(userId: string): Promise<{
  server: Server
  request: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>
}> {
  const express = (await import('express')).default
  const { dbRouter } = await import('./routes/db')
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as { userId?: string }).userId = userId
    next()
  })
  app.use(dbRouter)
  const server = app.listen(0)
  const port = Number((server.address() as { port: number }).port)
  return {
    server,
    request: async (method, path, body) => {
      const init: RequestInit = { method, headers: { 'Content-Type': 'application/json' } }
      if (method !== 'GET' && body !== undefined) init.body = JSON.stringify(body)
      const res = await fetch(`http://127.0.0.1:${port}${path}`, init)
      return { status: res.status, body: (await res.json()) as any }
    },
  }
}

async function seedUser(db: any, schema: any, id: string): Promise<void> {
  await db.insert(schema.users).values({
    id,
    name: 'Batch 3 Tester',
    email: `${id}@test.local`,
    role: 'Super Admin',
    status: 'active',
  })
}

test(
  'stock count adopts the pre-ledger balance and rejects a foreign variant before any movement',
  opts,
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('./db/client')
    const { ensureDefaultLocation, levelAt } = await import('./stock')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultLocation()

    const marker = `b3count-${Date.now()}`
    const userId = `${marker}-user`
    const productId = `${marker}-p`
    const foreignProductId = `${marker}-foreign`
    const sku = `${marker}-SKU`
    const foreignSku = `${marker}-FOREIGN`
    const variantId = `${marker}-v`
    const foreignVariantId = `${marker}-fv`
    let server: Server | null = null

    try {
      await seedUser(db, schema, userId)
      await db!.insert(schema.products).values([
        { id: productId, name: 'Counted Product', sku, category: 'Tests', stock: 11 },
        { id: foreignProductId, name: 'Foreign Product', sku: foreignSku, category: 'Tests', stock: 2 },
      ])
      await db!.insert(schema.productVariants).values([
        { id: variantId, productId, title: 'Red', optionValues: ['Red'], sku: `${marker}-RED`, stock: 11 },
        { id: foreignVariantId, productId: foreignProductId, title: 'Blue', optionValues: ['Blue'], sku: `${marker}-BLUE`, stock: 2 },
      ])

      const { server: running, request } = await startRouter(userId)
      server = running

      // A never-ledgered product's products.stock IS its default-store balance.
      // Counting it at the same number must be a no-op: raw levelAt would see 0
      // and post a phantom +11, doubling the opening stock.
      const adopted = await request('POST', '/inventory/stock-count', {
        counts: [{ id: productId, counted: 11 }],
        mode: 'set',
      })
      assert.equal(adopted.status, 200, JSON.stringify(adopted.body))
      assert.equal(adopted.body.ok, true)
      const [unchanged] = await db!
        .select({ stock: schema.products.stock })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
      assert.equal(Number(unchanged?.stock), 11, 'the adopted count does not double the opening balance')
      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT'), 0, 'no ledger row was invented by the no-op count')
      assert.equal(
        (await db!.select({ id: schema.stockMovements.id }).from(schema.stockMovements)
          .where(eq(schema.stockMovements.productId, productId))).length,
        0,
        'a correct pre-ledger count posts no movement',
      )

      // A variant embedded in a DIFFERENT product must be rejected for the whole
      // payload, before any count in that payload touches stock.
      const foreign = await request('POST', '/inventory/stock-count', {
        counts: [
          { id: productId, counted: 9 },
          { id: productId, counted: 1, variantId: foreignVariantId },
        ],
        mode: 'set',
      })
      assert.equal(foreign.status, 400, 'a foreign variant is a whole-payload 400')
      assert.match(String(foreign.body.error), /does not belong to this product/)
      assert.equal(
        (await db!.select({ id: schema.stockMovements.id }).from(schema.stockMovements)
          .where(inArray(schema.stockMovements.productId, [productId, foreignProductId]))).length,
        0,
        'the valid row in the rejected payload did not post either',
      )
      const [foreignProduct] = await db!
        .select({ stock: schema.products.stock })
        .from(schema.products)
        .where(eq(schema.products.id, foreignProductId))
      assert.equal(Number(foreignProduct?.stock), 2, 'the foreign product is untouched')
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
      await db!.delete(schema.stockMovements).where(inArray(schema.stockMovements.productId, [productId, foreignProductId])).catch(() => undefined)
      await db!.delete(schema.stockLevels).where(inArray(schema.stockLevels.productId, [productId, foreignProductId])).catch(() => undefined)
      await db!.delete(schema.productVariants).where(inArray(schema.productVariants.id, [variantId, foreignVariantId])).catch(() => undefined)
      await db!.delete(schema.products).where(inArray(schema.products.id, [productId, foreignProductId])).catch(() => undefined)
      await db!.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => undefined)
    }
  },
)

test(
  'transfer creation and dispatch can move a never-ledgered opening balance',
  opts,
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('./db/client')
    const { ensureDefaultLocation, levelAt } = await import('./stock')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultLocation()

    const marker = `b3trf-${Date.now()}`
    const userId = `${marker}-user`
    const productId = `${marker}-p`
    const variantId = `${marker}-v`
    const sku = `${marker}-SKU`
    const branchId = `${marker}-branch`
    let server: Server | null = null
    let transferId = ''

    try {
      await seedUser(db, schema, userId)
      await db!.insert(schema.products).values({
        id: productId, name: 'Transfer Product', sku, category: 'Tests', stock: 7,
      })
      await db!.insert(schema.productVariants).values({
        id: variantId, productId, title: 'Red', optionValues: ['Red'], sku: `${marker}-RED`, stock: 7,
      })
      await db!.insert(schema.inventoryLocations).values({
        id: branchId, name: `${marker} Branch`, type: 'store',
      })

      const { server: running, request } = await startRouter(userId)
      server = running

      const created = await request('POST', '/inventory/transfers', {
        sku, qty: 3, from: 'LOC-DEFAULT', to: branchId,
      })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      transferId = String(created.body.id)
      assert.equal(created.body.variantId, variantId)

      const dispatched = await request('POST', `/inventory/transfers/${transferId}/dispatch`, {})
      assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body))
      assert.equal(dispatched.body.status, 'in-transit')

      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT', variantId), 4, 'the adopted source balance paid for the transfer')
      assert.equal(await levelAt(db!, productId, branchId, variantId), 0, 'goods in transit are not at the destination yet')
      const [product] = await db!.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.id, productId))
      assert.equal(Number(product?.stock), 4, 'the parent rollup follows the source deduction')
      const [movement] = await db!.select()
        .from(schema.stockMovements)
        .where(and(eq(schema.stockMovements.productId, productId), eq(schema.stockMovements.type, 'transfer_out')))
      assert.ok(movement, 'the transfer writes a ledger movement')
      assert.equal(movement.variantId, variantId)
      assert.equal(Number(movement.qty), -3)
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
      if (transferId) await db!.delete(schema.stockTransfers).where(eq(schema.stockTransfers.id, transferId)).catch(() => undefined)
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.productId, productId)).catch(() => undefined)
      await db!.delete(schema.stockLevels).where(eq(schema.stockLevels.productId, productId)).catch(() => undefined)
      await db!.delete(schema.productVariants).where(eq(schema.productVariants.id, variantId)).catch(() => undefined)
      await db!.delete(schema.products).where(eq(schema.products.id, productId)).catch(() => undefined)
      await db!.delete(schema.inventoryLocations).where(eq(schema.inventoryLocations.id, branchId)).catch(() => undefined)
      await db!.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => undefined)
    }
  },
)

test(
  'product stock editor measures the adopted variant share, not the stale mirror',
  opts,
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('./db/client')
    const { ensureDefaultLocation, levelAt } = await import('./stock')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultLocation()

    const marker = `b3editor-${Date.now()}`
    const userId = `${marker}-user`
    const productId = `${marker}-p`
    const redId = `${marker}-red`
    const whiteId = `${marker}-white`
    const sku = `${marker}-SKU`
    let server: Server | null = null

    try {
      await seedUser(db, schema, userId)
      await db!.insert(schema.products).values({
        id: productId, name: 'Editor Product', sku, category: 'Tests', stock: 10,
      })
      // The mirrors add up to 5, not to the real opening balance of 10. The
      // canonical adoption splits 10 between them as 4 and 6; reading the
      // mirrors directly would make the editor think Red held only 2.
      await db!.insert(schema.productVariants).values([
        { id: redId, productId, title: 'Red', optionValues: ['Red'], sku: `${marker}-RED`, stock: 2 },
        { id: whiteId, productId, title: 'White', optionValues: ['White'], sku: `${marker}-WHITE`, stock: 3 },
      ])

      const { server: running, request } = await startRouter(userId)
      server = running

      const noop = await request('PATCH', `/products/${productId}/stock`, { stock: 4, variantId: redId })
      assert.equal(noop.status, 200, JSON.stringify(noop.body))
      assert.equal(noop.body.previous, 4, 'the baseline is the adopted share (4), not the stale mirror (2)')
      assert.equal(noop.body.changed, false)
      assert.equal(
        (await db!.select({ id: schema.stockMovements.id }).from(schema.stockMovements)
          .where(eq(schema.stockMovements.productId, productId))).length,
        0,
        'an already-correct count posts nothing',
      )

      const changed = await request('PATCH', `/products/${productId}/stock`, { stock: 5, variantId: redId })
      assert.equal(changed.status, 200, JSON.stringify(changed.body))
      assert.equal(changed.body.previous, 4)
      assert.equal(changed.body.changed, true)
      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT', redId), 5)
      // The first real movement materialises the CANONICAL adopted split (4/6),
      // not the stale mirrors (2/3). White receiving 6 here is the parity fix:
      // the editor measured it the same way the movement will book it.
      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT', whiteId), 6, 'the sibling takes its canonical adopted share')
      const [product] = await db!.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.id, productId))
      assert.equal(Number(product?.stock), 11, 'opening 10 + the single-unit correction')
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.productId, productId)).catch(() => undefined)
      await db!.delete(schema.stockLevels).where(eq(schema.stockLevels.productId, productId)).catch(() => undefined)
      await db!.delete(schema.productVariants).where(inArray(schema.productVariants.id, [redId, whiteId])).catch(() => undefined)
      await db!.delete(schema.products).where(eq(schema.products.id, productId)).catch(() => undefined)
      await db!.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => undefined)
    }
  },
)

test(
  'a purchase return larger than the variant bucket is rejected with 409',
  opts,
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema } = await import('./db/client')
    const { applyStockMovement, ensureDefaultLocation, levelAt } = await import('./stock')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultLocation()

    const marker = `b3pr-${Date.now()}`
    const userId = `${marker}-user`
    const productId = `${marker}-p`
    const variantId = `${marker}-v`
    const sku = `${marker}-SKU`
    const number = `${marker}-PR`
    let server: Server | null = null

    try {
      await seedUser(db, schema, userId)
      await db!.insert(schema.products).values({
        id: productId, name: 'Return Product', sku, category: 'Tests', stock: 0,
      })
      await db!.insert(schema.productVariants).values({
        id: variantId, productId, title: 'Red', optionValues: ['Red'], sku: `${marker}-RED`, stock: 0,
      })
      await applyStockMovement({ sku, variantId, qty: 2, type: 'opening' })

      const { server: running, request } = await startRouter(userId)
      server = running

      const blocked = await request('POST', '/purchase-returns', {
        number,
        supplier: 'Batch 3 Supplier',
        status: 'received',
        items: [{ product: 'Return Product', sku, productId, variantId, qty: 3, weight: 0, rate: 0, amount: 300 }],
      })
      assert.equal(blocked.status, 409, JSON.stringify(blocked.body))
      assert.equal(blocked.body.code, 'INSUFFICIENT_STOCK')
      assert.equal(blocked.body.products[0].available, 2)
      assert.equal(blocked.body.products[0].requested, 3)
      assert.equal(blocked.body.products[0].variantId, variantId)

      const [saved] = await db!.select({ id: schema.purchaseReturns.id }).from(schema.purchaseReturns).where(eq(schema.purchaseReturns.number, number))
      assert.equal(saved, undefined, 'a rejected return rolls back its header')
      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT', variantId), 2, 'no stock left the shelf')
      assert.equal(
        (await db!.select({ id: schema.stockMovements.id }).from(schema.stockMovements)
          .where(and(eq(schema.stockMovements.productId, productId), eq(schema.stockMovements.type, 'purchase_return_out')))).length,
        0,
        'no purchase_return_out movement survives the rollback',
      )
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
      const [returnRow] = await db!.select({ id: schema.purchaseReturns.id }).from(schema.purchaseReturns).where(eq(schema.purchaseReturns.number, number))
      if (returnRow) {
        await db!.delete(schema.purchaseReturnItems).where(eq(schema.purchaseReturnItems.returnId, returnRow.id)).catch(() => undefined)
        await db!.delete(schema.purchaseReturns).where(eq(schema.purchaseReturns.id, returnRow.id)).catch(() => undefined)
      }
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.productId, productId)).catch(() => undefined)
      await db!.delete(schema.stockLevels).where(eq(schema.stockLevels.productId, productId)).catch(() => undefined)
      await db!.delete(schema.productVariants).where(eq(schema.productVariants.id, variantId)).catch(() => undefined)
      await db!.delete(schema.products).where(eq(schema.products.id, productId)).catch(() => undefined)
      await db!.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => undefined)
    }
  },
)
