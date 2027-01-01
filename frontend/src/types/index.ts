export type Trend = 'up' | 'down' | 'flat'

export interface AppSettings {
  id: string
  businessName: string
  gstin: string
  phone: string
  email: string
  address: string
  defaultPurity: number
  makingCharge: number
  gstRate: number
  currency: string
  invoicePrefix: string
  rateSource: string
  autoUpdateMcx: boolean
  /**
   * Legacy flag. Staff rate changes always require Admin / Super Admin
   * approval now, so this value is ignored by the backend.
   */
  requireRateApproval: boolean
  einvoiceEnabled?: boolean
  /** IRN generation mode: off | manual | automatic. */
  einvoiceMode?: EInvoiceMode
  autoReconcileRazorpay: boolean
  paymentReminders: boolean
  lowStockAlerts: boolean
  dailySummary: boolean
  orderImports: boolean
  /**
   * Account lockout after repeated failed sign-ins. Off by default
   * (testing); the attempts/minutes below are editable from
   * Settings → Security → Login lockout (defaults 5 / 15).
   */
  loginLockoutEnabled?: boolean
  lockoutThreshold?: number
  lockoutDurationMinutes?: number
  /**
   * Settings → Product codes: auto-generation rules consumed by
   * src/lib/productCodes.ts. Undefined/empty means the shipped house style
   * (prefix OL, template {PREFIX}-{CATEGORY}-{SEQ}, three-digit sequence,
   * e.g. OL-RNG-001).
   */
  skuPrefix?: string | null
  skuSuffix?: string | null
  skuFormat?: string | null
  skuSeqLength?: number | null
  updatedAt: string | null
  notificationSettings?: NotificationSettings
}

export interface NotificationSettings {
  dailySummaryEnabled: boolean
  monthlyStatementsEnabled: boolean
  dueRemindersEnabled: boolean
  weeklyReportEnabled: boolean
  recipientEmail: string
}

export interface ConnectionSettings {
  shopifyStoreUrl: string
  shopifyAccessToken: string
  shopifyApiVersion: string
  webhookSecret: string
  shopifyConfigured: boolean
  dbHost: string
  dbPort: string
  dbDatabase: string
  dbUser: string
  dbPassword: string
  dbConfigured: boolean
}

export interface DbStatus {
  connected: boolean
  latencyMs?: number
  error?: string
  host?: string
  port?: string
  database?: string
  user?: string
}

export interface EnvConfigDef {
  key: string
  group: 'shopify' | 'email' | 'notifications' | 'payments' | 'whatsapp' | 'backup' | 'server'
  label: string
  secret?: boolean
  placeholder?: string
  hint?: string
}

export interface EnvConfigData {
  defs: EnvConfigDef[]
  values: Record<string, string>
  configured: Record<string, boolean>
}

export interface GstReportResult {
  summary: {
    taxable: number
    outputGst: number
    inputGst: number
    netGst: number
    itcUtilised: number
    /** Tax collected at source on bullion — a separate liability, not credit. */
    tcs: number
    cgst: number
    sgst: number
  }
  gstr1: {
    b2b: { invoices: number; taxable: number }
    b2c: { invoices: number; taxable: number }
    exports: { invoices: number; taxable: number }
    notes: { invoices: number; taxable: number }
    nilRated: { invoices: number; taxable: number }
  }
  monthly: Array<{ label: string; gst: number }>
  filing: Array<{ month: string; status: string; variant: 'success' | 'warning' }>
  gstin: string
}

export type PeriodKey = 'today' | 'week' | 'last7' | 'last30' | 'month' | 'lastMonth' | 'year' | 'custom'

/** The custom window chosen for the `custom` period (inclusive `YYYY-MM-DD`). */
export interface DateRange {
  start: string
  end: string
}

/** Query the dashboard endpoints with one page-wide range. */
export interface RangeQuery {
  period: PeriodKey
  start?: string
  end?: string
}

export interface KpiCardData {
  key: string
  label: string
  value: string
  trend?: Trend
  delta?: string
  deltaLabel?: string
  /** Label of the range the figures cover, e.g. "This Week". */
  rangeLabel?: string
  icon: string
  accent: 'teal' | 'green' | 'orange' | 'red' | 'blue' | 'slate' | 'champagne'
}

export interface SilverRate {
  purity: number
  rate: number
  previousRate: number
  updatedAt: string
  change: number
  changePercent: number
  currency: string
}

export interface SalesOverviewPoint {
  date: string
  label: string
  revenue: number
  orders: number
  /** Generated invoices in the bucket (KPI sparkline). */
  invoices?: number
  /** Gross profit on costed invoices in the bucket (KPI sparkline). */
  profit?: number
  /** Combined revenue/orders above, split by where the sale was made. */
  shopifyRevenue?: number
  shopifyOrders?: number
  erpRevenue?: number
  erpOrders?: number
}

export type SalesSourceKey = 'all' | 'shopify' | 'erp'

export interface SalesSourceMetrics {
  orders: number
  revenue: number
  aov: number
  customers: number
  paidOrders: number
  conversionRate: number
}

export interface SalesInsightTrend {
  orders: number[]
  revenue: number[]
  aov: number[]
  customers: number[]
  conversion: number[]
}

export interface SalesInsights {
  label: string
  previousLabel: string
  labels: string[]
  current: Record<SalesSourceKey, SalesSourceMetrics>
  previous: Record<SalesSourceKey, SalesSourceMetrics>
  trends: Record<SalesSourceKey, SalesInsightTrend>
}

export interface TopProduct {
  id: string
  name: string
  sku: string
  qty: number
  weight: number
  revenue: number
  image?: string | null
  icon: string
}

/** One bucket of the Order Summary grouped bars. */
export interface OrderSummaryPoint {
  label: string
  online: number
  inStore: number
  revenue: number
}

export interface OrderSummary {
  grain: 'week' | 'month' | 'year'
  label: string
  points: OrderSummaryPoint[]
}

/** A filled chart bucket (day, hour or month, per the page range). */
export interface DashboardSeriesPoint {
  date: string
  label: string
  value: number
  status?: string
}

/** Status split for the purchase/sales order donuts. */
export interface DashboardStatusSegment {
  status: string
  count: number
  value: number
}

export interface SupplierPaymentRow {
  id: string
  ref: string
  supplier: string
  purchaseStatus: string
  paymentStatus: string
  method: string
  total: number
  date: string | null
}

export interface SupplierPaymentsWidget {
  points: DashboardSeriesPoint[]
  rows: SupplierPaymentRow[]
}

export interface PurchaseOrderRow {
  id: string
  number: string
  supplier: string
  expectedDate: string | null
  status: string
  total: number
  date: string | null
}

export interface PurchaseOrdersWidget {
  segments: DashboardStatusSegment[]
  rows: PurchaseOrderRow[]
}

export interface CustomerPaymentRow {
  id: string
  ref: string
  customer: string
  invoice: string
  fulfillment: string
  paymentStatus: string
  method: string
  total: number
  date: string | null
}

export interface CustomerPaymentsWidget {
  points: DashboardSeriesPoint[]
  rows: CustomerPaymentRow[]
}

export interface SalesOrderRow {
  id: string
  number: string
  customer: string
  fulfillment: string
  status: string
  total: number
  date: string | null
}

export interface SalesOrdersWidget {
  segments: DashboardStatusSegment[]
  rows: SalesOrderRow[]
}

export interface RecentInvoiceRow {
  id: string
  number: string
  customer: string
  total: number
  paymentStatus: string
  status: string
  date: string | null
  platform: 'shopify' | 'erp'
}

