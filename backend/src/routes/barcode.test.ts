import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { Server } from 'node:http'

// Automatic Code 128 barcode system, end to end through the real routes:
//   1. GET  /db/products/next-barcode mints a fresh valid proposal.
//   2. POST /db/products mints a permanent unique barcode when none is sent,
//      or claims the previewed barcode; a duplicate claim is rejected 409.
//   3. PATCH /db/products/:id never changes an existing barcode.
//   4. PUT /db/products/:id/variants gives every stock-tracked variant its own
//      unique barcode, preserving existing values on later saves.
//   5. GET /db/products/scan resolves a product barcode, a variant barcode and
//      a legacy SKU with the actual product/variant details.
//   6. GET /db/products/search finds a product by its barcode.
//
// Same scratch-DB contract as productFormPersistence.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, and with DASHBOARD_TEST_CREATE=1 the file
// provisions the configured throwaway database itself.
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
  'barcodes are generated, claimed, preserved on edit, minted per variant and scanned',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    await ensureScratchReady()

    const express = (await import('express')).default
    const { eq, inArray } = await import('drizzle-orm')
    const { db, schema, getRawClient } = await import('../db/client')
    const { dbRouter } = await import('./db')
    const { barcodeFormatError } = await import('../lib/barcode')
    assert.ok(db, 'test database client did not initialize')

    const marker = `barcode${Date.now()}`
    const userId = `${marker}-admin`
    const createdIds: string[] = []
    const extraUserIds: string[] = []
    let server: Server | null = null

    try {
      await db!.insert(schema.users).values({
        id: userId,
        name: 'Barcode Tester',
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

      // ── Proposal endpoint ───────────────────────────────────────────────
      const proposalA = await req('GET', '/db/products/next-barcode')
      assert.equal(proposalA.status, 200, JSON.stringify(proposalA.body))
      const previewed = proposalA.body.barcode as string
      assert.ok(previewed.startsWith('OL'), previewed)
      assert.equal(barcodeFormatError(previewed), null)
      const proposalB = await req('GET', '/db/products/next-barcode')
      assert.notEqual(proposalB.body.barcode, previewed, 'each proposal is fresh')

      // ── Create without a barcode: the server mints a permanent one ─────
      const autoCreated = await req('POST', '/db/products', {
        name: `${marker} Auto Ring`,
        category: 'Rings',
        collection: 'Silver Jewels',
        sellingPrice: 1000,
        stock: 5,
      })
      assert.equal(autoCreated.status, 201, JSON.stringify(autoCreated.body))
      createdIds.push(autoCreated.body.id)
      const generated = autoCreated.body.barcode as string
      assert.equal(barcodeFormatError(generated), null)
      assert.ok(generated.startsWith('OL'))
      const [autoRow] = await db!.select().from(schema.products).where(eq(schema.products.id, autoCreated.body.id)).limit(1)
      assert.equal(autoRow.barcode, generated, 'the barcode is saved permanently')

      // ── Create claiming the previewed barcode ───────────────────────────
      const claimed = await req('POST', '/db/products', {
        name: `${marker} Previewed Ring`,
        category: 'Rings',
        sellingPrice: 1500,
        barcode: previewed,
      })
      assert.equal(claimed.status, 201, JSON.stringify(claimed.body))
      createdIds.push(claimed.body.id)
      assert.equal(claimed.body.barcode, previewed)

      // ── Duplicate claim is rejected (409) and creates nothing ───────────
      const duplicate = await req('POST', '/db/products', {
        name: `${marker} Duplicate Ring`,
        category: 'Rings',
        sellingPrice: 900,
        barcode: previewed,
      })
      assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body))
      assert.match(String(duplicate.body.error), /barcode/i)

      // ── Invalid barcode format is rejected (400) ────────────────────────
      const badFormat = await req('POST', '/db/products', {
        name: `${marker} Bad Ring`,
        category: 'Rings',
        sellingPrice: 900,
        barcode: 'bad code!!',
      })
      assert.equal(badFormat.status, 400, JSON.stringify(badFormat.body))

      // ── Concurrent claims of the same previewed value: exactly one wins ─
      const racePreview = proposalB.body.barcode as string
      const [raceA, raceB] = await Promise.all([
        req('POST', '/db/products', {
          name: `${marker} Race A`,
          category: 'Rings',
          sellingPrice: 100,
          barcode: racePreview,
        }),
        req('POST', '/db/products', {
          name: `${marker} Race B`,
          category: 'Rings',
          sellingPrice: 100,
          barcode: racePreview,
        }),
      ])
      const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b)
      assert.deepEqual(raceStatuses, [201, 409], 'one request wins and the other is told the code was taken')
      for (const r of [raceA, raceB]) if (r.status === 201) createdIds.push(r.body.id)
      const raceRows = await db!.select().from(schema.products).where(eq(schema.products.barcode, racePreview))
      assert.equal(raceRows.length, 1, 'the database holds the barcode exactly once')

      // ── Edit never changes an existing barcode ──────────────────────────
      const edited = await req('PATCH', `/db/products/${claimed.body.id}`, {
        name: `${marker} Previewed Ring Renamed`,
        barcode: 'OLHACKED0001',
      })
      assert.equal(edited.status, 200, JSON.stringify(edited.body))
      assert.equal(edited.body.name, `${marker} Previewed Ring Renamed`)
      assert.equal(edited.body.barcode, previewed, 'PATCH ignores a client barcode change')

      // ── Variants: each stock-tracked variant gets its own barcode ───────
      const parentId = autoCreated.body.id as string
      const firstSave = await req('PUT', `/db/products/${parentId}/variants`, {
        options: [{ name: 'Size', values: ['S', 'M'] }],
        variants: [
          { title: 'S', optionValues: ['S'], sku: `${marker}-V-S`, priceAdjustment: 0, stock: 2 },
          { title: 'M', optionValues: ['M'], sku: `${marker}-V-M`, priceAdjustment: 50, stock: 3 },
        ],
      })
      assert.equal(firstSave.status, 200, JSON.stringify(firstSave.body))
      const readBack = await req('GET', `/db/products/${parentId}/variants`)
      const variants = readBack.body.variants as Array<{ id: string; title: string; sku: string; barcode: string | null }>
      assert.equal(variants.length, 2)
      const sVariant = variants.find((v) => v.title === 'S')!
      const mVariant = variants.find((v) => v.title === 'M')!
      for (const v of variants) {
        assert.equal(barcodeFormatError(v.barcode), null, `variant ${v.title} has a valid barcode`)
        assert.notEqual(v.barcode, generated, 'variant barcode is distinct from the parent barcode')
        assert.notEqual(v.barcode, previewed)
      }
      assert.notEqual(sVariant.barcode, mVariant.barcode, 'each variant has a separate unique barcode')

      // Re-saving keeps existing variant barcodes and fills a new one.
      const secondSave = await req('PUT', `/db/products/${parentId}/variants`, {
        options: [{ name: 'Size', values: ['S', 'M', 'L'] }],
        variants: [
          { id: sVariant.id, title: 'S', optionValues: ['S'], sku: `${marker}-V-S`, priceAdjustment: 0, stock: 2 },
          { id: mVariant.id, title: 'M', optionValues: ['M'], sku: `${marker}-V-M`, priceAdjustment: 50, stock: 3 },
          { title: 'L', optionValues: ['L'], sku: `${marker}-V-L`, priceAdjustment: 80, stock: 1 },
        ],
      })
      assert.equal(secondSave.status, 200, JSON.stringify(secondSave.body))
      const readBack2 = await req('GET', `/db/products/${parentId}/variants`)
      const variants2 = readBack2.body.variants as Array<{ id: string; title: string; barcode: string | null }>
      assert.equal(variants2.length, 3)
      assert.equal(variants2.find((v) => v.title === 'S')!.barcode, sVariant.barcode, 'existing variant barcode preserved')
      assert.equal(variants2.find((v) => v.title === 'M')!.barcode, mVariant.barcode, 'existing variant barcode preserved')
      const lBarcode = variants2.find((v) => v.title === 'L')!.barcode!
      assert.equal(barcodeFormatError(lBarcode), null)
      assert.ok(![sVariant.barcode, mVariant.barcode, generated, previewed].includes(lBarcode))

      // ── Scan: product barcode, variant barcode and legacy SKU ───────────
      const scanProduct = await req('GET', `/db/products/scan?code=${encodeURIComponent(generated)}`)
      assert.equal(scanProduct.status, 200, JSON.stringify(scanProduct.body))
      assert.equal(scanProduct.body.data.id, parentId)
      assert.equal(scanProduct.body.data.barcode, generated)
      assert.equal(scanProduct.body.data.variantId, null)
      assert.equal(Number(scanProduct.body.data.sellingPrice), 1000)
      assert.ok(Number(scanProduct.body.data.stock) > 0, 'the scan returns the current stock')

      const scanVariant = await req('GET', `/db/products/scan?code=${encodeURIComponent(lBarcode)}`)
      assert.equal(scanVariant.status, 200, JSON.stringify(scanVariant.body))
      assert.equal(scanVariant.body.data.id, parentId)
      assert.equal(scanVariant.body.data.variantTitle, 'L')
      assert.equal(scanVariant.body.data.variantBarcode, lBarcode)
      assert.equal(scanVariant.body.data.variantSku, `${marker}-V-L`)
      assert.equal(scanVariant.body.data.variantId, variants2.find((v) => v.title === 'L')!.id)

      const scanLegacySku = await req('GET', `/db/products/scan?code=${encodeURIComponent(`${marker}-V-M`)}`)
      assert.equal(scanLegacySku.status, 200, JSON.stringify(scanLegacySku.body))
      assert.equal(scanLegacySku.body.data.variantTitle, 'M')
      assert.equal(scanLegacySku.body.data.variantBarcode, mVariant.barcode)
      assert.equal(scanLegacySku.body.data.variantId, mVariant.id)

      // ── Search finds the product by barcode ─────────────────────────────
      const search = await req('GET', `/db/products/search?q=${encodeURIComponent(previewed)}`)
      assert.equal(search.status, 200, JSON.stringify(search.body))
      const found = (search.body.data ?? search.body) as Array<{ id: string; barcode?: string }>
      assert.ok(found.some((p) => p.id === claimed.body.id), 'products/search returns the product by barcode')
    } finally {
      if (createdIds.length > 0) {
        await db!.delete(schema.productVariants).where(inArray(schema.productVariants.productId, createdIds))
        await db!.delete(schema.stockLevels).where(inArray(schema.stockLevels.productId, createdIds))
        await db!.delete(schema.stockMovements).where(inArray(schema.stockMovements.productId, createdIds))
        await db!.delete(schema.productPriceHistory).where(inArray(schema.productPriceHistory.productId, createdIds))
        await db!.delete(schema.products).where(inArray(schema.products.id, createdIds))
      }
      await db!.delete(schema.users).where(inArray(schema.users.id, [userId, ...extraUserIds]))
      server?.close()
      await getRawClient()?.end({ timeout: 5 })
    }
  },
)
