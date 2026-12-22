/**
 * Durable outbound Shopify work (ERP → Shopify).
 *
 * Inbound sync (Shopify → ERP) is a pull that runs on webhooks and a schedule.
 * Outbound had no equivalent: an ERP product/price/stock edit reached Shopify
 * only when a screen happened to call a push endpoint, and when that call
 * failed the error was swallowed by the UI. The store therefore drifted — and
 * the next inbound pull wrote Shopify's older values back over the edit.
 *
 * Every ERP write now records an intent in `shopify_sync_jobs` (the same
 * database the change was committed to, so a transaction that rolls back takes
 * its job with it) and this worker drains them:
 *
 *   - one job per (kind, product) — idempotency_key — so repeated edits
 *     coalesce instead of queueing N pushes;
 *   - attempts + backoff, so a Shopify outage is retried rather than lost;
 *   - each outcome is written to `sync_logs`, which the Shopify → Sync Logs
 *     screen already renders per resource (success / failed / retry / error).
 *
 * The Shopify calls themselves are the existing, tested ones in src/shopify.ts
 * (pushProductsToShopify / pushProductPriceToShopify / pushInventoryToShopify);
 * nothing about the integration is rebuilt here.
 */
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import { db, schema } from './db/client'
import { isConfigured } from './config'
import { logger } from './logger'
import type { Tx } from './stock'

export type OutboundKind = 'product' | 'price' | 'inventory'

/** Give up after this many failed attempts; the job then stays visible as failed. */
export const MAX_OUTBOUND_ATTEMPTS = 6
const BASE_RETRY_MS = 30_000
const MAX_RETRY_MS = 60 * 60 * 1000
/** How often the worker looks for due jobs. */
const TICK_MS = 15_000
/** Jobs handled per tick, so one huge backlog cannot monopolise the process. */
const BATCH = 10
/**
 * A `running` row that has made no progress for this long belongs to a dead
 * worker, not a live one.
 *
 * A claim writes `updated_at` once and never touches it again, so this is the
 * age of the attempt, not of the row. It has to exceed the worst legitimate
 * run: one product through one push function, where every Shopify request can
 * retry 3× with exponential backoff (SHOPIFY_MAX_RETRIES=3, base 1s) on top of
 * a cold catalog warm-up — that is minutes under a full outage, never 15.
 */
export const STALE_RUNNING_MS = 15 * 60_000

/** A product is genuinely listed only with a numeric Shopify id (never a `#MO-` placeholder). */
export function isListedOnShopify(shopifyId: string | null | undefined): boolean {
  const value = String(shopifyId ?? '').trim()
  return value !== '' && !value.startsWith('#')
}

export function outboundJobKey(kind: OutboundKind, productId: string): string {
  return `${kind}:${productId}`
}

/**
 * `OPAL_DISABLE_SHOPIFY_PUSH=1` stops EVERY outbound Shopify write — the
 * queued worker included. The immediate push paths already honour it
 * (`returns.ts`), so without this check a local/staging run would still push
 * through the durable queue and the flag would be a half-truth.
 */
export function isShopifyPushDisabled(): boolean {
  return process.env.OPAL_DISABLE_SHOPIFY_PUSH === '1'
}

let pushDisabledNoted = false

/** Log the pause once per process instead of on every 15s tick. */
function notePushDisabled(): void {
  if (pushDisabledNoted) return
  pushDisabledNoted = true
  logger.warn('OPAL_DISABLE_SHOPIFY_PUSH=1 — Shopify outbound worker paused; queued jobs stay pending until it is unset')
}

/** Exponential backoff from an attempt count (1 → 30s, 2 → 1m, … capped at 1h). */
export function retryDelayMs(attempts: number): number {
  const n = Math.max(1, Math.floor(Number(attempts) || 1))
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(n - 1, 11))
}

export interface QueueShopifyJobInput {
  kind: OutboundKind
  productId: string
  /** Pass the caller's transaction so the intent commits with the change. */
  tx?: Tx
  /** Optional note shown in the sync log when the job is created. */
  reason?: string
}