export interface RecentInvoicesWidget {
  points: DashboardSeriesPoint[]
  statusPoints: DashboardSeriesPoint[]
  rows: RecentInvoiceRow[]
}

export interface ProfitMonthPoint {
  month: string
  revenue: number
  cogs: number
  grossProfit: number
  grossMargin: number
  expenses: number
  purchases: number
  returns: number
  uncostedLines: number
  netProfit: number
  invoices: number
}

export interface BestSellerRow {
  sku: string
  name: string
  variant: string | null
  qty: number
  revenue: number
  profit: number
}

export interface ProfitCostAnomaly {
  sku: string
  name: string
  costPrice: number
  sellingPrice: number
}

export interface ProfitAnalytics {
  months: ProfitMonthPoint[]
  totals: {
    revenue: number
    cogs: number
    grossProfit: number
    expenses: number
    netProfit: number
    returns: number
    uncostedLines: number
    grossMargin: number
  }
  bestSellers: BestSellerRow[]
  expenseBreakdown: Array<{ category: string; amount: number }>
  costAnomalies: ProfitCostAnomaly[]
  locationId: string | null
  basis: 'ex-gst'
  expensesAreCompanyWide: boolean
}

export interface PaymentStatusSegment {
  status: 'paid' | 'pending' | 'failed' | 'overdue' | 'refunded'
  label: string
  value: number
  count: number
}

export interface AgingBucket {
  key: 'current' | 'd1_30' | 'd31_60' | 'd60plus'
  label: string
  value: number
  count: number
}

export interface ReceivablesAging {
  buckets: AgingBucket[]
  total: number
  invoiceCount: number
  overdueTotal: number
  overdueCount: number
}

/** One expense category's total within the selected range. */
export interface ExpenseCategorySlice {
  category: string
  amount: number
  /** Share of the range's total expenses, in percent. */
  share: number
}

/** One bucket of the Financial Analytics chart series (aligned with the Sales
 * Overview buckets). Income is invoiced less returns for the bucket; expense
 * is recorded expenses for the same bucket. */
export interface FinancialPoint {
  key: string
  label: string
  date: string
  income: number
  expense: number
}

/** Receivable aging band — days past the effective due date (invoice due date,
 * or invoice date + 30 days when no due date is set). */
export interface FinancialAgingBand {
  key: 'current' | 'over30' | 'over60' | 'over90' | 'over120' | 'older'
  label: string
  value: number
  count: number
}

/** Point-in-time receivable picture (independent of the selected range):
 * every non-voided invoice's invoiced total, how much of it has been received
 * (successful payments), and how the still-open remainder is aging. */
export interface FinancialReceivable {
  paid: number
  outstanding: number
  credited?: number
  invoicedTotal: number
  invoiceCount: number
  aging: FinancialAgingBand[]
}

/** Range keys the Financial Analytics section can request on its own. */
export type FinancialRangeKey = 'last30' | 'last3m' | 'last6m' | 'last12m' | 'year'

/** Range-aware figures behind the dashboard Financial Analytics section. */
export interface FinancialSummary {
  label: string
  prevLabel: string
  sales: number
  returns: number
  invoiceCount: number
  netRevenue: number
  netRevenueDelta: string
  netRevenueTrend: Trend
  income: number
  expense: number
  expenseCount: number
  expenseDelta: string
  expenseTrend: Trend
  net: number
  expenses: ExpenseCategorySlice[]
  topExpense: ExpenseCategorySlice | null
  points: FinancialPoint[]
  receivable: FinancialReceivable
}

export interface AgingInvoice {
  id: string
  number: string
  customer: string
  date: string | null
  dueDate: string | null
  grandTotal: number
  /** Unpaid remainder (grand total net of successful payments) — what the bucket counts. */
  outstanding: number
  paymentStatus: string
  status: string
  daysOverdue: number
}

/** Preset windows of the dashboard Silver Rate History chart. */
export type SilverHistoryDays = 7 | 30 | 90

/** Selected tab: one of the presets or the custom date range. */
export type SilverHistoryWindow = SilverHistoryDays | 'custom'

/** Inclusive custom window for the Silver Rate History chart. */
export interface SilverHistoryRange {
  from: string
  to: string
}

/** One backfilled silver-rate point: `date` is an IST calendar day (YYYY-MM-DD). */
export interface SilverRatePoint {
  date: string
  rate: number
}

/** One step of a silver-rate update, as persisted by the backend (step_log). */
export interface SilverRateStepRecord {
  key: 'sync' | 'rate' | 'reprice' | 'match' | 'push'
  label: string
  status: 'done' | 'failed' | 'skipped'
  startedAt: string
  finishedAt: string
  detail?: string
  /** Failure text for a failed step ("Shopify sync failed: …"). */
  error?: string
}

/** Full record of one rate update (silver_rates.step_log). */
export interface SilverRateStepLog {
  startedAt: string
  finishedAt: string
  ok: boolean
  counts: { repriced: number; matched: number; pushed: number; skipped: number }
  steps: SilverRateStepRecord[]
}

/** A row of the silver rate history table (audit-enriched). */
export interface SilverRateRow {
  id: string
  rate: number
  previousRate: number | null
  updatedAt: string | null
  change: number | null
  changePercent: number | null
  updatedBy: string | null
  /** manual | auto | approval (null on legacy rows) */
  source: string | null
  /** synced | skipped | failed (null on legacy rows) */
  syncStatus: string | null
  approvedBy: string | null
  /** Per-step record of this update; null on rows from before step tracking. */
  stepLog?: SilverRateStepLog | null
}

/** Staff silver-rate change request awaiting admin approval. */
export interface SilverRateRequestRow {
  id: string
  rate: number | null
  previousRate: number | null
  status: 'pending' | 'approved' | 'rejected'
  syncFirst: boolean
  requestedBy: string | null
  requestedByRole: string | null
  requestedAt: string | null
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  resultNote: string | null
}

export interface SilverRateRequestsResponse {
  isApprover: boolean
  requests: SilverRateRequestRow[]
}

export interface SilverRateUpdateResult {
  ok: boolean
  rate: number
  previousRate: number
  affected: number
  matched: number
  updated: number
  skipped: number
  errors: string[]
  message?: string
  steps?: Array<{ key: string; label: string; status: 'done' | 'failed' | 'skipped'; detail?: string }>
}

/** Submitting a rate change either applies it directly or queues a request. */
export type SilverRateSubmitResponse =
  | ({ direct: true } & SilverRateUpdateResult)
  | { direct: false; ok: true; request: SilverRateRequestRow; message: string }

/** Live progress of an in-flight silver-rate apply (polled by the wizard). */
export interface SilverRateProgress {
  running: boolean
  phase: 'idle' | 'syncing' | 'repricing' | 'matching' | 'pushing' | 'done'
  label: string
  done: number
  total: number
  startedAt: string | null
  error: string | null
}

export interface SilverRateAutoStatus {
  enabled: boolean
  nextRunAt: string
  lastRunAt: string | null
  lastResult: 'success' | 'failed' | 'skipped' | null
  lastRate: number | null
  lastError: string | null
  fetching: boolean
  /** Configured run days/time for the auto-update (Asia/Kolkata). */
  schedule: { days: number[]; time: string }
  apiUrlConfigured: boolean
  /** Always true — staff rate changes cannot bypass approval. */
  approvalRequired: boolean
  /** Admin / Super Admin: may apply rate changes and fetch the spot rate. */
  isApprover: boolean
}

