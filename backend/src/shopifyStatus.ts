import { desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { db, schema } from './db/client'
import type { SyncResource } from './types'

/**
 * DB-backed status for the Shopify dashboard.
 *
 * The old endpoint answered from the in-memory `store`, so every backend
 * restart showed 0 / "Not synced" / "No syncs yet" even though the database
 * held hundreds of real sync rows. Everything here is read from Postgres:
 * counts from the catalogue tables, the log card from `sync_logs`, the queue
 * counters from the durable outbound table. A restart changes nothing.
 */

export interface ShopifyStatusTotals {
  orders: number
  products: number
  variants: number
  customers: number
  inventory: number
  price: number
}

export interface ShopifyStatusLog {
  id: string
  /** Display bucket for the label lookup; unknown entities fall back to their lower-cased name. */
  resource: string
  status: string
  time: string
  action?: string
  message?: string
}

export interface ShopifyStatusSnapshot {
  totals: ShopifyStatusTotals
  lastSync: Partial<Record<SyncResource, string>>
  logs: ShopifyStatusLog[]
  queue: { pending: number; failed: number }
  /** Most recent sync activity of any kind — survives restarts. */
  lastSyncAt: string | null
}

const num = (value: unknown): number => Number(value ?? 0) || 0
const countSql = sql<number>`count(*)::int`

/** `sync_logs.entity` → the dashboard's resource key. */
function resourceFor(entity: unknown): string {
  const raw = String(entity ?? '').trim()
  const known: Record<string, SyncResource> = {
    Order: 'orders',
    Product: 'products',
    Customer: 'customers',
    Inventory: 'inventory',
    Price: 'price',
  }
  if (known[raw]) return known[raw]
  return raw.toLowerCase() || 'orders'
}

async function countOf(build: () => Promise<Array<{ n: unknown }>>): Promise<number> {
  try {
    const rows = await build()
    return num(rows[0]?.n)
  } catch {
    return 0
  }
}

/**
 * Newest `sync_logs.time` per entity → `lastSync` + the overall timestamp.
 *
 * One indexed `ORDER BY time DESC LIMIT 1` per entity instead of a GROUP BY:
 * the values then travel through drizzle's column mapping (the same path the
 * Sync Logs page reads), so their format is identical to every other `time`
 * the API returns.
 */
async function readLastSync(): Promise<{ lastSync: Partial<Record<SyncResource, string>>; lastSyncAt: string | null }> {
  const lastSync: Partial<Record<SyncResource, string>> = {}
  let lastSyncAt: string | null = null
  try {
    const entities = ['Order', 'Product', 'Customer', 'Inventory', 'Price']
    const [newestRow, ...perEntity] = await Promise.all([
      db!.select({ time: schema.syncLogs.time }).from(schema.syncLogs).orderBy(desc(schema.syncLogs.time)).limit(1),
      ...entities.map((entity) =>
        db!.select({ time: schema.syncLogs.time }).from(schema.syncLogs).where(eq(schema.syncLogs.entity, entity)).orderBy(desc(schema.syncLogs.time)).limit(1),
      ),
    ])
    if (newestRow[0]?.time) lastSyncAt = newestRow[0].time
    entities.forEach((entity, index) => {
      const time = perEntity[index]?.[0]?.time
      if (!time) return
      const key = resourceFor(entity) as SyncResource
      lastSync[key] = time
    })
  } catch {
    // no sync_logs yet — the dashboard falls back to the in-memory stamps
  }
  return { lastSync, lastSyncAt }
}

/** The ten most recent sync operations, newest first. */
async function readRecentLogs(): Promise<ShopifyStatusLog[]> {
  try {
    const rows = await db!
      .select()
      .from(schema.syncLogs)
      .orderBy(desc(schema.syncLogs.time))
      .limit(10)
    return rows.map((row) => ({
      id: String(row.id),
      resource: resourceFor(row.entity),
      status: String(row.status ?? 'success'),
      time: String(row.time ?? ''),
      action: row.action ?? undefined,
      message: row.error ?? undefined,
    }))
  } catch {
    return []
  }
}

/** Open work in the durable outbound queue (pending/running vs failed). */
async function readQueue(): Promise<{ pending: number; failed: number }> {
  try {
    const rows = await db!
      .select({ status: schema.shopifySyncJobs.status, n: countSql })
      .from(schema.shopifySyncJobs)
      .where(inArray(schema.shopifySyncJobs.status, ['pending', 'running', 'failed']))
      .groupBy(schema.shopifySyncJobs.status)
    let pending = 0
    let failed = 0
    for (const row of rows) {
      if (String(row.status) === 'failed') failed += num(row.n)
      else pending += num(row.n)
    }
    return { pending, failed }
  } catch {
    return { pending: 0, failed: 0 }
  }
}

/** Every number on the Shopify dashboard, read from the database. */
export async function buildShopifyStatus(): Promise<ShopifyStatusSnapshot | null> {
  if (!db) return null
  try {
    const [orders, products, variants, customers, inventory] = await Promise.all([
      countOf(() => db!.select({ n: countSql }).from(schema.salesOrders).where(isNotNull(schema.salesOrders.shopifyId))),
      countOf(() => db!.select({ n: countSql }).from(schema.products).where(isNotNull(schema.products.shopifyId))),
      countOf(() =>
        db!
          .select({ n: countSql })
          .from(schema.productVariants)
          .innerJoin(schema.products, eq(schema.productVariants.productId, schema.products.id))
          .where(isNotNull(schema.products.shopifyId)),
      ),
      countOf(() => db!.select({ n: countSql }).from(schema.customers).where(isNotNull(schema.customers.shopifyId))),
      countOf(() =>
        db!
          .select({ n: countSql })
          .from(schema.stockLevels)
          .innerJoin(schema.products, eq(schema.stockLevels.productId, schema.products.id))
          .where(isNotNull(schema.products.shopifyId)),
      ),
    ])
    const [{ lastSync, lastSyncAt }, logs, queue] = await Promise.all([readLastSync(), readRecentLogs(), readQueue()])
    return {
      // `price` is a compare-and-push list, not stored rows: it has no DB
      // representation, so the endpoint overlays the in-memory size.
      totals: { orders, products, variants, customers, inventory, price: 0 },
      lastSync,
      logs,
      queue,
      lastSyncAt,
    }
  } catch {
    return null
  }
}
