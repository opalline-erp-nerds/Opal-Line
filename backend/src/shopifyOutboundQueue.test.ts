import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { eq, inArray } from 'drizzle-orm'

type ScratchDb = NonNullable<(typeof import('./db/client'))['db']>
type ScratchSchema = (typeof import('./db/client'))['schema']

// Shopify Batch 5 — the dashboard's red "N failed" chip had no inspector
// behind it: the count was visible, the reason and a way to re-run the job
// were not. These pin the read/retry API and the RBAC that guards it.
//
// Scratch-DB contract (same as stockTransfers.test.ts): skipped without
// DASHBOARD_TEST_DATABASE_URL, and with DASHBOARD_TEST_CREATE=1 this file
// provisions the throwaway database itself. `opal_line` is never touched.

const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'
if (testUrl) process.env.DATABASE_URL = testUrl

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
    const { bootstrapDatabase } = await import('./db/bootstrap')
    await bootstrapDatabase()
  })()
  return provisioning
}

const skip = testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set'

/** Insert one queue row directly (enqueueShopifyJob needs a configured store). */
async function seedJob(
  db: ScratchDb,
  schema: ScratchSchema,
  job: { id: string; kind: string; productId: string; status: string; attempts: number; lastError?: string | null },
): Promise<void> {
  const at = new Date().toISOString()
  await db.insert(schema.shopifySyncJobs).values({
    id: job.id,
    idempotencyKey: `${job.kind}:${job.productId}`,
    kind: job.kind,
    productId: job.productId,
    status: job.status,
    attempts: job.attempts,
    nextAttemptAt: job.status === 'failed' ? null : at,
    lastError: job.lastError ?? null,
    createdAt: at,
    updatedAt: at,
  })
}

test(
  'listOutboundQueueJobs returns failed + pending jobs with their SKU and error',
  { skip },
  async () => {
    await ensureScratchReady()
    const { db, schema } = await import('./db/client')
    const { listOutboundQueueJobs } = await import('./shopifyOutbound')
    assert.ok(db, 'scratch database client did not initialize')

    const marker = `batch5-queue-${Date.now()}`
    const productId = `${marker}-product`
    const failedId = `${marker}-failed`
    const pendingId = `${marker}-pending`
    const doneId = `${marker}-done`

    await db.insert(schema.products).values({ id: productId, name: 'Queue Probe', sku: `${marker}-SKU`, category: 'Tests' })
    await seedJob(db, schema, {
      id: doneId,
      kind: 'product',
      productId,
      status: 'done',
      attempts: 1,
    })
    await seedJob(db, schema, {
      id: pendingId,
      kind: 'inventory',
      productId,
      status: 'pending',
      attempts: 0,
    })
    await seedJob(db, schema, {
      id: failedId,
      kind: 'price',
      productId,
      status: 'failed',
      attempts: 6,
      lastError: 'Shopify API error 403: missing required scopes',
    })

    try {
      const jobs = await listOutboundQueueJobs()
      const mine = jobs.filter((j) => j.id.startsWith(marker))
      const ids = mine.map((j) => j.id)

      assert.ok(ids.includes(failedId), 'failed jobs are listed')
      assert.ok(ids.includes(pendingId), 'pending jobs are listed')
      assert.ok(!ids.includes(doneId), 'completed jobs are not clutter in the inspector')

      const failed = mine.find((j) => j.id === failedId)!
      assert.equal(failed.kind, 'price')
      assert.equal(failed.productId, productId)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.attempts, 6)
      assert.equal(failed.lastError, 'Shopify API error 403: missing required scopes', 'the reason reaches the UI')
      assert.equal(failed.productSku, `${marker}-SKU`, 'the target product is named, not just its id')
      assert.ok(failed.updatedAt, 'the row carries when it last changed')

      const filtered = await listOutboundQueueJobs({ statuses: ['failed'] })
      assert.ok(filtered.every((j) => j.status === 'failed'), 'the status filter is honoured')
      assert.ok(filtered.some((j) => j.id === failedId))

      const bounded = await listOutboundQueueJobs({ limit: 1 })
      assert.equal(bounded.length, 1, 'the read is bounded, never a full-table dump')
    } finally {
      await db.delete(schema.shopifySyncJobs).where(inArray(schema.shopifySyncJobs.id, [failedId, pendingId, doneId]))
      await db.delete(schema.products).where(eq(schema.products.id, productId))
    }
  },
)