/** A one-off rate change queued from the Silver Rate page (pending only). */
export interface PendingRateChange {
  id: string
  /** New 92.5% silver rate in ₹/gm. */
  rate: number
  /** When it applies — ISO-8601 instant (displayed in IST). */
  applyAt: string
  requestedBy: string | null
  /** Optional short reason shown on the queued row ("weekend rate"). */
  note?: string | null
}

export interface LowStockItem {
  id: string
  product: string
  sku: string
  stock: number
  reorderLevel: number
  status: 'critical' | 'low'
}

export interface InventoryLocation {
  id: string
  name: string
  type: 'store' | 'warehouse' | 'workshop'
  city: string
  manager: string
  /**
   * The EXISTING Shopify location this ERP stock location mirrors stock to —
   * stored as Shopify's numeric location id (never a name). Null = unmapped.
   */
  shopifyLocationId?: string | null
}

/**
 * Location-wise availability for one product/variant (GET
 * /db/bookings/stock-by-location). One row PER STORE — never pre-combined —
 * so the booking form can show each store separately.
 */
export interface LocationStockAvailability {
  locations: Array<{ locationId: string; name: string; available: number }>
  /**
   * Sum of the rows above — INFORMATIONAL ONLY. Bookings never allocate
   * across stores, so no caller may treat this as stock at any one store.
   */
  combined: number
}

/** One stored allocation row (booking_allocations) — a planning record. */
export interface BookingAllocation {
  id: string
  orderId: string
  lineIndex: number
  /**
   * Stable booking-line identity (Phase 4). NULL only on Phase-3 rows written
   * before this column existed — those resolve by line_index + identity.
   */
  lineId?: string | null
  productId: string
  variantId: string | null
  /** The line's own SKU (the variant SKU when a variant is allocated). */
  sku: string
  locationId: string
  quantity: number
  createdAt: string | null
  /** Set when fulfilled: the invoice this allocation became part of. */
  invoiceId?: string | null
  fulfilledAt?: string | null
}

/** Derived per-line allocation state (never stored). */
export interface BookingAllocationLine {
  lineIndex: number
  title: string
  sku: string
  productId: string | null
  variantId: string | null
  /** False for hand-typed lines: no catalogue identity, nothing to allocate. */
  tracked: boolean
  required: number
  allocated: number
  remaining: number
  status: 'unallocated' | 'partial' | 'fully'
}

/** GET/PUT /db/bookings/:id/allocations response. */
export interface BookingAllocationSummary {
  status: 'unallocated' | 'partial' | 'fully'
  lines: BookingAllocationLine[]
  allocations: BookingAllocation[]
  /** CURRENT availability per saved allocation — surfaces post-save shortages. */
  availability: Array<{ allocationId: string; available: number }>
  /** Prefill hint only (booking's own store; legacy NULL → default). */
  suggestedLocationId: string | null
}

/** One location that already exists on the connected Shopify store. */
export interface ShopifyStoreLocation {
  shopifyLocationId: string
  name: string
  gid: string
}

/** Per-location aggregates shown on the locations list. */
export interface LocationStockSummary {
  products: number
  quantity: number
  valueAtCost: number
}

/** How a pricing collection's products are priced. */
export type CollectionPricingType = 'silver' | 'fixed'

/**
 * Inventory pricing collection (Inventory → Collections & Categories).
 * `id` is the stable identity; `name` is only the display label, so renaming
 * "Other Products" never changes what the collection refers to.
 */
export interface ProductCollection {
  id: string
  name: string
  pricingType: CollectionPricingType
  /** Silver Jewels is the immutable, silver-rate-priced system collection. */
  isSystem: boolean
  categoryCount: number
  productCount: number
  createdAt?: string | null
  updatedAt?: string | null
}

/** A category inside a pricing collection, with its future SKU prefix. */
export interface ProductCategory {
  id: string
  collectionId: string
  name: string
  /** Uppercase 2–5 letter SKU prefix, unique across every collection (RNG). */
  prefix: string
  productCount: number
  createdAt?: string | null
  updatedAt?: string | null
}

export type TransferStatus = 'pending' | 'in-transit' | 'received' | 'cancelled'

/** One end of a transfer route as the API resolves it (null = removed). */
export interface TransferLocationRef {
  id: string
  name: string
  type: string | null
  city: string | null
}

export interface StockTransfer {
  id: string
  number: string
  from: string
  to: string
  product: string
  /** The SKU of what is actually moving — the variant's SKU when one is set. */
  sku: string
  /** The exact variant moved; null on transfers created before variant selection. */
  variantId?: string | null
  /** Resolved variant name for display; null for an unattributed/product-level transfer. */
  variantTitle?: string | null
  variantSku?: string | null
  qty: number
  weight: number
  initiatedBy: string
  /** Display name for initiatedBy (a user id); resolved server-side. */
  initiatedByName?: string | null
  status: TransferStatus
  date: string
  /** Quantity counted on arrival. Undefined when received in full. */
  receivedQty?: number
  /** receivedQty - qty. Negative is short in transit, positive is an overage. */
  variance?: number
  /** Resolved endpoints; absent on older payloads, resolved client-side. */
  fromLocation?: TransferLocationRef | null
  toLocation?: TransferLocationRef | null
}

/** One ledger entry of a transfer's dispatch/receive/cancel trail. */
export interface TransferHistoryEntry {
  id: string
  type: string
  qty: number
  stockAfter: number | null
  /** The variant these units moved; null on rows written before it existed. */
  variantId?: string | null
  locationId: string | null
  locationName: string | null
  note: string | null
  by: string | null
  byName: string | null
  date: string
}

/** GET /db/inventory/transfers/:id — the full detail view payload. */
export interface StockTransferDetail extends StockTransfer {
  productName?: string | null
  initiatedByName?: string | null
  dispatch?: { at: string; by: string | null; byName: string | null } | null
  receive?: { at: string; by: string | null; byName: string | null; qty: number; note: string | null } | null
  cancel?: { at: string; by: string | null; byName: string | null } | null
  /** Which location holds the goods right now (inTransit = neither). */
  owner?: { locationId: string | null; name: string | null; inTransit: boolean }
  history?: TransferHistoryEntry[]
}

export interface StockCategory {
  category: string
  products: number
  qty: number
  weight: number
  value: number
}

/**
 * A product-level balance no variant has claimed. `variants` lists the
 * variants that COULD claim it; empty means the product has none at all (which
 * is legitimate, not an anomaly).
 */
export interface UnattributedBalance {
  productId: string
  productName: string
  productSku: string
  locationId: string
  locationName: string | null
  qty: number
  variants: Array<{ id: string; title: string; sku: string; stock: number }>
}

/**
 * A balance whose product row no longer exists. Preserved exactly as found —
 * reported for a human to judge, never moved, deleted or re-attached.
 */
export interface OrphanedBalance {
  productId: string
  variantId: string | null
  locationId: string
  locationName: string | null
  qty: number
  movements: number
  note: string
}

export interface StockConsistencyMismatch {
  productId: string
  productSku?: string
  variantId?: string
  variantSku?: string
  kind: 'rollup' | 'variant-mirror'
  productStock?: number
  variantStock?: number
  ledgerTotal: number
  /** For a rollup mismatch: how much of the ledger is unattributed. */
  unattributed?: number
  note: string
}

/** GET /db/inventory/stock-anomalies — report only, nothing is changed. */
export interface StockAnomalies {
  unattributed: UnattributedBalance[]
  productLevel: UnattributedBalance[]
  orphaned: OrphanedBalance[]
  consistency: { ok: boolean; mismatches: StockConsistencyMismatch[]; preLedger: number }
  totals: {
    attributedUnits: number
    unattributedUnits: number
    productLevelUnits: number
    orphanedUnits: number
    ledgerUnits: number
  }
}