export interface QueuedShopifySync {
  queued: OutboundKind[]
  skipped?: string
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * Record (or re-arm) one outbound intent. Never throws: a queue write must not
 * turn a successful ERP save into an error — the caller logs the false return.
 */
export async function enqueueShopifyJob(input: QueueShopifyJobInput): Promise<boolean> {
  const client = input.tx ?? db
  if (!client) return false
  if (!isConfigured()) return false
  // Disabled pushes never even queue: a job created here would only sit until
  // the flag is lifted (or, worse, fire on a staging store).
  if (isShopifyPushDisabled()) {
    notePushDisabled()
    return false
  }
  const productId = String(input.productId ?? '').trim()
  if (!productId) return false
  const at = nowIso()
  try {
    await client
      .insert(schema.shopifySyncJobs)
      .values({
        id: randomUUID(),
        idempotencyKey: outboundJobKey(input.kind, productId),
        kind: input.kind,
        productId,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: at,
        lastError: null,
        createdAt: at,
        updatedAt: at,
      })
      .onConflictDoUpdate({
        target: schema.shopifySyncJobs.idempotencyKey,
        set: {
          // A newer edit supersedes an older pending/failed job. `updated_at`
          // also lets the worker notice that the row was re-armed mid-run.
          status: 'pending',
          attempts: 0,
          nextAttemptAt: at,
          lastError: null,
          updatedAt: at,
        },
      })
    return true
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : err, kind: input.kind, productId, reason: input.reason },
      'Shopify outbound: could not queue job',
    )
    return false
  }
}

/**
 * Queue whatever an ERP product edit changed. Content covers title,
 * description, vendor, tags, images, collection and the option/variant set;
 * price covers selling/compare-at price (simple products are not touched by
 * the content push, which is why the two are separate jobs).
 */
export async function queueProductOutbound(
  product: { id: string; shopifyId?: string | null },
  changes: { content?: boolean; price?: boolean; inventory?: boolean },
): Promise<QueuedShopifySync> {
  if (!isConfigured()) return { queued: [], skipped: 'Shopify is not configured' }
  if (!isListedOnShopify(product.shopifyId)) {
    return { queued: [], skipped: 'not listed on Shopify' }
  }
  const queued: OutboundKind[] = []
  if (changes.content) {
    if (await enqueueShopifyJob({ kind: 'product', productId: product.id, reason: 'ERP product edit' })) queued.push('product')
  }
  if (changes.price) {
    if (await enqueueShopifyJob({ kind: 'price', productId: product.id, reason: 'ERP price edit' })) queued.push('price')
  }
  if (changes.inventory) {
    if (await enqueueShopifyJob({ kind: 'inventory', productId: product.id, reason: 'ERP variant stock edit' })) queued.push('inventory')
  }
  if (queued.length === 0 && (changes.content || changes.price || changes.inventory)) {
    return { queued, skipped: 'could not queue the Shopify push' }
  }
  return { queued }
}

/**
 * Product ids with outbound work still in flight. The inbound catalog pull
 * consults this so Shopify's older copy cannot overwrite an ERP edit that is
 * queued but not yet pushed (the push/pull echo loop).
 */
export async function pendingShopifyProductIds(): Promise<Set<string>> {
  const ids = new Set<string>()
  if (!db) return ids
  try {
    const rows = await db
      .select({ productId: schema.shopifySyncJobs.productId })
      .from(schema.shopifySyncJobs)
      .where(inArray(schema.shopifySyncJobs.status, ['pending', 'running']))
      .groupBy(schema.shopifySyncJobs.productId)
    for (const r of rows) {
      if (r.productId) ids.add(r.productId)
    }
  } catch {
    // Table missing on a mid-upgrade install: behave as "nothing pending".
  }
  return ids
}

export interface OutboundTickResult {
  processed: number
  failed: number
  deferred: number
}

/**
 * Record outbound work for every product the store already lists.
 *
 * "Sync Now" used to be a pull that could only ever move Shopify's values into
 * the ERP. The catalogue pull is now read-only for ERP-managed fields, so the
 * button finishes the job the other way round: it queues the ERP content,
 * price and stock for every listed product and lets the worker (or the flush
 * below) deliver them. Unlisted products are skipped — the queue never
 * creates a listing, it only ever updates one.
 */
