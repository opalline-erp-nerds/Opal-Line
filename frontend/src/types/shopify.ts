export interface SyncProduct {
  id: number
  gid: string
  title: string
  handle: string
  vendor: string
  productType: string
  collection: string
  chargeOnTax: boolean
  status: string
  sku: string
  barcode: string | null
  price: string
  compareAtPrice: string | null
  image: string | null
  inventoryQuantity: number
  inventoryItemId: number
  variantId: number
  createdAt: string
  updatedAt: string
}

export interface SyncOrder {
  id: number
  name: string
  orderNumber: number
  createdAt: string
  financialStatus: string
  fulfillmentStatus: string | null
  customerName: string
  email: string | null
  totalPrice: string
  currency: string
  lineItems: number
}

export interface SyncCustomer {
  id: number
  email: string | null
  firstName: string
  lastName: string
  phone: string | null
  city: string | null
  ordersCount: number
  totalSpent: string
  createdAt: string
}

export interface SyncInventory {
  inventoryItemId: number
  locationId: number
  locationName: string
  available: number
  sku: string
  title: string
}

export type SyncPriceStatus = 'up-to-date' | 'update' | 'updated' | 'skipped' | 'no-match'

export interface SyncPriceVariantTarget {
  variantId: number
  sku: string
  currentPrice: number
  targetPrice: number
}

export interface SyncPrice {
  productId: number
  variantId: number
  title: string
  sku: string
  handle: string
  currentPrice: number
  targetPrice: number
  status: SyncPriceStatus
  /** Every mapped variant of the listing (absent for single-variant rows). */
  variantTargets?: SyncPriceVariantTarget[]
}

export type SyncResource = 'orders' | 'products' | 'customers' | 'inventory' | 'price'
export type SyncLogStatus = 'success' | 'failed' | 'skipped'

/**
 * One durable ERP → Shopify push job, as GET /shopify/outbound-queue reports
 * it. `failed` rows have exhausted their retries and need a human.
 */
export interface OutboundQueueJob {
  id: string
  kind: string
  productId: string
  /** SKU of the product the job targets (null when the row is gone). */
  productSku: string | null
  status: string
  attempts: number
  /** Earliest time the worker may pick this job up (null once failed). */
  nextAttemptAt: string | null
  lastError: string | null
  updatedAt: string | null
}

export interface SyncLogEntry {
  id: string
  /** Display bucket; the DB-backed feed may carry a raw lower-cased entity name. */
  resource: string
  status: SyncLogStatus
  /** Absent on rows read from `sync_logs`, which store no per-row count. */
  count?: number
  time: string
  /** What operation produced the row (e.g. "Price Update", "Imported"). */
  action?: string
  message?: string
}

export interface ShopifyStatusTotals {
  orders: number
  products: number
  variants: number
  customers: number
  inventory: number
  price: number
}

export interface OrderAutoSyncStatus {
  running: boolean
  lastRunAt: string | null
  nextRunAt: string | null
  consecutiveFailures: number
  /** Resolved interval (env/DB precedence applied); 0 = off. */
  intervalSeconds: number
  enabled: boolean
  /** True when `ORDER_AUTO_SYNC_INTERVAL_SECONDS=0` is what switched it off. */
  hardOffByEnv: boolean
  lastResult?: { ok: boolean; message?: string } | null
}

export interface ShopifyStatus {
  configured: boolean
  store: string | null
  syncing: boolean
  /** DB-backed: survives a backend restart (the old answer was in-memory). */
  totals: ShopifyStatusTotals
  lastSync: Partial<Record<SyncResource, string>>
  lastError: string | null
  /** Recent `sync_logs` rows, newest first. */
  logs: SyncLogEntry[]
  /** Durable outbound push queue. */
  queue?: { pending: number; failed: number }
  /** Most recent sync activity of any kind (DB-backed). */
  lastSyncAt?: string | null
  /** Live background order-poll state; null for callers without `shopify:view`. */
  orderAutoSync?: OrderAutoSyncStatus | null
  /** True when the caller lacks `shopify:view`: shell fields only, no sync data. */
  restricted?: boolean
}

export interface SyncResult {
  ok: boolean
  message?: string
  /**
   * Absent when the server refuses the sync: POST /api/v1/shopify/sync only
   * spreads `results` into the body when `runSync` produced one (it returns
   * `{ ok: false, message }` — e.g. "A sync is already in progress" — while a
   * scheduled run holds the sync lock). Consumers must not read
   * `res.results.<resource>` unguarded; use `describeSyncResult`.
   */
  results?: Record<SyncResource, { ok: boolean; count: number; message?: string }>
  db?: Record<string, string>
}

export interface SyncCompareRow {
  localId: string
  sku: string
  name: string
  localPrice: number | null
  shopifyPrice: number | null
  priceDelta: number | null
  localStock: number | null
  shopifyStock: number | null
  stockDelta: number | null
  shopifyId: number | null
  shopifyStatus: string | null
  localStatus: string | null
  localUpdatedAt: string | null
  shopifyUpdatedAt: string | null
  state: 'in-sync' | 'price-diff' | 'stock-diff' | 'both-diff' | 'local-only' | 'shopify-only'
}