test(
  'retryOutboundQueueJob re-arms a failed job and refuses anything else',
  { skip },
  async () => {
    await ensureScratchReady()
    const { db, schema } = await import('./db/client')
    const { retryOutboundQueueJob } = await import('./shopifyOutbound')
    assert.ok(db, 'scratch database client did not initialize')

    const marker = `batch5-retry-${Date.now()}`
    const failedId = `${marker}-failed`
    const doneId = `${marker}-done`
    const at = new Date().toISOString()
    await db.insert(schema.shopifySyncJobs).values([
      {
        id: failedId,
        idempotencyKey: `price:${failedId}`,
        kind: 'price',
        productId: failedId,
        status: 'failed',
        attempts: 6,
        nextAttemptAt: null,
        lastError: 'Shopify API error 429: throttled',
        createdAt: at,
        updatedAt: at,
      },
      {
        id: doneId,
        idempotencyKey: `product:${doneId}`,
        kind: 'product',
        productId: doneId,
        status: 'done',
        attempts: 1,
        nextAttemptAt: null,
        lastError: null,
        createdAt: at,
        updatedAt: at,
      },
    ])

    try {
      const retried = await retryOutboundQueueJob(failedId)
      assert.ok(retried, 'the job came back')
      assert.equal(retried.status, 'pending', 'a failed row is never picked up again on its own')
      assert.equal(retried.attempts, 0, 'the backoff budget starts over')
      assert.ok(retried.nextAttemptAt, 'and the worker will see it on the next tick')
      assert.equal(retried.lastError, 'Shopify API error 429: throttled', 'the cause stays visible until the retry overwrites it')

      const again = await retryOutboundQueueJob(failedId)
      assert.equal(again, null, 'only a FAILED job can be retried — this one is pending now')

      assert.equal(await retryOutboundQueueJob(doneId), null, 'a completed job is not re-runnable')
      assert.equal(await retryOutboundQueueJob('does-not-exist'), null, 'an unknown id is a 404, not a crash')
      assert.equal(await retryOutboundQueueJob('  '), null, 'a blank id is refused')
    } finally {
      await db.delete(schema.shopifySyncJobs).where(inArray(schema.shopifySyncJobs.id, [failedId, doneId]))
    }
  },
)

test(
  'dismissOutboundQueueJob deletes a failed job and refuses everything else',
  { skip },
  async () => {
    await ensureScratchReady()
    const { db, schema } = await import('./db/client')
    const { dismissOutboundQueueJob } = await import('./shopifyOutbound')
    assert.ok(db, 'scratch database client did not initialize')

    const marker = `batch5-dismiss-${Date.now()}`
    const failedId = `${marker}-failed`
    const pendingId = `${marker}-pending`
    const doneId = `${marker}-done`
    const at = new Date().toISOString()
    await db.insert(schema.shopifySyncJobs).values([
      {
        id: failedId,
        idempotencyKey: `price:${failedId}`,
        kind: 'price',
        productId: failedId,
        status: 'failed',
        attempts: 6,
        nextAttemptAt: null,
        lastError: 'Shopify API error 422: {"errors":{"taxable":["cannot be applied to gift cards"]}}',
        createdAt: at,
        updatedAt: at,
      },
      {
        id: pendingId,
        idempotencyKey: `inventory:${pendingId}`,
        kind: 'inventory',
        productId: pendingId,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: at,
        lastError: null,
        createdAt: at,
        updatedAt: at,
      },
      {
        id: doneId,
        idempotencyKey: `product:${doneId}`,
        kind: 'product',
        productId: doneId,
        status: 'done',
        attempts: 1,
        nextAttemptAt: null,
        lastError: null,
        createdAt: at,
        updatedAt: at,
      },
    ])

    try {
      const dismissed = await dismissOutboundQueueJob(failedId)
      assert.ok(dismissed, 'the caller is told exactly what it dropped')
      assert.equal(dismissed.id, failedId)
      assert.equal(dismissed.status, 'failed')
      assert.equal(dismissed.kind, 'price')
      assert.match(dismissed.lastError ?? '', /gift cards/, 'the reason it was stuck travels back with it')

      const remaining = await db
        .select({ id: schema.shopifySyncJobs.id })
        .from(schema.shopifySyncJobs)
        .where(eq(schema.shopifySyncJobs.id, failedId))
      assert.equal(remaining.length, 0, 'the row is gone, not merely re-labelled')

      assert.equal(await dismissOutboundQueueJob(failedId), null, 'a dismissed job cannot be dismissed twice')
      assert.equal(await dismissOutboundQueueJob(pendingId), null, 'work still in flight is never yanked')
      assert.equal(await dismissOutboundQueueJob(doneId), null, 'a completed job is not clutter to clear')
      assert.equal(await dismissOutboundQueueJob('does-not-exist'), null, 'an unknown id is a 404, not a crash')
      assert.equal(await dismissOutboundQueueJob('   '), null, 'a blank id is refused')

      const survivors = await db
        .select({ id: schema.shopifySyncJobs.id })
        .from(schema.shopifySyncJobs)
        .where(inArray(schema.shopifySyncJobs.id, [pendingId, doneId]))
      assert.equal(survivors.length, 2, 'an unrelated dismissal leaves every other job alone')
    } finally {
      await db.delete(schema.shopifySyncJobs).where(inArray(schema.shopifySyncJobs.id, [failedId, pendingId, doneId]))
    }
  },
)