export type ActivityType =
  | 'silver-rate'
  | 'shopify-import'
  | 'invoice'
  | 'payment'
  | 'product'
  | 'sync'
  | 'user'
  | 'purchase'

export interface Activity {
  id: string
  type: ActivityType
  title: string
  detail?: string
  actor: string
  time: string
}

export interface AnalyticsStat {
  label: string
  value: string
  delta?: string
  trend?: Trend
  rangeLabel?: string
  prevLabel?: string
}

/** Revenue rolled up by product category. */
export interface TopCategory {
  category: string
  qty: number
  weight: number
  revenue: number
}

/**
 * Add Product form preferences stored in products.setup (one jsonb value).
 * Mirrors backend/src/lib/productSetup.ts; null/absent = the form's defaults.
 */
export interface ProductSetup {
  localLanguage: string
  shortName: string
  pDependType: string
  subCategory: string
  brandName: string
  modelNo: string
  cess: number | null
  additionalCessAmount: number | null
  purchaseBy: 'mrp' | 'cost'
  mrpMargin: number | null
  mrp: number | null
  salesMargin: number | null
  wholesaleMargin: number | null
  wholesaleRate: number | null
  rateValidation: boolean
  multiPrice: boolean
  fixedMargin: boolean
  batchExpiry: boolean
  looseItem: boolean
  weighScaleIntegration: boolean
  unitType: 'small' | 'middle' | 'big'
  bigUnit: string
  middleUnit: string
  smallUnit: string
  conversionBig: number | null
  conversionMiddle: number | null
  floor: string
  bin: string
  /** The General tab's storage "Section" — distinct from the product's Section. */
  storageSection: string
  shelf: string
  height: number | null
  width: number | null
  length: number | null
  billType: string
  stockStatus: 'REGULAR' | 'INACTIVE'
  ecommEnabled: boolean
  decimalRequired: number
  tagNumber: boolean
  outOfStock: boolean
  topDeals: boolean
  agentCommission: number | null
  points: number | null
  pointsRequired: boolean
  /** Pre-tax purchase base cost. Purchases must not rewrite this. */
  purBaseCost?: number | null
  /** Weighted-average purchase cost, updated when a purchase is saved. */
  avgPurCost?: number | null
  /** Add Product form: Adjustable Size product type (hides Options & variants). */
  adjustableSize: boolean
  /** Product size; automatically "Free Size" when Adjustable Size is selected. */
  size: string
}

export interface Product {
  id: string
  name: string
  sku: string
  /**
   * Unique Code 128 barcode generated on the backend at product creation and
   * printed/scanned on labels. Preserved on edit; legacy rows without one fall
   * back to their SKU for labels and scanning.
   */
  barcode?: string | null
  huid?: string | null
  category: string
  collection: string
  /**
   * Stable link to the pricing collection (collections.id). `collection` stays
   * the display name; the id decides the pricing model (silver-rate vs fixed).
   */
  collectionId?: string | null
  /** Stable link to the category row (product_categories.id) whose prefix mints new SKUs. */
  categoryId?: string | null
  purity: number
  grossWeight: number
  stoneWeight: number
  netWeight: number
  makingCharge: number
  gst: number
  hsn: string
  supplier: string
  /** Id of the linked supplier record, when the product was linked to one. */
  supplierId?: string | null
  silverRate: number
  sellingPrice: number
  /**
   * Piece Rate Product: sellingPrice is a fixed price per piece rather than a
   * silver-rate calculation. Silver-rate changes and Shopify syncs never
   * recompute or overwrite it.
   */
  pieceRateProduct?: boolean | null
  /** Fixed piece rate (₹/pc) used when pieceRateProduct is set. */
  fixedPieceRate?: number | null
  /** Weighted-average unit cost, maintained from purchase invoices. */
  costPrice?: number | null
  compareAtPrice?: number | null
  stock: number
  reorderLevel: number
  shopifyStatus: 'synced' | 'pending' | 'not-listed' | 'error' | 'deleted_on_shopify' | null
  shopifyId?: string
  status: 'active' | 'inactive' | 'draft' | null
  image?: string | null
  images?: string[] | null
  vendor?: string | null
  productType?: string | null
  description?: string | null
  tags?: string | null
  trackInventory?: boolean
  chargeOnTax?: boolean
  /**
   * Shopify-style option definitions: [{ name: 'Size', values: ['Small', 'Large'] }].
   * Each option-value combination is a ProductVariant row; null/empty = simple product.
   */
  options?: ProductOption[] | null
  /**
   * Add Product form preferences (local language, short name, margins, unit
   * conversions, store location hints). Stored as one validated jsonb value;
   * null/absent means the form's defaults.
   */
  setup?: ProductSetup | null
  /**
   * Variants of this product, when the product-variant feature has expanded
   * the product. Absent or empty means the flat single-SKU product that the
   * rest of the ERP still assumes; consumers must treat that as "no variants".
   * Invoice/order flows read this through lib/productVariants, which
   * normalizes defensively; catalog screens read `options` + the variant rows.
   */
  variants?: ProductVariant[] | null
  createdAt: string
}

/** One option definition on a product (Shopify's product options, max 3). */
export interface ProductOption {
  name: string
  values: string[]
}

/**
 * One option-value combination of a product, with its own codes and stock.
 * Fields the invoice-flow adapter (lib/productVariants) does not supply are
 * optional so a normalized foreign wire shape satisfies this type too.
 */
export interface ProductVariant {
  id: string
  /** Parent product id on catalog rows; absent on foreign wire shapes. */
  productId?: string | null
  /** "Small / Red" — the option values joined in option-definition order. */
  title?: string | null
  /** Option summary (e.g. "16in / Gold"); falls back to the SKU when absent. Legacy alias of `title`. */
  name?: string | null
  /** Aligned with Product.options: ['Small', 'Red']. */
  optionValues?: string[] | null
  sku: string
  /** Unique Code 128 barcode for this stock-tracked variant (backend-generated). */
  barcode?: string | null
  /** Effective price (base + add-on) as persisted by the variant save. */
  sellingPrice?: number | null
  /**
   * "Add to price (₹)" for a real option row: 0 = base, 200 = base + ₹200.
   * Kept separate from the effective `sellingPrice` so a silver-rate reprice
   * can rebuild base + add-on without losing the delta. Legacy rows without
   * the column are read via `variantAddOn()`'s fallback.
   */
  priceAdjustment?: number | null
  compareAtPrice?: number | null
  costPrice?: number | null
  grossWeight?: number | null
  /** Per-variant making charge (₹/g) for independently priced rows. */
  makingCharge?: number | null
  /** Per-variant GST % (defaults to the product's GST %). */
  gst?: number | null
  stock?: number | null
  reorderLevel?: number | null
  status?: string | null
  createdAt?: string | null
  /** Shopify ProductVariant id (numeric or gid:// form) for order sync. */
  shopifyVariantId?: string | number | null
}