export async function queueCatalogOutbound(
  kinds: OutboundKind[] = ['product', 'price', 'inventory'],
  reason = 'Sync Now',
): Promise<{ queued: number; skipped: number }> {
  const out = { queued: 0, skipped: 0 }
  if (!db || !isConfigured() || kinds.length === 0) return out
  let rows: Array<{ id: string; shopifyId: string | null; status: string | null }>
  try {
    rows = await db
      .select({ id: schema.products.id, shopifyId: schema.products.shopifyId, status: schema.products.status })
      .from(schema.products)
      .where(or(isNull(schema.products.status), eq(schema.products.status, 'active')))
  } catch {
    return out
  }
  for (const row of rows) {
    if (!isListedOnShopify(row.shopifyId)) {
      out.skipped++
      continue
    }
    let queued = false
    for (const kind of kinds) {
      if (await enqueueShopifyJob({ kind, productId: row.id, reason })) queued = true
    }
    if (queued) out.queued++
  }
  return out
}

/**
 * Drain what is due right now, bounded by batch count AND wall clock.
 *
 * Sync Now is a button: it must return promptly even on a large catalogue, so
 * the remainder is left for the worker's 15-second tick rather than holding the
 * HTTP response open while thousands of Shopify calls rate-limit. Small
 * catalogues finish inside the deadline, which is what the tests rely on.
 */
export async function flushOutboundShopifyJobs(
  options: { maxBatches?: number; deadlineMs?: number; limit?: number } = {},
): Promise<OutboundTickResult> {
  const maxBatches = Math.max(1, options.maxBatches ?? 5)
  const deadlineMs = Math.max(0, options.deadlineMs ?? 8_000)
  const limit = Math.max(1, Math.min(options.limit ?? 100, 100))
  const total: OutboundTickResult = { processed: 0, failed: 0, deferred: 0 }
  const deadline = Date.now() + deadlineMs
  for (let batch = 0; batch < maxBatches; batch++) {
    const tick = await runOutboundShopifyJobs(limit)
    total.processed += tick.processed
    total.failed += tick.failed
    total.deferred += tick.deferred
    if (tick.processed + tick.failed + tick.deferred === 0) break
    if (Date.now() >= deadline) break
  }
  return total
}

/**
 * Put jobs left in `running` back on the queue.
 *
 * A job is claimed by flipping `pending` → `running`, and only a settle
 * (done / pending / failed) ever flips it back. If the process dies between
 * those two — a deploy, a SIGKILL, an OOM — nothing else in the system moves
 * the row, so it would sit in `running` for ever: never retried, and (because
 * `pendingShopifyProductIds` counts `running`) it would also freeze the
 * inbound pull for that product for ever, which is the opposite of what the
 * queue is for.
 *
 * Two callers:
 *
 *   - **worker start**, with `staleAfterMs: 0` — the previous process is gone
 *     and the configured deployment runs one instance, so every claim visible
 *     at boot is orphaned and should resume immediately rather than after the
 *     staleness window. The first tick is a full interval away, so this cannot
 *     race a claim of our own. A second instance booting while the first is
 *     mid-push would re-run that job; the push functions only ever write
 *     absolute values (product fields, price, `inventory_levels/set`) and
 *     never create, so the worst case is one redundant idempotent call.
 *   - **every tick**, with the default window — the crash that leaves a claim
 *     behind usually happens *while* the server is already up, so the boot
 *     pass alone would not catch it.
 *
 * `attempts` is deliberately left alone: the interrupted attempt was already
 * counted at claim time, so a job that keeps getting killed still reaches
 * MAX_OUTBOUND_ATTEMPTS and becomes visibly `failed` instead of looping.
 * `last_error` keeps the root cause of the previous attempt (the recovery
 * note only lands when there was no error yet) — Sync Logs already carries
 * every failure, and overwriting the error with "recovered" would hide what
 * the operator actually needs to read.
 */