test('the outbound-queue routes exist with the right permissions', () => {
  // Normalised to `\n`: these route/permission probes cut the source at
  // newline boundaries, which must resolve identically on CRLF and LF.
  const source = readFileSync(join(__dirname, 'index.ts'), 'utf8').replace(/\r\n/g, '\n')

  const readStart = source.indexOf("app.get('/api/v1/shopify/outbound-queue'")
  assert.ok(readStart > 0, 'GET /api/v1/shopify/outbound-queue is registered')
  const readLine = source.slice(readStart, source.indexOf('\n', readStart))
  assert.ok(
    readLine.includes("requirePermission('shopify', 'view')"),
    'reading the queue needs shopify:view only',
  )

  const retryStart = source.indexOf("app.post('/api/v1/shopify/outbound-queue/:id/retry'")
  assert.ok(retryStart > 0, 'POST /api/v1/shopify/outbound-queue/:id/retry is registered')
  const retryHandler = source.slice(retryStart, source.indexOf('\napp.', retryStart + 10))
  assert.ok(
    retryHandler.includes("requirePermission('shopify', 'edit')"),
    're-arming a push writes to the live store: shopify:edit, not view',
  )
  assert.ok(retryHandler.includes('retryOutboundQueueJob'), 'the handler re-arms through the queue module')

  // Dismiss sits beside retry behind the identical gate — it deletes a queue
  // row, which is at least as much of a write as putting it back to pending.
  const dismissStart = source.indexOf("app.post('/api/v1/shopify/outbound-queue/:id/dismiss'")
  assert.ok(dismissStart > 0, 'POST /api/v1/shopify/outbound-queue/:id/dismiss is registered')
  const dismissHandler = source.slice(dismissStart, source.indexOf('\napp.', dismissStart + 10))
  assert.ok(
    dismissHandler.includes("requirePermission('shopify', 'edit')"),
    'dismissing a push is a queue write: shopify:edit, not view',
  )
  assert.ok(dismissHandler.includes('dismissOutboundQueueJob'), 'the handler dismisses through the queue module')
  assert.ok(dismissHandler.includes('404'), 'an unknown or non-failed id answers 404, matching the retry contract')

  // The dashboard surfaces them through the shared API client.
  const apiSource = readFileSync(join(__dirname, '..', '..', 'frontend', 'src', 'lib', 'api', 'shopify.ts'), 'utf8')
  assert.ok(apiSource.includes("'/shopify/outbound-queue'"), 'the dashboard can read the queue')
  assert.ok(
    apiSource.includes('/shopify/outbound-queue/${encodeURIComponent(id)}/retry'),
    'and retry a job by id',
  )
  assert.ok(
    apiSource.includes('/shopify/outbound-queue/${encodeURIComponent(id)}/dismiss'),
    'and dismiss one by id',
  )
})

test('the worker does not double-log a failed product push', () => {
  // One failed attempt used to land in `sync_logs` TWICE at the same
  // timestamp: pushProductsToShopify's own `Products · Update` row (error
  // text unprefixed) and the worker's recordJobLog row (the same text with
  // `${sku}: ` in front). The worker owns the log for its own attempts, so it
  // suppresses the inner one.
  const outbound = readFileSync(join(__dirname, 'shopifyOutbound.ts'), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(
    outbound.includes('pushProductsToShopify([row.id], { persistSyncLog: false })'),
    'the outbound worker opts out of the inner sync_logs write',
  )

  const source = readFileSync(join(__dirname, 'shopify.ts'), 'utf8').replace(/\r\n/g, '\n')
  const pushStart = source.indexOf('export async function pushProductsToShopify(')
  assert.ok(pushStart > 0, 'pushProductsToShopify is registered')
  const pushBody = source.slice(pushStart, source.indexOf('\nexport ', pushStart + 10))

  assert.ok(
    pushBody.includes('const persistSyncLog = options.persistSyncLog !== false'),
    'the switch defaults to on for a direct Push to Shopify',
  )
  const guardedWrites =
    pushBody.match(/if \(persistSyncLog\) \{\s*await persistLog\(\{ entity: 'Product'.*?status: '(?:success|failed)'/g) ?? []
  assert.equal(
    guardedWrites.length,
    4,
    'all four product push log writes (Update/Create x success/failed) sit behind the switch',
  )
})