export interface Invoice {
  id: string
  number: string
  shopifyOrder: string
  /** Tags from the linked sales order, used to keep ERP sales marked Manual. */
  orderTags?: string | null
  /** ERP reference of the linked sales order, e.g. MO-202701-123456. */
  orderInternalId?: string | null
  customer: string
  customerEmail: string
  customerPhone?: string
  customerAddress?: string
  customerCity?: string
  customerState?: string
  customerPincode?: string
  customerGstin?: string
  /** DB column name on sales_invoices; the API returns this key. */
  buyerGstin?: string | null
  customerStateCode?: string
  items: InvoiceItem[]
  silverValue: number
  makingCharge: number
  subtotal: number
  gst: number
  gstAmount: number
  discount: number
  grandTotal: number
  paymentMethod: string
  paymentStatus: 'paid' | 'partial' | 'pending' | 'failed' | 'refunded'
  paymentId?: string
  /** Latest Razorpay payment link for this invoice (null on legacy rows). */
  paymentLinkId?: string | null
  // 'partially_returned' / 'fully_returned' are derived by the backend return
  // endpoint from per-line returned quantities — never set manually.
  status: 'paid' | 'draft' | 'issued' | 'overdue' | 'cancelled' | 'refunded' | 'partially_returned' | 'fully_returned'
  date: string
  dueDate?: string | null
  /** GST e-invoice fields, present once an IRN has been generated. */
  irn?: string | null
  irnDate?: string | null
  qrCode?: string | null
  businessName?: string
  businessGstin?: string
  businessAddress?: string
  businessPhone?: string
  businessEmail?: string
  /** Random token for the public invoice link. Absent on older invoices. */
  publicToken?: string | null
  salesperson?: string | null
  billType?: 'tax' | 'estimate' | string | null
  oldSilverValue?: number | null
  paidAmount?: number | null
}

export interface InvoiceItem {
  product: string
  sku: string
  /** Variant "Add to price (₹)" carried onto the line, when one was set. */
  priceAdjustment?: number | null
  hsn?: string
  qty: number
  weight: number
  silverRate: number
  makingCharge: number
  makingValue?: number | null
  silverValue?: number | null
  tax: number
  amount: number
  /** Rupee discount on this line. The header discount already includes it. */
  discount?: number | null
  /** Hallmark HUID captured when the invoice was raised. */
  huid?: string | null
  /**
   * The store this line's units were fulfilled from (Phase 4). Present on new
   * invoices that moved stock — a booking line split across stores becomes one
   * item per store; NULL on historical invoices ("legacy: resolve as before").
   */
  locationId?: string | null
  /** The booking line this item fulfils (Phase 4) — NULL unless booked. */
  bookingLineId?: string | null
  /** The exact allocation this item consumed (Phase 4). */
  bookingAllocationId?: string | null
}

export interface SalesOrderLineItem {
  /**
   * Stable line identity for catalogue-tracked booking lines (Phase 4) —
   * assigned on create/edit/first allocation, inherited through supported
   * edits, so allocations and invoice items can point at the exact line.
   * Absent on hand-typed lines and on pre-Phase-4 rows until edited.
   */
  id?: string
  title: string
  sku?: string
  quantity: number
  price: number
  /** Catalogue product the line points at — absent on hand-typed lines. */
  productId?: string
  /**
   * The exact `product_variants` row the line sells, when the product has
   * variants. NULL/absent = the product itself (a flat single-SKU line); the
   * line's `sku` is then the variant's own code.
   */
  variantId?: string
  /** Variant "Add to price (₹)" snapshotted on the line, when one was set. */
  priceAdjustment?: number | null
  /** Weight per piece (g) snapshotted on the line. */
  netWeight?: number | null
  /** Total line weight (g) = quantity × weight per piece (or a manual override). */
  weight?: number | null
  /** Making charge per gram snapshotted on the line. */
  makingCharge?: number | null
  silverRate?: number | null
  silverValue?: number | null
  makingValue?: number | null
  amount?: number | null
}

/** Where an order sits in the ERP pipeline, derived from Shopify + ERP state. */
export type PipelineStage =
  | 'open'
  | 'in_progress'
  | 'unfulfilled'
  | 'partially_fulfilled'
  | 'fulfilled'
  | 'cancelled'
  | 'archived'

export interface OrderSyncStatus {
  configured: boolean
  lastSyncedAt: string | null
  syncedRecently: number
  counts: Record<PipelineStage | 'all', number>
  lastError: { at: string | null; message: string | null; action: string | null } | null
  stages: PipelineStage[]
}

/** One still-fulfillable Shopify fulfillment-order line. */
export interface FulfillmentPlanLine {
  fulfillmentOrderId: string
  fulfillmentOrderLineItemId: string
  sku: string
  name: string
  remaining: number
  total: number
}

export interface ShopifyOrderState {
  ok: boolean
  error?: string
  orderGid?: string
  orderName?: string
  currency?: string
  financialStatus?: string | null
  fulfillmentStatus?: string | null
  cancelledAt?: string | null
  closedAt?: string | null
  tracking?: { number: string | null; company: string | null; url: string | null }
  fulfillments?: Array<{ id: string; status: string; tracking: { number: string | null; company: string | null; url: string | null } | null }>
  lines?: FulfillmentPlanLine[]
}

export interface OrderActionResult {
  ok: boolean
  error?: string
  message?: string
  changed?: string[]
  order?: {
    cancelledAt: string | null
    closedAt?: string | null
    financialStatus?: string | null
    fulfillmentStatus?: string | null
  }
}

export interface ReconcileResult {
  ok: boolean
  checked: number
  updated: number
  unchanged: number
  missing: number
  errors: string[]
  checkedAt: string
}

export interface SalesOrder {
  id: string
  shopifyId: string
  internalId: string
  customer: string
  customerEmail?: string | null
  customerPhone?: string | null
  customerShopifyId?: string | null
  value: number
  payment: 'paid' | 'pending' | 'refunded'
  fulfillment: 'unfulfilled' | 'partial' | 'fulfilled' | 'processing' | 'returned'
  invoice: string | null
  status: OrderStatus
  date: string
  items: number
  tags?: string | null
  currency?: string | null
  discount?: number | null
  lineItems?: SalesOrderLineItem[] | null
  billingAddress?: Record<string, string> | null
  shippingAddress?: Record<string, string> | null
  isBooking?: boolean | null
  advancePaid?: number | null
  /**
   * ACTUAL advance cash the payment ledger holds for this booking (collections
   * minus real refunds) — what `GET /db/bookings` reports so statistics show
   * cash, not terms. Falls back to `advancePaid` for bookings that predate the
   * ledger. Phase 5.1.
   */
  advanceCollected?: number | null
  /**
   * What a CANCELLED booking still holds in the ledger and an operator may
   * refund explicitly (`POST /db/bookings/:id/refund-advance`). 0 on active or
   * converted bookings, and on history the ledger never recorded. Phase 5.1.
   */
  advanceRefundable?: number | null
  /** Latest Razorpay payment link for this booking (null on legacy rows). */
  paymentLinkId?: string | null
  /** Booking-form fields (nullable on rows that predate them). */
  note?: string | null
  /** When the customer expects the booking delivered (date-only). */
  expectedDelivery?: string | null
  /** GST rate (%) the booking was taken at; null = the store settings rate. */
  gst?: number | null
  /**
   * The single store this booking sells from. Null on legacy rows — they have
   * always converted against the default store — never a display name.
   */
  locationId?: string | null
  /**
   * Σ allocated quantities across `booking_allocations` — COMPUTED by
   * `GET /db/bookings`, never a column. 0 when the booking has no allocation
   * records (every legacy/single-store booking).
   */
  allocated?: number
  /** Authoritative Shopify state, kept separate from the ERP pipeline status. */
  shopifyGid?: string | null
  shopifyFinancialStatus?: string | null
  shopifyFulfillmentStatus?: string | null
  trackingNumber?: string | null
  trackingCompany?: string | null
  trackingUrl?: string | null
  cancelledAt?: string | null
  closedAt?: string | null
  shopifySyncedAt?: string | null
  /** Server-derived pipeline stage (see deriveStage in shopifyOrderPipeline). */
  pipelineStage?: PipelineStage
}