export async function recoverInterruptedOutboundJobs(options: { staleAfterMs?: number } = {}): Promise<number> {
  if (!db) return 0
  const staleAfterMs = Math.max(0, options.staleAfterMs ?? STALE_RUNNING_MS)
  try {
    // `updated_at` holds an ISO (UTC) wall clock written from nowIso(), so it
    // is compared against the UTC wall clock in SQL — reading it back would
    // give a timezone-less string that JS parses as local time (the same trap
    // as next_attempt_at below).
    const recovered = await db
      .update(schema.shopifySyncJobs)
      .set({
        status: 'pending',
        nextAttemptAt: nowIso(),
        lastError: sql`coalesce(${schema.shopifySyncJobs.lastError}, 'Recovered an interrupted run (server restart or stalled worker)')`,
        updatedAt: nowIso(),
      })
      .where(
        and(
          eq(schema.shopifySyncJobs.status, 'running'),
          or(
            isNull(schema.shopifySyncJobs.updatedAt),
            lte(schema.shopifySyncJobs.updatedAt, sql`(now() at time zone 'utc') - make_interval(secs => ${staleAfterMs / 1000})`),
          ),
        ),
      )
      .returning({ id: schema.shopifySyncJobs.id })
    if (recovered.length > 0) {
      logger.info({ count: recovered.length, staleAfterMs }, 'Shopify outbound: recovered interrupted jobs')
    }
    return recovered.length
  } catch {
    // Table not created yet (mid-upgrade) — try again next tick.
    return 0
  }
}

/**
 * Recent outbound work for the dashboard's failed-queue inspector.
 *
 * Staff needed a way to see WHY a push stopped: the counter on the status
 * pill said "N failed" but the reason lived only in `sync_logs`. This reads
 * the queue rows themselves — pending and failed only, newest first — so the
 * dashboard can show `lastError` next to the job it belongs to.
 */
export interface OutboundQueueJob {
  id: string
  kind: string
  productId: string
  /** SKU of the product the job targets, when it still exists (display aid). */
  productSku: string | null
  status: string
  attempts: number
  /** Earliest time the worker may pick this job up (null once failed). */
  nextAttemptAt: string | null
  lastError: string | null
  updatedAt: string | null
}

/** Statuses the inspector shows: work still owed plus work that gave up. */
export const OUTBOUND_QUEUE_STATUSES = ['failed', 'pending'] as const

const QUEUE_JOB_COLUMNS = {
  id: schema.shopifySyncJobs.id,
  kind: schema.shopifySyncJobs.kind,
  productId: schema.shopifySyncJobs.productId,
  status: schema.shopifySyncJobs.status,
  attempts: schema.shopifySyncJobs.attempts,
  nextAttemptAt: schema.shopifySyncJobs.nextAttemptAt,
  lastError: schema.shopifySyncJobs.lastError,
  updatedAt: schema.shopifySyncJobs.updatedAt,
}

/** Fill in the product SKU so the dashboard can name the job's target. */
async function withProductSku(
  jobs: Array<Omit<OutboundQueueJob, 'productSku'>>,
): Promise<OutboundQueueJob[]> {
  if (jobs.length === 0 || !db) return jobs.map((j) => ({ ...j, productSku: null }))
  const ids = [...new Set(jobs.map((j) => j.productId))]
  let skuById = new Map<string, string>()
  try {
    const rows = await db
      .select({ id: schema.products.id, sku: schema.products.sku })
      .from(schema.products)
      .where(inArray(schema.products.id, ids))
    skuById = new Map(rows.map((r) => [r.id, r.sku ?? '']))
  } catch {
    // Product table missing: the queue rows still render without a SKU.
  }
  return jobs.map((j) => ({ ...j, productSku: skuById.get(j.productId) ?? null }))
}

export async function listOutboundQueueJobs(
  options: { statuses?: readonly string[]; limit?: number } = {},
): Promise<OutboundQueueJob[]> {
  if (!db) return []
  const statuses = [...(options.statuses ?? OUTBOUND_QUEUE_STATUSES)]
  if (statuses.length === 0) return []
  const limit = Math.max(1, Math.min(options.limit ?? 100, 200))
  try {
    const rows = await db
      .select(QUEUE_JOB_COLUMNS)
      .from(schema.shopifySyncJobs)
      .where(inArray(schema.shopifySyncJobs.status, [...statuses]))
      .orderBy(desc(schema.shopifySyncJobs.updatedAt))
      .limit(limit)
    return await withProductSku(rows)
  } catch {
    // Table missing on a mid-upgrade install: an empty list, not a 500.
    return []
  }
}

