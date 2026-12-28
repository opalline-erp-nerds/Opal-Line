import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { Server } from 'node:http'

// Add/Edit Product persistence, end to end through the real routes:
//   1. POST /db/products stores every field the full-page form sends
//      (making charge, GST, cost, image URL, piece-rate flag, track inventory,
//      charge on tax, and the full setup JSON including fields the compact
//      dialog does not render).
//   2. PATCH /db/products/:id updates the visible fields and merges a partial
//      setup payload instead of resetting hidden setup fields.
//   3. Clearing an optional numeric field stores NULL, not 0.
//   4. PUT /db/products/:id/variants stores options, add-on prices, stock and
//      SKUs, and rolls the stock into the parent total.
//
// Same scratch-DB contract as inventoryLocations.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, and with DASHBOARD_TEST_CREATE=1 the file
// provisions the configured throwaway database itself. Never pointed at shop
// data.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'

let provisioning: Promise<void> | null = null
function ensureScratchReady(): Promise<void> {
  provisioning ??= (async () => {
    if (!shouldProvision) return
    const pool = (await import('postgres')).default
    const admin = pool(testUrl!.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), { max: 1 })
    try {
      const dbName = (testUrl as string).match(/\/([^/?]+)(?:[?#]|$)/)?.[1] as string
      const [present] = await admin.unsafe('select 1 from pg_database where datname = $1', [dbName])
      if (!present) await admin.unsafe(`create database "${dbName.replace(/"/g, '""')}"`)
    } finally {
      await admin.end({ timeout: 5 })
    }
    process.env.DATABASE_URL = testUrl
    const { bootstrapDatabase } = await import('../db/bootstrap')
    await bootstrapDatabase()
  })()
  return provisioning
}

interface HttpResult {
  status: number
  body: any
}

test(
  'Add/Edit Product fields persist, partial setup merges, and variants update stock',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    await ensureScratchReady()

    const express = (await import('express')).default
    const { eq, inArray } = await import('drizzle-orm')
    const { db, schema, getRawClient } = await import('../db/client')
    const { dbRouter } = await import('./db')
    assert.ok(db, 'test database client did not initialize')

    const marker = `addproduct${Date.now()}`
    const userId = `${marker}-admin`
    const createdIds: string[] = []
    let server: Server | null = null

    try {
      await db!.insert(schema.users).values({
        id: userId,
        name: 'Product Form Tester',
        email: `${marker}@test.local`,
        role: 'Super Admin',
        status: 'active',
      })

      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => {
        ;(req as { userId?: string }).userId = userId
        next()
      })
      app.use('/db', dbRouter)
      server = app.listen(0)
      const port = Number((server.address() as { port: number }).port)

      const req = (method: string, path: string, payload?: unknown): Promise<HttpResult> =>
        new Promise((resolve, reject) => {
          const data = payload === undefined ? null : JSON.stringify(payload)
          const request = http.request(
            {
              host: '127.0.0.1',
              port,
              path,
              method,
              agent: false,
              headers: data ? { 'Content-Type': 'application/json' } : {},
            },
            (res) => {
              let body = ''
              res.setEncoding('utf8')
              res.on('data', (chunk) => {
                body += chunk
              })
              res.on('end', () => {
                try {
                  resolve({ status: res.statusCode ?? 0, body: JSON.parse(body || '{}') })
                } catch {
                  resolve({ status: res.statusCode ?? 0, body: {} })
                }
              })
            },
          )
          request.on('error', reject)
          if (data) request.write(data)
          request.end()
        })

      const fullSetup = {
        subCategory: 'Test Rings',
        brandName: 'Opal Line',
        shortName: 'TR',
        localLanguage: 'Tamil',
        modelNo: 'M-101',
        purchaseBy: 'cost',
        mrpMargin: 20,
        mrp: 1400,
        salesMargin: 25,
        unitType: 'small',
        bigUnit: 'Box',
        middleUnit: 'Pack',
        smallUnit: 'Pcs',
        height: 10,
        width: 20,
        length: 30,
        billType: 'P',
        stockStatus: 'REGULAR',
        ecommEnabled: true,
        decimalRequired: 3,
        weighScaleIntegration: false,
        storageSection: 'A1',
      }

      // ── Create: every field the full-page form sends ────────────────────
      const created = await req('POST', '/db/products', {
        name: `${marker} Ring`,
        description: 'Handmade ring',
        category: 'Rings',
        collection: 'Silver Jewels',
        purity: 92.5,
        supplier: 'Test Supplier',
        netWeight: 2.5,
        grossWeight: 3.1,
        stoneWeight: 0.1,
        makingCharge: 25,
        gst: 3,
        silverRate: 75,
        sellingPrice: 1200,
        compareAtPrice: 1400,
        costPrice: 900,
        hsn: '7113',
        vendor: 'Opal Line',
        productType: 'Ring',
        tags: 'daily, gifting',
        trackInventory: true,
        chargeOnTax: true,
        pieceRateProduct: false,
        fixedPieceRate: null,
        image: 'https://example.com/ring-a.jpg',
        images: ['https://example.com/ring-a.jpg'],
        setup: fullSetup,
      })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const id = created.body.id as string
      createdIds.push(id)

      assert.equal(Number(created.body.makingCharge), 25)
      assert.equal(Number(created.body.gst), 3)
      assert.equal(Number(created.body.costPrice), 900)
      assert.equal(created.body.trackInventory, true)
      assert.equal(created.body.chargeOnTax, true)
      assert.equal(created.body.image, 'https://example.com/ring-a.jpg')
      assert.deepEqual(created.body.images, ['https://example.com/ring-a.jpg'])
      assert.equal(created.body.description, 'Handmade ring')
      assert.equal(created.body.productType, 'Ring')
      assert.equal(created.body.tags, 'daily, gifting')

      const [stored] = await db!.select().from(schema.products).where(eq(schema.products.id, id)).limit(1)
      assert.ok(stored)
      assert.equal(Number(stored.makingCharge), 25)
      assert.equal(stored.trackInventory, true)
      assert.equal(stored.chargeOnTax, true)
      assert.equal((stored.setup as any).localLanguage, 'Tamil')
      assert.equal((stored.setup as any).shortName, 'TR')
      assert.equal((stored.setup as any).modelNo, 'M-101')
      assert.equal((stored.setup as any).salesMargin, 25)
      assert.equal((stored.setup as any).mrpMargin, 20)
      assert.equal((stored.setup as any).storageSection, 'A1')

      // ── Edit: visible fields + partial setup keeps hidden setup ─────────
      const edited = await req('PATCH', `/db/products/${id}`, {
        makingCharge: 40,
        description: 'Updated description',
        trackInventory: false,
        chargeOnTax: false,
        image: 'https://example.com/ring-b.jpg',
        fixedPieceRate: 1100,
        setup: { brandName: 'Updated Brand' },
      })
      assert.equal(edited.status, 200, JSON.stringify(edited.body))
      assert.equal(Number(edited.body.makingCharge), 40)
      assert.equal(edited.body.description, 'Updated description')
      assert.equal(edited.body.trackInventory, false)
      assert.equal(edited.body.chargeOnTax, false)
      assert.equal(edited.body.image, 'https://example.com/ring-b.jpg')
      assert.equal(Number(edited.body.fixedPieceRate), 1100)
      assert.equal(edited.body.setup.brandName, 'Updated Brand')
      assert.equal(edited.body.setup.localLanguage, 'Tamil')
      assert.equal(edited.body.setup.shortName, 'TR')
      assert.equal(edited.body.setup.modelNo, 'M-101')
      assert.equal(edited.body.setup.mrp, 1400)
      assert.equal(edited.body.setup.salesMargin, 25)
      assert.equal(edited.body.setup.mrpMargin, 20)
      assert.equal(edited.body.setup.storageSection, 'A1')

      // ── Clearing an optional numeric field stores NULL ──────────────────
      const cleared = await req('PATCH', `/db/products/${id}`, { fixedPieceRate: null })
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
      assert.equal(cleared.body.fixedPieceRate, null)
      const [afterClear] = await db!.select().from(schema.products).where(eq(schema.products.id, id)).limit(1)
      assert.equal(afterClear.fixedPieceRate, null)

      // ── Options/variants + inventory ────────────────────────────────────
      const savedVariants = await req('PUT', `/db/products/${id}/variants`, {
        options: [{ name: 'Size', values: ['S', 'M'] }],
        variants: [
          { title: 'S', optionValues: ['S'], sku: `${marker}-S`, priceAdjustment: 0, stock: 3 },
          { title: 'M', optionValues: ['M'], sku: `${marker}-M`, priceAdjustment: 50, stock: 4 },
        ],
      })
      assert.equal(savedVariants.status, 200, JSON.stringify(savedVariants.body))
      assert.equal(savedVariants.body.stock, 7)
      assert.equal(savedVariants.body.variants.length, 2)

      const variantsRead = await req('GET', `/db/products/${id}/variants`)
      assert.equal(variantsRead.status, 200)
      assert.deepEqual(variantsRead.body.options, [{ name: 'Size', values: ['S', 'M'] }])
      const byTitle = new Map(variantsRead.body.variants.map((v: any) => [v.title, v]))
      assert.equal((byTitle.get('S') as any).sku, `${marker}-S`)
      assert.equal(Number((byTitle.get('S') as any).stock), 3)
      assert.equal(Number((byTitle.get('M') as any).priceAdjustment), 50)
      assert.equal(Number((byTitle.get('M') as any).stock), 4)

      const levels = await db!
        .select()
        .from(schema.stockLevels)
        .where(eq(schema.stockLevels.productId, id))
      assert.equal(levels.length, 2)
      assert.equal(
        levels.reduce((sum, row) => sum + Number(row.qty), 0),
        7,
        'variant stock is recorded per variant in the stock ledger',
      )
      assert.ok(levels.every((row) => row.variantId != null))
    } finally {
      if (createdIds.length > 0) {
        await db!.delete(schema.productVariants).where(inArray(schema.productVariants.productId, createdIds))
        await db!.delete(schema.stockLevels).where(inArray(schema.stockLevels.productId, createdIds))
        await db!.delete(schema.stockMovements).where(inArray(schema.stockMovements.productId, createdIds))
        await db!.delete(schema.productPriceHistory).where(inArray(schema.productPriceHistory.productId, createdIds))
        await db!.delete(schema.products).where(inArray(schema.products.id, createdIds))
      }
      await db!.delete(schema.users).where(eq(schema.users.id, userId))
      server?.close()
      await getRawClient()?.end({ timeout: 5 })
    }
  },
)