export type OrderStatus =
  | 'imported'
  | 'confirmed'
  | 'processing'
  | 'fulfilled'
  | 'cancelled'
  | 'returned'
  | 'refunded'

export interface OrderEvent {
  id: string
  orderId: string
  event: string
  details: string | null
  actor: string | null
  createdAt: string
}

export interface Customer360 {
  customer: string
  totalOrders: number
  lifetimeValue: number
  outstanding: number
  lastOrder: string | null
  lastInvoice: string | null
  orders: SalesOrder[]
  invoices: Array<Pick<Invoice, 'id' | 'number' | 'customer' | 'grandTotal' | 'paymentStatus' | 'status' | 'date'>>
  payments: Array<{ id: string; ref: string | null; invoice: string | null; amount: number | null; method: string | null; date: string | null }>
}

export interface OrderFullDetail {
  order: Record<string, unknown>
  items: Array<Record<string, unknown>>
  invoice: {
    id: string
    number: string
    grandTotal: string | number | null
    subtotal: string | number | null
    gstAmount: string | number | null
    paymentStatus: string | null
    paymentMethod: string | null
    status: string | null
    date: string | null
    dueDate: string | null
  } | null
  payments: Array<{ id: string; ref: string | null; amount: string | number | null; method: string | null; gateway: string | null; status: string | null; date: string | null }>
  shipment: {
    id: string
    courier: string | null
    trackingNumber: string | null
    status: string
    dispatchedAt: string | null
    expectedDelivery: string | null
    deliveredAt: string | null
    notes: string | null
  } | null
  events: Array<{ id: string; event: string; details: string | null; actor: string | null; createdAt: string }>
  customer: Record<string, unknown> | null
  contact: {
    name: string | null
    email: string | null
    phone: string | null
    address: string | null
    city: string | null
    state: string | null
    pincode: string | null
  }
}

export interface ReorderSuggestion {
  id: string
  name: string
  sku: string
  supplier: string | null
  stock: number
  reorderLevel: number
  sold90d: number
  weeklyVelocity: number
  weeksOfCover: number
  suggestedQty: number
  priority: 'urgent' | 'soon' | 'ok'
}

/** Age bands for stock that is still on hand. 180+ is the unbounded last band. */
export type StockAgingBucketKey = 'd0_30' | 'd31_60' | 'd61_90' | 'd91_180' | 'd180_plus'

export interface StockAgingRow {
  id: string
  name: string
  sku: string
  category: string
  quantity: number
  /** Alias of `quantity`, matching the product field used elsewhere. */
  stock: number
  /** FIFO date the oldest remaining unit entered stock (ISO), or null. */
  stockEntryDate: string | null
  /** Newest non-cancelled sale across invoices and order line items (ISO). */
  lastSoldDate: string | null
  daysInStock: number
  agingBucket: StockAgingBucketKey
  agingStatus: string
  stockValue: number
}

export interface StockAgingBucket {
  key: StockAgingBucketKey
  label: string
  tone: 'success' | 'info' | 'warning' | 'danger' | 'muted'
  count: number
  quantity: number
  value: number
}

export interface StockAgingResponse {
  generatedAt: string
  data: StockAgingRow[]
  buckets: StockAgingBucket[]
  totals: {
    products: number
    quantity: number
    value: number
    neverSold: number
  }
  filters: {
    q: string
    category: string
    bucket: StockAgingBucketKey | ''
  }
}

export interface SyncLog {
  id: string
  entity: 'Order' | 'Product' | 'Inventory' | 'Customer' | 'Price' | 'Payment'
  shopifyId: string
  direction: 'in' | 'out'
  action: string
  status: 'success' | 'failed' | 'pending' | 'skipped'
  time: string
  error?: string
  retry?: boolean
}

export interface Supplier {
  id: string
  name: string
  contact: string
  phone: string
  alternatePhone?: string | null
  email?: string | null
  /** 15-character GSTIN, upper-cased. Null when the supplier is unregistered. */
  gstin?: string | null
  city: string
  address?: string | null
  status: 'active' | 'inactive'
  outstanding: number
}

/** One supplier plus the purchase balance, not the stored outstanding column. */
export interface SupplierBalance extends Omit<Supplier, 'outstanding'> {
  invoicedTotal: number
  paid: number
  credits: number
  outstanding: number
  invoiceCount: number
}

export interface SupplierSummary {
  supplierCount: number
  activeCount: number
  invoicedTotal: number
  paid: number
  credits: number
  outstanding: number
  invoiceCount: number
  suppliers: SupplierBalance[]
}

/** One saved product line on a supplier bill. Purity and making charge are not stored. */
export interface SupplierViewPurchaseLine {
  invoiceId: string
  billNo: string
  date: string | null
  status: string
  product: string
  sku: string
  qty: number
  weight: number
  purity: null
  rate: number
  makingCharge: null
  taxable: number
  cgst: number
  sgst: number
  igst: number
  gstType: 'IGST' | 'CGST + SGST' | ''
  total: number
  returnedQty: number
  paid: number
  balance: number
}

export interface SupplierViewReturnLine {
  returnId: string
  returnNo: string
  date: string | null
  status: string
  counts: boolean
  invoiceNumber: string
  product: string
  sku: string
  qty: number
  weight: number
  reason: null
  amount: number
}

export interface SupplierViewPayment {
  paymentId: string
  date: string | null
  invoiceNumber: string
  mode: string
  reference: string
  amount: number
}

export interface SupplierPurchases {
  supplier: {
    id: string
    name: string
    phone: string
    gstin: string | null
    address: string
    status: 'active' | 'inactive'
  }
  purchases: SupplierViewPurchaseLine[]
  returns: SupplierViewReturnLine[]
  payments: SupplierViewPayment[]
  summary: {
    totalPurchase: number
    totalReturn: number
    netPurchase: number
    totalPaid: number
    outstanding: number
    supplierCredit: boolean
    purchasedQty: number
    purchasedWeight: number
    returnedQty: number
    returnedWeight: number
  }
}

export interface SupplierLedgerLine {
  date: string | null
  kind: 'opening' | 'invoice' | 'payment' | 'return'
  particular: string
  ref: string
  debit: number
  credit: number
  balance: number
}

export interface SupplierLedger {
  supplier: { id: string; name: string }
  invoicedTotal: number
  paid: number
  credits: number
  outstanding: number
  invoiceCount: number
  opening: number
  closing: number
  lines: SupplierLedgerLine[]
}

/** One bought line on a purchase invoice — cost is rate × weight. */
export interface PurchaseInvoiceItem {
  id?: string
  product: string
  sku: string
  /** Catalogue identity of the line — null on hand-typed and legacy rows. */
  productId?: string | null
  /** The variant received; null = the product itself (flat line). */
  variantId?: string | null
  qty: number
  weight: number
  rate: number
  cost: number
  tax: number
  amount: number
}

export interface PurchaseInvoice {
  id: string
  number: string
  supplier: string
  items: number
  qty: number
  weight: number
  rate: number
  cost: number
  tax: number
  total: number
  status: 'paid' | 'partial' | 'pending' | 'cancelled'
  date: string
  /** How much has been paid against the invoice so far. */
  paidAmount?: number
  /** total − paidAmount; what is still owed. */
  balance?: number
  supplierGstin?: string | null
  supplierState?: string | null
  /** Input GST split: same-state buys split into CGST + SGST, others are IGST. */
  cgst?: number
  sgst?: number
  igst?: number
  /** Tax collected at source on bullion purchases (194Q). */
  tcsRate?: number
  tcsAmount?: number
}

