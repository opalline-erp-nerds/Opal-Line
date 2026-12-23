import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import test from 'node:test'

// Stock-anomaly attribution must reach Shopify (P1-10), and
// OPAL_DISABLE_SHOPIFY_PUSH=1 must stop the QUEUED path too (P2-8) — the
// immediate pushes honoured it, but the durable worker ignored it.
//
// Same scratch-DB contract as shopifyStatus.test.ts: skipped without
// DASHBOARD_TEST_DATABASE_URL, with DASHBOARD_TEST_CREATE=1 provisioning the
// throwaway database.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim() ?? ''
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'

async function ready(): Promise<void> {
  process.env.DATABASE_URL = testUrl
  process.env.SHOPIFY_STORE_URL = 'https://mock-stock-gating.myshopify.com'
  process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_mock_stock_gating'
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

/** node:http with `agent: false`: no keep-alive pool to tear down on Windows. */
function postJson(port: number, path: string, body: unknown, userId: string): Promise<{ status: number; body: any }> {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-test-user': userId },
      },
      (res) => {
        let raw = ''
        res.on('data', (chunk) => { raw += String(chunk) })
        res.on('end', () => {
          let parsed: unknown = null
          try { parsed = JSON.parse(raw) } catch { parsed = raw }
          resolve({ status: res.statusCode ?? 0, body: parsed })
        })
      },
    )
    request.on('error', reject)
    request.end(payload)
  })
}

test(
  'attribution queues an inventory push, and the disable flag stops the queued path',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('./db/client')
    assert.ok(db, 'scratch database must be connected')
    const { eq } = await import('drizzle-orm')
    const {
      enqueueShopifyJob,
      isShopifyPushDisabled,
      runOutboundShopifyJobs,
    } = await import('./shopifyOutbound')

    const marker = `attr-${Date.now()}`
    const productId = `${marker}-product`
    const variantId = `${marker}-variant`
    const locationId = 'LOC-DEFAULT'
    const userId = `${marker}-admin`

    const previousFlag = process.env.OPAL_DISABLE_SHOPIFY_PUSH
    let server: import('node:http').Server | null = null

    try {
      await db.insert(s.users).values({
        id: userId,
        name: 'Stock Gating Admin',
        email: `${marker}@test.local`,
        username: marker,
        passwordHash: 'x',
        role: 'Super Admin',
        status: 'active',
      })
      await db.insert(s.products).values({
        id: productId,
        name: 'Attribution Fixture',
        sku: marker.toUpperCase(),
        category: 'Rings',
        collection: 'Rings',
        gst: 3,
        stock: 4,
        shopifyId: '900111222',
        shopifyStatus: 'synced',
        status: 'active',
        trackInventory: true,
        chargeOnTax: true,
        sellingPrice: 618,
        createdAt: '2026-12-01',
      })
      await db.insert(s.productVariants).values({
        id: variantId,
        productId,
        title: 'S',
        optionValues: ['S'],
        sku: `${marker.toUpperCase()}-S`,
        sellingPrice: 618,
        stock: 4,
        status: 'active',
      })
      // The anomaly: an unattributed product-level balance at the location.
      await db.insert(s.stockLevels).values({ productId, variantId: null, locationId, qty: 4 })

      // ── 1. The attribution re-key queues an inventory push ──────────────
      const express = (await import('express')).default
      const { dbRouter } = await import('./routes/db')
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => {
        ;(req as { userId?: string }).userId = userId
        next()
      })
      app.use(dbRouter)
      server = app.listen(0, '127.0.0.1')
      await new Promise<void>((resolve, reject) => {
        server!.once('listening', () => resolve())
        server!.once('error', reject)
      })
      const port = Number((server.address() as AddressInfo).port)

      const response = await postJson(
        port,
        '/inventory/stock-anomalies/attribute',
        { productId, locationId, variantId, confirm: true },
        userId,
      )
      assert.equal(response.status, 200, `attribution succeeded: ${JSON.stringify(response.body)}`)
      assert.equal(response.body.ok, true)
      assert.equal(response.body.shopifyQueued, true, 'the push intent was queued with the re-key')

      const [level] = await db
        .select()
        .from(s.stockLevels)
        .where(eq(s.stockLevels.productId, productId))
      assert.equal(level?.variantId, variantId, 'the balance now belongs to the variant')

      const jobs = await db
        .select()
        .from(s.shopifySyncJobs)
        .where(eq(s.shopifySyncJobs.productId, productId))
      assert.equal(jobs.length, 1, 'exactly one inventory job was queued')
      assert.equal(jobs[0]!.kind, 'inventory')
      assert.equal(jobs[0]!.status, 'pending')

      // ── 2. OPAL_DISABLE_SHOPIFY_PUSH stops enqueueing and the worker ─────
      process.env.OPAL_DISABLE_SHOPIFY_PUSH = '1'
      assert.equal(isShopifyPushDisabled(), true)

      // A second enqueue (e.g. a later edit) must not queue while disabled.
      const queued = await enqueueShopifyJob({ kind: 'price', productId, reason: 'test while disabled' })
      assert.equal(queued, false, 'no new job is created while pushes are disabled')

      // The worker must not drain what is already queued either.
      const tick = await runOutboundShopifyJobs()
      assert.equal(tick.processed, 0, 'the disabled worker processes nothing')
      const [stillPending] = await db
        .select()
        .from(s.shopifySyncJobs)
        .where(eq(s.shopifySyncJobs.id, jobs[0]!.id))
      assert.equal(stillPending?.status, 'pending', 'the job waits instead of being attempted or failed')

      // Re-enabling restores normal operation (the job is eligible again).
      delete process.env.OPAL_DISABLE_SHOPIFY_PUSH
      assert.equal(isShopifyPushDisabled(), false)
      assert.equal(
        await enqueueShopifyJob({ kind: 'inventory', productId, reason: 're-enabled' }),
        true,
        'enqueueing works again once the flag is lifted',
      )
    } finally {
      if (previousFlag === undefined) delete process.env.OPAL_DISABLE_SHOPIFY_PUSH
      else process.env.OPAL_DISABLE_SHOPIFY_PUSH = previousFlag
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()))
      }
      await db.delete(s.shopifySyncJobs).where(eq(s.shopifySyncJobs.productId, productId)).catch(() => undefined)
      await db.delete(s.stockLevels).where(eq(s.stockLevels.productId, productId)).catch(() => undefined)
      await db.delete(s.productVariants).where(eq(s.productVariants.productId, productId)).catch(() => undefined)
      await db.delete(s.products).where(eq(s.products.id, productId)).catch(() => undefined)
      await db.delete(s.users).where(eq(s.users.id, userId)).catch(() => undefined)
    }
  },
)