/**
 * Put one failed job back on the queue after the operator fixed the cause.
 *
 * A failed row has `next_attempt_at = NULL`, so the worker will never look at
 * it again — only a human (or a fresh ERP edit, which re-arms through
 * `enqueueShopifyJob`) can revive it. The reset mirrors that re-arm exactly:
 * back to `pending`, attempts cleared so the backoff budget starts over, the
 * stale error kept until the next attempt overwrites it (hiding the cause the
 * operator just read would be a regression), and `next_attempt_at` now so the
 * next 15s tick picks it up.
 *
 * Returns the updated job, or null when the id is unknown.
 */
export async function retryOutboundQueueJob(id: string): Promise<OutboundQueueJob | null> {
  if (!db) return null
  const jobId = String(id ?? '').trim()
  if (!jobId) return null
  try {
    const updated = await db
      .update(schema.shopifySyncJobs)
      .set({
        status: 'pending',
        attempts: 0,
        nextAttemptAt: nowIso(),
        updatedAt: nowIso(),
      })
      .where(and(eq(schema.shopifySyncJobs.id, jobId), eq(schema.shopifySyncJobs.status, 'failed')))
      .returning(QUEUE_JOB_COLUMNS)
    if (updated.length === 0) return null
    const [job] = await withProductSku(updated)
    return job ?? null
  } catch {
    return null
  }
}

/**
 * Drop a failed job the operator has decided never to re-run.
 *
 * `retry` could only ever put a row back on the queue, so a job whose cause is
 * permanent (a listing Shopify refuses, a product deleted in the ERP) stayed
 * red for ever with no way to clear it. Dismissing deletes the row outright —
 * the ERP edit that created it is gone from the queue, and a later edit simply
 * enqueues a fresh job through `enqueueShopifyJob`.
 *
 * The 404 contract matches `retryOutboundQueueJob` exactly: unknown id, blank
 * id and any job that is not `failed` are all indistinguishable from "nothing
 * to dismiss", so a caller cannot use this endpoint to probe for job ids or to
 * yank work that is still in flight.
 *
 * Returns the dismissed job, or null when there was nothing to dismiss.
 */
export async function dismissOutboundQueueJob(id: string): Promise<OutboundQueueJob | null> {
  if (!db) return null
  const jobId = String(id ?? '').trim()
  if (!jobId) return null
  try {
    const deleted = await db
      .delete(schema.shopifySyncJobs)
      .where(and(eq(schema.shopifySyncJobs.id, jobId), eq(schema.shopifySyncJobs.status, 'failed')))
      .returning(QUEUE_JOB_COLUMNS)
    if (deleted.length === 0) return null
    const [job] = await withProductSku(deleted)
    return job ?? null
  } catch {
    return null
  }
}

interface JobRow {
  id: string
  kind: string
  productId: string
  attempts: number
  updatedAt: string | null
}

interface JobOutcome {
  ok: boolean
  skipped?: boolean
  message?: string
  /** The shared sync lock was busy — try again shortly without burning an attempt. */
  retryLater?: boolean
}

const ACTION_BY_KIND: Record<OutboundKind, string> = {
  product: 'Update',
  price: 'Price Update',
  inventory: 'Stock Update',
}

const LOG_ENTITY_BY_KIND: Record<OutboundKind, string> = {
  product: 'Product',
  price: 'Price',
  inventory: 'Inventory',
}

function isKind(value: string): value is OutboundKind {
  return value === 'product' || value === 'price' || value === 'inventory'
}