/** A purchase invoice plus its line items and live balance. */
export interface PurchaseInvoiceDetail extends PurchaseInvoice {
  /** `items` on the invoice row is a count, so lines live under their own key. */
  lines: PurchaseInvoiceItem[]
  paidAmount: number
  balance: number
  supplierGstin: string | null
  supplierState: string | null
  cgst: number
  sgst: number
  igst: number
  tcsRate: number
  tcsAmount: number
}

/** Payload for creating a purchase invoice — items are required so stock moves. */
export interface PurchaseInvoiceInput {
  number: string
  supplier: string
  date?: string
  status?: string
  /** Amount already paid. Pending is 0, paid is the full payable, partial is in between. */
  paidAmount?: number
  supplierGstin?: string | null
  /** Cash, Card, UPI, Bank, or Credit. */
  paymentMethod?: string | null
  /** Card number, UPI transaction id, or bank account number. */
  paymentDetail?: string | null
  /** Bank IFSC when the method is Bank. */
  paymentIfsc?: string | null
  /** Supplier invoice number, kept apart from our bill number. */
  invoiceNumber?: string | null
  /** 0 disables TCS; otherwise a percentage of the pre-tax value. */
  tcsRate?: number
  /** The store the goods were received into; absent = the main store. */
  locationId?: string
  items: Array<{
    product: string
    sku: string
    /** Catalogue identity — null on hand-typed and legacy lines. */
    productId?: string | null
    /** The variant received; null = the product itself (flat line). */
    variantId?: string | null
    qty: number
    weight: number
    rate: number
    /** Line cost before GST; the server derives it from weight × rate when absent. */
    cost?: number
    tax: number
  }>
}

/** Outstanding balance for one supplier, split by how overdue it is. */
export interface SupplierDue {
  supplier: string
  invoiceCount: number
  /** Alias of invoiceCount kept for older callers. */
  count?: number
  total: number
  paid: number
  balance: number
  oldestDate: string | null
  /**
   * Aging buckets, matching the receivables aging used elsewhere: `current` is
   * not yet due, then 1–30, 31–60 and 60+ days overdue.
   */
  current: number
  d1_30: number
  d31_60: number
  d60plus: number
}

export interface SupplierAgingTotals {
  current: number
  d1_30: number
  d31_60: number
  d60plus: number
}

export interface SupplierDuesResponse {
  dues: SupplierDue[]
  total: number
  aging: SupplierAgingTotals
  supplierCount: number
}

/** An open (not yet fully paid) invoice for one supplier. */
export interface SupplierOpenInvoice {
  id: string
  number: string
  date: string | null
  total: number
  paidAmount: number
  balance: number
  ageDays: number
}

/** Where one payment went across the invoices it settled. */
export interface SupplierAllocation {
  id?: string
  paymentId?: string
  invoiceId: string
  invoiceNumber: string
  amount: number
}

/** A row in the supplier payment ledger. */
export interface SupplierPayment {
  id: string
  ref: string
  amount: number
  method: string
  date: string | null
  note: string | null
  allocations: SupplierAllocation[]
}

export interface SupplierDuesDetail {
  supplier: string
  invoices: SupplierOpenInvoice[]
  outstanding: number
  payments: SupplierPayment[]
}

/** One ordered line on a purchase order. */
export interface PurchaseOrderItem {
  id?: string
  product: string
  sku: string
  /** Catalogue identity of the line — null on hand-typed and legacy rows. */
  productId?: string | null
  /** The variant ordered; null = the product itself (flat line). */
  variantId?: string | null
  qty: number
  weight: number
  rate: number
  amount: number
}

export interface PurchaseOrder {
  id: string
  number: string
  supplier: string
  supplierId?: string | null
  items: number
  qty: number
  weight: number
  /** Line-item subtotal, before GST and discount. */
  value: number
  /** GST rate in percent (defaults to 3). */
  gst?: number | null
  gstAmount?: number | null
  discount?: number | null
  /** value + gstAmount − discount. */
  grandTotal?: number | null
  notes?: string | null
  expectedDate?: string | null
  status: 'open' | 'received' | 'cancelled' | 'draft' | 'closed'
  date: string
  lines?: PurchaseOrderItem[]
}

export interface SalesReturn {
  id: string
  number: string
  order: string
  customer: string
  items: number
  amount: number
  /** `processed` is what the invoice return workflow writes for a credit note. */
  status: 'pending' | 'approved' | 'refunded' | 'rejected' | 'processed'
  date: string
}

/** How IRNs get generated: never, per invoice, or on every new invoice. */
export type EInvoiceMode = 'off' | 'manual' | 'automatic'

export interface EInvoiceStatus {
  mode: EInvoiceMode
  provider: string
  gatewayConfigured: boolean
  status: 'generated' | 'pending' | 'disabled'
  irn: string | null
  irnDate: string | null
  qrCode: string | null
}

export type SalesFollowUpKind = 'quotation' | 'quotation-expiring' | 'order' | 'booking' | 'booking-advance'

/** Something in the sales pipeline that needs a person to chase it. */
export interface SalesFollowUp {
  kind: SalesFollowUpKind
  id: string
  customer: string | null
  reference: string
  detail: string
  value: number
  ageDays: number
  dueAt: string | null
  href: string
}

export interface SalesFollowUpSummary {
  total: number
  quotations: number
  orders: number
  bookings: number
  expiring: number
  customerCount: number
  topCustomers: Array<{ customer: string; count: number }>
}

export interface SalesFollowUpsResponse {
  followUps: SalesFollowUp[]
  summary: SalesFollowUpSummary
  customer: string | null
}

export interface QuotationItem {
  id?: string
  product: string
  sku: string
  /** GST-inclusive variant "Add to price (₹)" carried onto the line. */
  priceAdjustment?: number | null
  qty: number
  weight: number
  silverRate: number
  makingCharge: number
  amount: number
}

export interface Quotation {
  id: string
  number: string
  customer: string | null
  customerPhone: string | null
  customerEmail: string | null
  customerAddress: string | null
  customerCity: string | null
  customerState: string | null
  customerPincode: string | null
  subtotal: number
  gst: number
  gstAmount: number
  discount: number
  grandTotal: number
  notes: string | null
  status: 'draft' | 'sent' | 'approved' | 'converted' | 'expired' | 'cancelled'
  validUntil: string | null
  convertedInvoice: string | null
  convertedAt: string | null
  createdBy: string | null
  date: string
  items?: QuotationItem[]
}

/** One line on a purchase return — what is being sent back. */
export interface PurchaseReturnItem {
  id?: string
  product: string
  sku: string
  /** Catalogue identity of the line — null on hand-typed and legacy rows. */
  productId?: string | null
  /** The variant returned; null = the product itself (flat line). */
  variantId?: string | null
  qty: number
  weight: number
  rate: number
  amount: number
}

export interface PurchaseReturn {
  id: string
  number: string
  supplier: string
  items: number
  weight: number
  amount: number
  status: 'pending' | 'approved' | 'rejected' | 'received' | 'cancelled'
  date: string
  /** The purchase invoice this returns against. */
  invoiceId?: string | null
  lines?: PurchaseReturnItem[]
}

/** What a purchase order actually received. */
export interface PurchaseOrderReceipt {
  orderId: string
  number: string
  supplier: string | null
  status: string | null
  orderedQty: number
  orderedWeight: number
  receivedQty: number
  receivedWeight: number
  invoiceCount: number
  invoices: Array<{ id: string; number: string; status: string | null; qty: number; weight: number; date: string | null }>
  shortBy: number
  overBy: number
}