/** Run one job through the existing push functions and normalise the outcome. */
async function runJob(job: JobRow): Promise<JobOutcome & { sku?: string | null }> {
  if (!db) return { ok: false, message: 'Database is not configured' }
  const [row] = await db
    .select({ id: schema.products.id, sku: schema.products.sku, shopifyId: schema.products.shopifyId })
    .from(schema.products)
    .where(eq(schema.products.id, job.productId))
    .limit(1)
  if (!row) return { ok: true, skipped: true, message: 'The product no longer exists' }
  if (!isListedOnShopify(row.shopifyId)) {
    return { ok: true, skipped: true, message: `Skipped ${row.sku}: not listed on Shopify yet`, sku: row.sku }
  }
  if (!isKind(job.kind)) return { ok: true, skipped: true, message: `Unknown job kind "${job.kind}"`, sku: row.sku }

  const shopify = await import('./shopify')
  const kind = job.kind as OutboundKind
  const result =
    kind === 'product'
      ? await shopify.pushProductsToShopify([row.id], { persistSyncLog: false })
      : kind === 'price'
        ? await shopify.pushProductPriceToShopify(row.id)
        : await shopify.pushInventoryToShopify([row.id])

  const message = result.message ?? result.errors?.[0]
  // The push functions share one process-wide lock with the pull. Busy is not
  // a failure: reschedule without spending an attempt.
  if (!result.ok && message && /sync is already in progress/i.test(message)) {
    return { ok: false, retryLater: true, message, sku: row.sku }
  }
  if (result.ok && kind === 'product') {
    const created = Number((result as { created?: number }).created ?? 0)
    const updated = Number((result as { updated?: number }).updated ?? 0)
    const skipped = Number((result as { skipped?: number }).skipped ?? 0)
    if (created + updated === 0) {
      return { ok: true, skipped: true, message: `Skipped ${row.sku}: nothing to push (${skipped} skipped)`, sku: row.sku }
    }
  }
  if (result.ok && kind !== 'product' && Number((result as { updated?: number }).updated ?? 0) === 0) {
    return { ok: true, skipped: true, message: `Skipped ${row.sku}: ${message ?? 'no matching Shopify record'}`, sku: row.sku }
  }
  return {
    ok: result.ok,
    message: result.ok ? undefined : message ?? 'Shopify push failed',
    sku: row.sku,
  }
}

async function recordJobLog(job: JobRow, outcome: JobOutcome & { sku?: string | null }): Promise<void> {
  if (!isKind(job.kind)) return
  try {
    const shopify = await import('./shopify')
    // Named for the exported symbol (upstream renamed it from `persistLog`);
    // calling it directly means a future rename fails the typecheck instead of
    // being swallowed by the catch below and silently dropping outbound logs.
    await shopify.persistShopifySyncLog({
      entity: LOG_ENTITY_BY_KIND[job.kind],
      shopifyId: outcome.sku ?? job.productId,
      direction: 'out',
      action: ACTION_BY_KIND[job.kind],
      status: outcome.ok ? (outcome.skipped ? 'skipped' : 'success') : 'failed',
      error: outcome.message,
      retry: !outcome.ok,
    })
  } catch {
    // Sync logging must never break the worker.
  }
}

/**
 * Drain due jobs once. Exported for tests and for a manual flush; the server
 * calls it on a timer (startShopifyOutboundWorker).
 */