export interface Customer {
  id: string
  name: string
  email: string
  phone: string
  city: string
  province?: string | null
  address?: string | null
  shopifyId?: string | null
  emailVerified?: boolean | null
  orders: number
  totalSpent: number
  status: 'active' | 'inactive'
  joined: string
}

export interface BankAccount {
  id: string
  name: string
  bank: string
  accountNumber: string
  balance: number
  ifsc: string
}

export interface LedgerEntry {
  id: string
  date: string
  description: string
  ref: string
  debit: number
  credit: number
}

export interface User {
  id: string
  name: string
  email: string
  username: string
  role: string
  lastLogin: string
  status: 'active' | 'inactive' | 'invited'
  avatarColor: string
  permissions?: Permissions | null
  /** Server refuses every other endpoint until this is cleared. */
  requirePasswordChange?: boolean
}

export type PermissionAction = 'view' | 'create' | 'edit' | 'delete'

export interface SectionPermission {
  view: boolean
  create: boolean
  edit: boolean
  delete: boolean
}

export interface ModulePermission extends SectionPermission {
  /** Pages under this module. Absent means every page follows the module flags. */
  sections?: Record<string, SectionPermission>
}

export type Permissions = Record<string, ModulePermission>

export interface Role {
  id: string
  name: string
  description: string | null
  permissions: Permissions
  isSystem: boolean
  createdAt: string | null
}

export interface RbacModule {
  key: string
  label: string
  description: string
}

export interface UserPermissions {
  userId: string
  role: string
  rolePermissions: Permissions
  overrides: Permissions | null
  effective: Permissions
}

export interface AuditLogEntry {
  id: string
  timestamp: string
  user: string
  action: string
  module: string
  entity: string
  changes: string
  ip?: string
}

export interface ActivityLogEntry {
  id: string
  timestamp: string
  user: string
  userId?: string | null
  role?: string | null
  action: string
  module: string
  entity: string
  details?: string | null
  ip?: string | null
}

export interface Expense {
  id: string
  category: string
  description: string
  amount: number
  paymentMethod: string
  date: string
  status: 'approved' | 'pending' | 'rejected'
  by: string
}

export interface Payment {
  id: string
  ref: string
  invoice: string
  customer: string
  amount: number
  method: string
  gateway: 'Razorpay' | 'COD' | 'Bank Transfer' | 'UPI' | 'Manual'
  status: 'success' | 'settled' | 'pending' | 'failed' | 'refunded'
  date: string
  reconciled: boolean
}

export interface ReportDefinition {
  id: string
  name: string
  description: string
  category: string
  icon: string
}

export interface Shipment {
  id: string
  orderId: string
  orderRef: string | null
  customer: string | null
  courier: string | null
  trackingNumber: string | null
  status: string
  dispatchedAt: string | null
  expectedDelivery: string | null
  deliveredAt: string | null
  notes: string | null
  createdAt: string | null
}

export interface NotificationLogEntry {
  id: string
  kind: string
  channel: string
  recipient: string | null
  ref: string | null
  status: string
  error: string | null
  createdAt: string | null
}

export interface SystemStatusInfo {
  ok: boolean
  app: { name: string; version: string }
  runtime: { node: string; platform: string; arch: string; env: string | null }
  server: {
    port: number
    uptimeSec: number
    rssMb: number
    heapMb: number
    sessions: { active: number; totalCreated: number }
  }
  database: {
    configured: boolean
    healthy: boolean
    latencyMs: number | null
    stats: { totalConnections: number; idleConnections: number; waitingCount: number } | null
  }
  integrations: { shopify: boolean; emailIngest: boolean }
  paths: { logs: string; env: string | null }
}

export interface SystemPortInfo {
  port: number
  label: string
  inUse: boolean
  pid: number | null
  process: string | null
  isSelf: boolean
  source: 'netstat' | 'probe'
}

export interface SystemPortsInfo {
  block: string
  ports: SystemPortInfo[]
}

export interface SystemLogFileInfo {
  key: string
  name: string
  sizeKb: number
  modifiedAt: string | null
}

export interface SystemLogTail {
  file: string
  directory: string
  lines: string[]
}

export interface UpdateFailureInfo {
  /** ISO timestamp of the failed attempt, when known. */
  at: string
  reason: string
}

export interface UpdateStatusInfo {
  phase: 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error'
  current: string
  latest: string | null
  progress: number
  assetName: string | null
  assetSize: number | null
  filePath: string | null
  error: string | null
  /** Set when the last automatic install gave up; the app is still on the old version. */
  lastFailure: UpdateFailureInfo | null
}

export interface UpdatePrefsInfo {
  autoDownload: boolean
  autoInstall: boolean
  showBanner: boolean
}

// ─── Loyalty ───────────────────────────────────────────────────────────────

export type LoyaltyMovementType = 'earn' | 'redeem' | 'adjust' | 'refund' | 'expire'

export interface LoyaltyEntry {
  id: string
  customerId?: string
  invoiceId?: string | null
  invoiceNumber?: string | null
  type: string
  points: number
  balanceAfter: number | null
  note: string | null
  createdBy?: string | null
  /** invoice | shopify_order | shopify_refund | return | manual | expiry */
  source?: string | null
  externalRef?: string | null
  value?: number | null
  expiresAt?: string | null
  date: string
}

export interface LoyaltyConfig {
  enabled: boolean
  pointsPer: number
  pointValue: number
  minOrderValue: number
  expiryMonths: number | null
  shopifySync: boolean
  metafieldNamespace: string
  metafieldKey: string
}

export interface LoyaltySummary {
  enrolledCustomers: number
  pointsIssued: number
  pointsRedeemed: number
  pointsRefunded: number
  pointsAdjusted: number
  pointsExpired: number
  pointsOutstanding: number
  transactions: number
  lastActivityAt: string | null
}

export type LoyaltyTier = 'Bronze' | 'Silver' | 'Gold' | 'Platinum'

export interface LoyaltyCustomerRow {
  id: string
  name: string
  phone: string | null
  email: string | null
  shopifyId: string | null
  city: string | null
  status: string | null
  balance: number
  totalEarned: number
  totalRedeemed: number
  totalAdjusted: number
  totalExpired: number
  transactions: number
  lastActivityAt: string | null
  tier: LoyaltyTier
}

export interface LoyaltyTransactionRow {
  id: string
  customerId: string
  customerName: string
  customerPhone: string | null
  shopifyId: string | null
  type: string
  points: number
  balanceAfter: number | null
  invoiceId: string | null
  invoiceNumber: string | null
  source: string | null
  externalRef: string | null
  note: string | null
  createdBy: string | null
  date: string
}

export interface LoyaltyCustomerProfile {
  customer: { id: string; name: string; phone: string | null; email: string | null; shopifyId: string | null }
  balance: number
  tier: LoyaltyTier
  totalEarned: number
  totalRedeemed: number
  totalRefunded: number
  totalAdjusted: number
  totalExpired: number
  transactions: number
  lastActivityAt: string | null
  entries: LoyaltyEntry[]
}

export interface LoyaltySyncStatus {
  enabled: boolean
  shopifyConfigured: boolean
  namespace: string
  key: string
  lastSyncedAt: string | null
  lastFailureAt: string | null
  successes24h: number
  failures24h: number
  pendingRetries: number
  recentErrors: Array<{ time: string | null; shopifyId: string | null; error: string | null }>
}