export async function runOutboundShopifyJobs(limit = BATCH): Promise<OutboundTickResult> {
  const result: OutboundTickResult = { processed: 0, failed: 0, deferred: 0 }
  if (!db) return result
  // One switch stops the whole worker: nothing is claimed, nothing is pushed,
  // and pending jobs simply wait for the flag to be lifted.
  if (isShopifyPushDisabled()) {
    notePushDisabled()
    return result
  }
  pushDisabledNoted = false
  // Safety net for a claim that outlived its worker: the boot pass only runs
  // once, so an interruption that happens while this process is already up is
  // picked up here once the row stops making progress. Runs before the
  // isConfigured() check on purpose — a token that was removed must not leave
  // a claim frozen for ever.
  await recoverInterruptedOutboundJobs()
  if (!isConfigured()) return result

  let due: Array<{ id: string }>
  try {
    // `next_attempt_at` is a timestamp written from an ISO (UTC) string, so the
    // stored wall clock is UTC. Compare it with the UTC wall clock in SQL:
    // reading it back gives a timezone-less string that JS would parse as local
    // time, which would make backoff depend on the server's timezone.
    due = await db
      .select({ id: schema.shopifySyncJobs.id })
      .from(schema.shopifySyncJobs)
      .where(
        and(
          eq(schema.shopifySyncJobs.status, 'pending'),
          or(
            isNull(schema.shopifySyncJobs.nextAttemptAt),
            lte(schema.shopifySyncJobs.nextAttemptAt, sql`(now() at time zone 'utc')`),
          ),
        ),
      )
      .orderBy(asc(schema.shopifySyncJobs.nextAttemptAt), asc(schema.shopifySyncJobs.createdAt))
      .limit(Math.max(1, Math.min(limit, 100)))
  } catch {
    // Table not created yet (mid-upgrade) — try again next tick.
    return result
  }
  if (due.length === 0) return result

  for (const candidate of due) {
    const claimedAt = nowIso()
    let claimed: JobRow[]
    try {
      claimed = await db
        .update(schema.shopifySyncJobs)
        .set({ status: 'running', attempts: sql`${schema.shopifySyncJobs.attempts} + 1`, updatedAt: claimedAt })
        .where(and(eq(schema.shopifySyncJobs.id, candidate.id), eq(schema.shopifySyncJobs.status, 'pending')))
        .returning({
          id: schema.shopifySyncJobs.id,
          kind: schema.shopifySyncJobs.kind,
          productId: schema.shopifySyncJobs.productId,
          attempts: schema.shopifySyncJobs.attempts,
          updatedAt: schema.shopifySyncJobs.updatedAt,
        })
    } catch {
      continue
    }
    const job = claimed[0]
    if (!job) continue

    let outcome: JobOutcome & { sku?: string | null }
    try {
      outcome = await runJob(job)
    } catch (err) {
      outcome = { ok: false, message: err instanceof Error ? err.message : 'Shopify push failed' }
    }

    // Only settle the job if it was not re-armed (a newer ERP edit) while this
    // attempt was running; re-arming resets `attempts`, so the claimed attempt
    // number identifies this run. A re-armed job is left pending by design.
    const settleWhere = and(
      eq(schema.shopifySyncJobs.id, job.id),
      eq(schema.shopifySyncJobs.status, 'running'),
      eq(schema.shopifySyncJobs.attempts, job.attempts),
    )

    if (outcome.ok) {
      await db
        .update(schema.shopifySyncJobs)
        .set({ status: 'done', lastError: null, updatedAt: nowIso() })
        .where(settleWhere)
      result.processed++
      await recordJobLog(job, outcome)
      continue
    }

    if (outcome.retryLater) {
      await db
        .update(schema.shopifySyncJobs)
        .set({
          status: 'pending',
          attempts: sql`greatest(${schema.shopifySyncJobs.attempts} - 1, 0)`,
          nextAttemptAt: new Date(Date.now() + BASE_RETRY_MS).toISOString(),
          updatedAt: nowIso(),
        })
        .where(settleWhere)
      result.deferred++
      continue
    }

    const exhausted = job.attempts >= MAX_OUTBOUND_ATTEMPTS
    await db
      .update(schema.shopifySyncJobs)
      .set({
        status: exhausted ? 'failed' : 'pending',
        lastError: outcome.message ?? 'Shopify push failed',
        nextAttemptAt: exhausted
          ? null
          : new Date(Date.now() + retryDelayMs(job.attempts)).toISOString(),
        updatedAt: nowIso(),
      })
      .where(settleWhere)
    result.failed++
    await recordJobLog(job, { ...outcome, ok: false })
    logger.warn(
      { kind: job.kind, productId: job.productId, attempts: job.attempts, exhausted, err: outcome.message },
      'Shopify outbound: push failed',
    )
  }
  return result
}

let timer: NodeJS.Timeout | null = null
let ticking = false

export function startShopifyOutboundWorker(): void {
  if (timer) return
  // Boot pass: whatever the previous process was holding when it died resumes
  // immediately instead of waiting out the staleness window. Nothing has
  // claimed a job yet in this process, so the age-0 window cannot take work
  // that is still in flight here.
  void recoverInterruptedOutboundJobs({ staleAfterMs: 0 }).catch((err) =>
    logger.warn({ err }, 'Shopify outbound: startup recovery failed'),
  )
  timer = setInterval(() => {
    // Skip overlapping ticks; one slow Shopify call must not pile up work.
    if (ticking) return
    ticking = true
    void runOutboundShopifyJobs()
      .catch((err) => logger.warn({ err }, 'Shopify outbound: tick failed'))
      .finally(() => {
        ticking = false
      })
  }, TICK_MS)
  timer.unref()
  logger.debug({ intervalMs: TICK_MS }, 'Shopify outbound worker started')
}

export function stopShopifyOutboundWorker(): void {
  if (timer) clearInterval(timer)
  timer = null
}
