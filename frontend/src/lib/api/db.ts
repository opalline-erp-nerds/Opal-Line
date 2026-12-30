import type {
  Activity,
  ActivityLogEntry,
  AgingBucket,
  AgingInvoice,
  AnalyticsStat,
  SilverRateAutoStatus,
  PendingRateChange,
  SilverRateRequestRow,
  SilverRateRequestsResponse,
  SilverRateRow,
  SilverRateSubmitResponse,
  SilverRateProgress,
  Quotation,
  SalesFollowUpsResponse,
  EInvoiceStatus,
  AppSettings,
  AuditLogEntry,
  NotificationSettings,
  BankAccount,
  Customer,
  Expense,
  FinancialSummary,
  GstReportResult,
  Invoice,
  InventoryLocation,
  LocationStockAvailability,
  BookingAllocationSummary,
  ShopifyStoreLocation,
  LocationStockSummary,
  InvoiceItem,
  KpiCardData,
  LedgerEntry,
  LowStockItem,
  ReceivablesAging,
  Payment,
  PaymentStatusSegment,
  Product,
  ProductOption,
  ProductVariant,
  StockAnomalies,
  PurchaseInvoice,
  PurchaseInvoiceDetail,
  PurchaseInvoiceInput,
  PurchaseOrder,
  PurchaseOrderReceipt,
  PurchaseReturn,
  SupplierDuesDetail,
  SupplierDuesResponse,
  SalesOrder,
  SalesInsights,
  SalesOverviewPoint,
  SalesReturn,
  SilverRate,
  SilverHistoryDays,
  SilverHistoryRange,
  SilverRatePoint,
  ProfitAnalytics,
  StockCategory,
  StockTransfer,
  StockTransferDetail,
  Supplier,
  SupplierLedger,
  SupplierPurchases,
  SupplierSummary,
  SyncLog,
  TopCategory,
  TopProduct,
  OrderSummary,
  SupplierPaymentsWidget,
  PurchaseOrdersWidget,
  CustomerPaymentsWidget,
  SalesOrdersWidget,
  RecentInvoicesWidget,
  User,
  ConnectionSettings,
  DbStatus,
  Customer360,
  OrderFullDetail,
  ReorderSuggestion,
  StockAgingResponse,
  Shipment,
  NotificationLogEntry,
  ProductCategory,
  ProductCollection,
  LoyaltyEntry,
  LoyaltySummary,
  LoyaltyConfig,
  LoyaltyCustomerRow,
  LoyaltyTransactionRow,
  LoyaltyCustomerProfile,
  LoyaltySyncStatus,
  OrderSyncStatus,
  ShopifyOrderState,
  OrderActionResult,
  ReconcileResult,
} from '@/types'
import { request, list, maybe, withItems, PAGED } from './core'
import type { SearchResults, SalesInvoiceRow } from './core'

/** A dashboard date range as the endpoints accept it. */
type DashboardRangeInput = { period: string; start?: string; end?: string }

/** Build the `period`/`start`/`end` query for a dashboard range. */
function rangePath(path: string, range?: DashboardRangeInput | string): string {
  if (!range) return path
  const q =
    typeof range === 'string'
      ? new URLSearchParams({ period: range })
      : (() => {
          const params = new URLSearchParams({ period: range.period })
          if (range.period === 'custom') {
            if (range.start) params.set('start', range.start)
            if (range.end) params.set('end', range.end)
          }
          return params
        })()
  return `${path}?${q.toString()}`
}

/** Append optional widget filters to an already-built path (range included). */
function filterPath(path: string, filters: Record<string, string | undefined>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value)
  }
  const query = params.toString()
  if (!query) return path
  return `${path}${path.includes('?') ? '&' : '?'}${query}`
}

type WidgetFilters = { q?: string; status?: string }

/** Build a query string from the params that actually have a value. */
function queryString(params?: Record<string, string | number | boolean | undefined>): string {
  if (!params) return ''
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '' || value === false) continue
    search.set(key, String(value))
  }
  const query = search.toString()
  return query ? `?${query}` : ''
}

export const dbApi = {
  getSilverRate: async (): Promise<SilverRate> => {
    const res = await request<{ rate: number; purity: number; previousRate: number; updatedAt: string | null; currency: string }>('/silver/rate')
    const change = Math.round((res.rate - res.previousRate) * 100) / 100
    return {
      purity: res.purity,
      rate: res.rate,
      previousRate: res.previousRate,
      updatedAt: res.updatedAt ?? '',
      change,
      changePercent: res.previousRate > 0 ? Math.round((change / res.previousRate) * 10000) / 100 : 0,
      currency: res.currency,
    }
  },
  /**
   * Legacy endpoint — kept for older clients. It now runs through the same
   * approval gate: staff get a queued request, approvers apply directly.
   */
  updateSilverRate: async (rate: number, syncFirst = false) =>
    request<{ ok: boolean; rate: number; previousRate: number; affected: number; matched: number; updated: number; skipped: number; errors: string[]; message?: string; steps?: Array<{ key: string; label: string; status: 'done' | 'failed' | 'skipped'; detail?: string }> }>(
      '/silver/update',
      { method: 'POST', body: JSON.stringify({ rate, syncFirst }) },
    ),
  /** Submit a rate change: applies directly for admins / when approval is
   * disabled, otherwise queues a request for admin approval. */
  submitSilverRateRequest: (rate: number, syncFirst = false): Promise<SilverRateSubmitResponse> =>
    request('/silver/requests', { method: 'POST', body: JSON.stringify({ rate, syncFirst }) }),
  /** Live progress of an in-flight silver-rate apply (polled while it runs). */
  getSilverRateProgress: (): Promise<SilverRateProgress> => request('/silver/update/progress'),
  getSilverRateRequests: (status?: 'pending' | 'approved' | 'rejected' | 'all'): Promise<SilverRateRequestsResponse> =>
    request(`/silver/requests${status ? `?status=${status}` : ''}`),
  approveSilverRateRequest: (id: string, note?: string): Promise<{ ok: boolean; request: SilverRateRequestRow }> =>
    request(`/silver/requests/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify({ note }) }),
  rejectSilverRateRequest: (id: string, note?: string): Promise<{ ok: boolean; request: SilverRateRequestRow }> =>
    request(`/silver/requests/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify({ note }) }),
  getSilverRateRows: (): Promise<{ data: SilverRateRow[] }> => request('/db/silver-rates?limit=100'),
  getSilverRateAutoStatus: (): Promise<SilverRateAutoStatus> => request('/silver/auto-rate/status'),
  fetchSilverRateNow: (): Promise<{ ok: boolean; rate: number | null; repriced?: number; pushed?: number; error?: string | null }> =>
    request('/silver/auto-rate/fetch-now', { method: 'POST' }),
  toggleSilverRateAuto: (enabled: boolean): Promise<{ ok: boolean; enabled: boolean }> =>
    request('/silver/auto-rate/toggle', { method: 'POST', body: JSON.stringify({ enabled }) }),
  setSilverRateSchedule: (payload: { days: number[]; time: string }): Promise<{ ok: boolean; schedule: { days: number[]; time: string } }> =>
    request('/silver/auto-rate/schedule', { method: 'PUT', body: JSON.stringify(payload) }),
  getScheduledRateChanges: (): Promise<{ changes: PendingRateChange[] }> =>
    request('/silver/scheduled-changes'),
  scheduleSilverRateChange: (payload: { rate: number; applyAt: string; note?: string }): Promise<{ ok: boolean; change: PendingRateChange; changes: PendingRateChange[] }> =>
    request('/silver/scheduled-changes', { method: 'POST', body: JSON.stringify(payload) }),
  updateScheduledRateChange: (id: string, payload: { rate: number; applyAt: string; note?: string }): Promise<{ ok: boolean; change: PendingRateChange; changes: PendingRateChange[] }> =>
    request(`/silver/scheduled-changes/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  cancelScheduledRateChange: (id: string): Promise<{ ok: boolean; changes: PendingRateChange[] }> =>
    request(`/silver/scheduled-changes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getDashboardKpis: async (range?: DashboardRangeInput): Promise<KpiCardData[]> => {
    const rows = await request<
      Array<{ key: string; label: string; value: string; delta: string | null; deltaLabel: string | null; rangeLabel: string | null; icon: string; trend: 'up' | 'down' | 'flat'; accent: string }>
    >(rangePath('/db/dashboard/kpis', range))
    return rows.map((r) => ({
      key: r.key,
      label: r.label,
      value: r.value,
      trend: r.trend,
      delta: r.delta ?? undefined,
      deltaLabel: r.deltaLabel ?? undefined,
      rangeLabel: r.rangeLabel ?? undefined,
      icon: r.icon,
      accent: (r.accent as KpiCardData['accent']) ?? 'slate',
    }))
  },
  getDashboardSummary: (range?: DashboardRangeInput) =>
    request<{
      totalProducts: number
      activeProducts: number
      totalCustomers: number
      activeCustomers: number
      totalSuppliers: number
      activeSuppliers: number
      totalStockQty: number
      totalStockWeight: number
      todayExpenses: number
      rangeExpenses: number
      pendingPayments: number
      totalOrders: number
      totalInvoices: number
      lastSyncAt: string | null
    }>(rangePath('/db/dashboard/summary', range)),
  getSalesOverview: (range: DashboardRangeInput | string = 'week'): Promise<SalesOverviewPoint[]> => request(rangePath('/db/dashboard/sales-overview', range)),
  getSalesInsights: (range?: DashboardRangeInput): Promise<SalesInsights> =>
    request(rangePath('/db/dashboard/sales-insights', range)),
  getTopProducts: (range?: DashboardRangeInput, source?: 'all' | 'shopify' | 'erp'): Promise<TopProduct[]> =>
    request(filterPath(rangePath('/db/dashboard/top-products', range), { source })),
  getTopCategory: (range?: DashboardRangeInput): Promise<TopCategory[]> => request(rangePath('/db/dashboard/top-category', range)),
  getOrderSummary: (grain: 'week' | 'month' | 'year', month: string): Promise<OrderSummary> =>
    request(`/db/dashboard/order-summary?grain=${grain}&month=${encodeURIComponent(month)}`),
  getSupplierPayments: (range?: DashboardRangeInput, filters?: WidgetFilters): Promise<SupplierPaymentsWidget> =>
    request(filterPath(rangePath('/db/dashboard/supplier-payments', range), { q: filters?.q, status: filters?.status })),
  getCustomerPayments: (range?: DashboardRangeInput, filters?: WidgetFilters): Promise<CustomerPaymentsWidget> =>
    request(filterPath(rangePath('/db/dashboard/customer-payments', range), { q: filters?.q, status: filters?.status })),
  getPurchaseOrdersWidget: (range?: DashboardRangeInput): Promise<PurchaseOrdersWidget> =>
    request(rangePath('/db/dashboard/purchase-orders', range)),
  getSalesOrdersWidget: (range?: DashboardRangeInput): Promise<SalesOrdersWidget> =>
    request(rangePath('/db/dashboard/sales-orders', range)),
  getRecentInvoices: (range?: DashboardRangeInput, source?: 'all' | 'shopify' | 'erp'): Promise<RecentInvoicesWidget> =>
    request(filterPath(rangePath('/db/dashboard/recent-invoices', range), { source })),
  getProductMargins: (months = 12): Promise<{ months: number; rows: Array<{ sku: string; name: string; qty: number; revenue: number; cost: number; profit: number; marginPct: number }>; totals: { revenue: number; cost: number; profit: number; marginPct: number } }> =>
    request(`/db/reports/product-margins?months=${months}`),
  getProfitAnalytics: (months = 12, locationId?: string): Promise<ProfitAnalytics> =>
    request(filterPath('/db/dashboard/profit', { months: String(months), locationId })),
  getPaymentStatus: (range?: DashboardRangeInput, source?: 'all' | 'shopify' | 'erp'): Promise<{ segments: PaymentStatusSegment[]; total: number }> =>
    request(filterPath(rangePath('/db/dashboard/payment-status', range), { source })),
  getReceivablesAging: (): Promise<ReceivablesAging> => request('/db/dashboard/aging'),
  // The Financial Analytics section owns its range (defaults to Last 12
  // Months server-side when no period is passed) and is independent of the
  // page-wide filter.
  getDashboardFinancial: (range?: DashboardRangeInput | string): Promise<FinancialSummary> =>
    request(rangePath('/db/dashboard/financial', range)),
  getAgingInvoices: (bucket: AgingBucket['key']): Promise<{ bucket: string; invoices: AgingInvoice[] }> =>
    request(`/db/dashboard/aging/invoices?bucket=${encodeURIComponent(bucket)}`),
  // One point per IST calendar day, backfilled server-side, for the given
  // preset window or inclusive custom range (the chart owns this range — the
  // page-wide filter does not drive it).
  getSilverRateHistory: (window: SilverHistoryDays | SilverHistoryRange = 7): Promise<SilverRatePoint[]> => {
    const query =
      typeof window === 'number'
        ? `days=${window}`
        : `from=${encodeURIComponent(window.from)}&to=${encodeURIComponent(window.to)}`
    return request<{ days: number; points: SilverRatePoint[] }>(`/db/dashboard/silver-history?${query}`).then(
      (res) => res.points,
    )
  },
  getLowStock: (): Promise<LowStockItem[]> => request('/db/dashboard/low-stock'),
  getRecentActivities: (
    range?: DashboardRangeInput | string,
    params?: { limit?: number; cursor?: string | null; latest?: boolean; count?: boolean },
  ): Promise<{ items: Activity[]; total: number; nextCursor: string | null }> => {
    const query = new URLSearchParams()
    if (typeof range === 'string') {
      query.set('period', range)
    } else if (range) {
      if (range.period) query.set('period', range.period)
      if ('start' in range && (range as any).start) query.set('start', (range as any).start)
      if ('end' in range && (range as any).end) query.set('end', (range as any).end)
    }
    if (typeof params?.limit === 'number') query.set('limit', String(params.limit))
    if (params?.cursor) query.set('cursor', params.cursor)
    if (params?.latest) query.set('scope', 'latest')
    // Callers that only render the newest rows (header bell, dashboard widget)
    // opt out of the two COUNT(*) scans the paged log needs for its total.
    if (params?.count === false) query.set('count', '0')
    const qs = query.toString()
    return request(qs ? `/db/dashboard/activities?${qs}` : '/db/dashboard/activities')
  },
  getDashboardSecurity: (range?: DashboardRangeInput): Promise<{ failedLogins: number; lockedAccounts: number; recent: Array<{ entity: string | null; details: string | null; timestamp: string | null }> }> =>
    request(rangePath('/db/dashboard/security', range)),
  getNotificationFeed: () =>
    request<{ items: Array<{ type: string; title: string; detail: string | null; at: string | null; href: string }>; counts: { total: number; lowStock: number; alerts: number } }>('/db/notifications/feed'),
  getAnalyticsStats: (range?: DashboardRangeInput): Promise<AnalyticsStat[]> => request(rangePath('/db/dashboard/analytics', range)),
  getInventoryOverview: () =>
    request<{
      totalProducts: number
      totalQuantity: number
      totalWeight: number
      inventoryValue: number
      lowStock: number
      outOfStock: number
    }>('/db/dashboard/inventory-overview'),
  getGstReport: (params?: { month?: number; year?: number }) => {
    const q = new URLSearchParams()
    if (params?.month) q.set('month', String(params.month))
    if (params?.year) q.set('year', String(params.year))
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return request<GstReportResult>(`/db/reports/gst${suffix}`)
  },
  getSettings: (): Promise<AppSettings | null> => request('/db/settings'),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<AppSettings>('/db/settings', { method: 'PUT', body: JSON.stringify(patch) }),

  getConnectionSettings: (): Promise<ConnectionSettings> => request('/db/settings/connections'),
  updateConnectionSettings: (patch: Partial<ConnectionSettings>) =>
    request<{ ok: boolean; reconnectError?: string; shopify?: { ok: boolean; error?: string; shop?: string } }>('/db/settings/connections', { method: 'PUT', body: JSON.stringify(patch) }),
  getDbStatus: (): Promise<DbStatus> => request('/db/settings/db-status'),
  getNotificationSettings: (): Promise<NotificationSettings> => request('/db/settings/notifications'),
  updateNotificationSettings: (patch: Partial<NotificationSettings>) =>
    request<NotificationSettings>('/db/settings/notifications', { method: 'PUT', body: JSON.stringify(patch) }),
  /**
   * Superadmin recovery password state (owner roles only). The value itself is
   * stored as an argon2id hash and is never returned — only its source.
   */
  getRecoveryPasswordState: (): Promise<{ source: 'default' | 'custom' }> =>
    request('/db/settings/recovery-password'),
  setRecoveryPassword: (password: string): Promise<{ ok: boolean; source: 'default' | 'custom' }> =>
    request('/db/settings/recovery-password', { method: 'PUT', body: JSON.stringify({ password }) }),
  resetRecoveryPassword: (): Promise<{ ok: boolean; source: 'default' | 'custom' }> =>
    request('/db/settings/recovery-password', { method: 'PUT', body: JSON.stringify({ reset: true }) }),
  /** Outstanding supplier dues with an aging split (cancelled invoices excluded). */
  getSupplierDues: (): Promise<SupplierDuesResponse> => request('/db/supplier-dues'),
  /** Open invoices + payment ledger for one supplier. */
  getSupplierDuesDetail: (supplier: string): Promise<SupplierDuesDetail> =>
    request(`/db/supplier-dues/${encodeURIComponent(supplier)}`),
  /** Record a payment; `allocate` restricts it to the given invoice ids. */
  recordSupplierPayment: (payload: {
    supplier: string
    amount: number
    method: string
    note?: string
    allocate?: string[]
  }) =>
    request<{ ok: boolean; ref: string; paymentId: string; outstanding: number; settled: string[]; allocations: Array<{ invoiceId: string; invoiceNumber: string; amount: number; settled: boolean }> }>(
      '/db/supplier-dues/pay',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  /** Email the owner a summary of what is owed to suppliers. */
  sendSupplierDuesSummary: (to?: string): Promise<{ ok: boolean; sent: number; to?: string; message?: string; error?: string }> =>
    request('/db/supplier-dues/remind', { method: 'POST', body: JSON.stringify({ to }) }),
  createPaymentLink: (customer: string, amount: number, invoiceNumber?: string) =>
    request<{ url: string; id: string; configured: boolean; invoiceNumber?: string | null; entityType?: string | null; entityId?: string | null }>('/db/dues/payment-link', {
      method: 'POST',
      body: JSON.stringify({ customer, amount, ...(invoiceNumber ? { invoiceNumber } : {}) }),
    }),
  syncPaymentLink: (linkId: string) =>
    request<{
      ok: boolean; linkId: string; status: string; paid: boolean; timeout?: boolean
      reconciled: Array<{ ok: boolean; duplicate: boolean; paymentId?: string; amount?: number; entityType?: string; reason?: string }>
    }>(`/db/payment-links/${encodeURIComponent(linkId)}/sync`, { method: 'POST', body: JSON.stringify({}) }),
  sendWhatsApp: (phone: string, message: string) =>
    request<{ ok: boolean; messageId: string; configured: boolean }>('/db/send-whatsapp', {
      method: 'POST',
      body: JSON.stringify({ phone, message }),
    }),
  sendInvoiceWhatsApp: (invoiceId: string) =>
    request<{ ok: boolean; to?: string; messageId?: string; error?: string }>(`/whatsapp/invoice/${invoiceId}`, { method: 'POST' }),
  emailInvoice: (invoiceId: string, to?: string) =>
    request<{ ok: boolean; message?: string; to?: string; error?: string }>(`/db/invoices/${encodeURIComponent(invoiceId)}/email`, {
      method: 'POST',
      body: JSON.stringify({ to }),
    }),
  importProductsCsv: (csv: string) =>
    request<{ ok: boolean; imported: number; created: number; updated: number; errors: string[] }>('/db/products/import-csv', {
      method: 'POST',
      body: JSON.stringify({ csv }),
    }),
  // ── Loyalty ──────────────────────────────────────────────────────────────
  // `customer` may be a customer id, a name, or a phone number — the backend
  // resolves whichever it recognises (ids are preferred, names can be blank).
  loyaltyBalance: (customer: string) =>
    request<{ found: boolean; customer?: { id: string; name: string; phone: string | null }; balance?: number; tier?: string; pointValue?: number; enabled?: boolean }>(`/loyalty/balance?customer=${encodeURIComponent(customer)}`),
  loyaltyHistory: (customer: string, limit?: number) =>
    request<{ found: boolean; entries: LoyaltyEntry[] }>(`/loyalty/history?customer=${encodeURIComponent(customer)}${limit ? `&limit=${limit}` : ''}`),
  loyaltyRedeem: (customer: string, points: number, opts?: { invoiceId?: string; invoiceNumber?: string }) =>
    request<{ ok: boolean; balanceAfter?: number; error?: string }>('/loyalty/redeem', {
      method: 'POST',
      body: JSON.stringify({ customer, points, ...opts }),
    }),
  loyaltyAdjust: (customer: string, points: number, note: string) =>
    request<{ ok: boolean; points: number; balanceAfter: number }>('/loyalty/adjust', {
      method: 'POST',
      body: JSON.stringify({ customer, points, note }),
    }),
  loyaltySummary: (params?: { from?: string; to?: string }) =>
    request<{ summary: LoyaltySummary; config: LoyaltyConfig }>(
      `/loyalty/summary${queryString(params)}`,
    ),
  loyaltyCustomers: (params?: { query?: string; limit?: number; offset?: number }) =>
    request<{ customers: LoyaltyCustomerRow[]; total: number }>(`/loyalty/customers${queryString(params)}`),
  loyaltyCustomerProfile: (id: string) =>
    request<LoyaltyCustomerProfile>(`/loyalty/customers/${encodeURIComponent(id)}`),
  loyaltyTransactions: (params?: {
    customerId?: string
    type?: string
    from?: string
    to?: string
    search?: string
    limit?: number
    offset?: number
  }) => request<{ transactions: LoyaltyTransactionRow[]; total: number }>(`/loyalty/transactions${queryString(params)}`),
  loyaltySettings: () => request<{ config: LoyaltyConfig; stored: boolean }>('/loyalty/settings'),
  loyaltyUpdateSettings: (patch: Partial<LoyaltyConfig> & { enabled?: boolean; shopifySync?: boolean }) =>
    request<{ ok: boolean; config: LoyaltyConfig }>('/loyalty/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  loyaltyExpire: () =>
    request<{ ok: boolean; expiredPoints: number; lots: number; customers: number }>('/loyalty/expire', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  loyaltyReconcile: () =>
    request<{ checked: number; mismatches: Array<{ customerId: string; name: string; ledgerBalance: number; lastBalanceAfter: number }> }>('/loyalty/reconcile'),
  loyaltySyncStatus: () => request<LoyaltySyncStatus>('/loyalty/sync/status'),
  loyaltySync: (customerId?: string) =>
    request<{ ok: boolean; pushed: number; failed: number; errors: Array<{ customerId: string; name: string; shopifyId: string | null; error: string }> }>('/loyalty/sync', {
      method: 'POST',
      body: JSON.stringify(customerId ? { customerId } : {}),
    }),
  loyaltySyncRetry: () =>
    request<{ ok: boolean; pushed: number; failed: number; errors: Array<{ customerId: string; name: string; shopifyId: string | null; error: string }> }>('/loyalty/sync/retry', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getProducts: () => list<Product>('/db/products', PAGED),
  getProductLastDayPrices: () =>
    request<{ data: Array<{ productId: string; sellingPrice: number }> }>('/db/products/last-day-prices'),
  getProductById: (id: string) => maybe<Product>(`/db/products/${id}`),
  bulkImportProducts: (rows: Array<Record<string, string>>) =>
    request<{ created: number; updated: number; errors: string[] }>('/db/products/bulk-import', {
      method: 'POST',
      body: JSON.stringify({ rows }),
    }),
  bulkUploadProductImages: (images: Array<{ filename: string; dataUrl: string }>) =>
    request<{ matched: number; unmatched: string[]; errors: string[] }>('/db/products/bulk-images', {
      method: 'POST',
      body: JSON.stringify({ images }),
    }),
  updateOrderStatus: (orderId: string, status: string) =>
    request<SalesOrder & { autoInvoice?: string | null }>(`/db/sales-orders/${orderId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  createReturn: (invoiceId: string, payload: { items?: Array<{ sku: string; qty: number }>; restock?: boolean; idempotencyKey?: string }) =>
    request<{ creditNoteNumber: string; invoiceNumber: string; amount: number; restocked: boolean; replayed?: boolean; returnStatus?: 'partially_returned' | 'fully_returned' | null; lines?: Array<{ sku: string; product: string; sold: number; returned: number; remaining: number }> }>(`/db/invoices/${invoiceId}/return`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  /** Per-line sold / previously returned / remaining quantities for the return dialog. */
  getInvoiceReturnStatus: (invoiceId: string) =>
    request<{ invoiceId: string; number: string; status: Invoice['status']; returnStatus: 'partially_returned' | 'fully_returned' | null; anyReturnable: boolean; totalReturnedAmount: number; lines: Array<{ sku: string; product: string; sold: number; returned: number; remaining: number }> }>(`/db/invoices/${encodeURIComponent(invoiceId)}/return-status`),
  createBooking: (payload: {
    customer: string
    email?: string
    phone?: string
    /** The `customers` row the picker chose — linked, never duplicated. */
    customerId?: string
    /** Booking date (any JS-parseable form; stored as ISO). */
    date?: string
    /** Expected delivery, date-only `YYYY-MM-DD`. */
    expectedDate?: string | null
    /** The single store the booking sells from; omit for the default store. */
    locationId?: string
    /** GST rate (%) the booking is taken at; omit to use the store rate. */
    gst?: number | null
    note?: string | null
    items: Array<{
      product: string
      sku?: string
      qty: number
      /** PER-UNIT, GST-inclusive — the sales_orders convention. */
      price: number
      productId?: string
      variantId?: string
    }>
    advanceAmount?: number
    discount?: number
  }) =>
    request<SalesOrder>('/db/bookings', { method: 'POST', body: JSON.stringify(payload) }),
  updateBooking: (
    orderId: string,
    payload: {
      customer?: string
      email?: string
      phone?: string
      customerId?: string
      date?: string
      expectedDate?: string | null
      locationId?: string
      gst?: number | null
      note?: string | null
      /** The only transitions a form may perform (fulfilled/cancelled are actions). */
      status?: 'confirmed' | 'processing'
      items?: Array<{
        product: string
        sku?: string
        qty: number
        price: number
        productId?: string
        variantId?: string
      }>
      advanceAmount?: number
      discount?: number
    },
  ) =>
    request<SalesOrder>(`/db/bookings/${orderId}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  /** All booking rows (server-side predicate), newest first. */
  getBookings: (): Promise<SalesOrder[]> => list<SalesOrder>('/db/bookings', PAGED),
  /**
   * Per-store availability for one booking line's product/variant — display
   * only: creating or editing a booking never reserves or deducts stock, and
   * the `combined` total it returns is informational, never spendable.
   */
  getBookingStockByLocation: (productId: string, variantId?: string): Promise<LocationStockAvailability> =>
    request<LocationStockAvailability>(
      `/db/bookings/stock-by-location?productId=${encodeURIComponent(productId)}${variantId ? `&variantId=${encodeURIComponent(variantId)}` : ''}`,
    ),
  /** The booking's allocation plan: derived status, stored rows, current availability. */
  getBookingAllocations: (orderId: string): Promise<BookingAllocationSummary> =>
    request<BookingAllocationSummary>(`/db/bookings/${encodeURIComponent(orderId)}/allocations`),
  /**
   * Replace a booking's allocation set (edit / redistribute / clear).
   * Planning only — allocations never reserve or move stock; the server
   * validates every row against that store's real availability.
   */
  putBookingAllocations: (
    orderId: string,
    items: Array<{
      lineIndex: number
      locationId: string
      quantity: number
      productId?: string
      variantId?: string | null
      sku?: string
    }>,
  ): Promise<BookingAllocationSummary> =>
    request<BookingAllocationSummary>(`/db/bookings/${encodeURIComponent(orderId)}/allocations`, {
      method: 'PUT',
      body: JSON.stringify({ items }),
    }),
  convertBooking: (orderId: string) =>
    request<{ invoiceNumber: string; advanceApplied: number; balance: number }>(`/db/bookings/${orderId}/convert`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /**
   * Record an ACTUAL advance refund on a cancelled booking — the only way an
   * `Advance Refund` entry is ever written. Capped at what the ledger still
   * holds; omit `amount` to refund the whole remaining balance.
   */
  refundBookingAdvance: (orderId: string, amount?: number) =>
    request<{ ok: true; amount: number; refundable: number }>(`/db/bookings/${orderId}/refund-advance`, {
      method: 'POST',
      body: JSON.stringify(amount !== undefined ? { amount } : {}),
    }),
  bookingPaymentLink: (bookingId: string) =>
    request<{ url: string; id: string; amount: number; configured: boolean }>(`/db/bookings/${bookingId}/payment-link`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // ─── Order Pipeline (Shopify state + actions) ─────────────────────────────
  getOrderPipelineStatus: () => request<OrderSyncStatus>('/orders/pipeline/status'),
  reconcileOrderPipeline: (payload: { days?: number; limit?: number } = {}) =>
    request<ReconcileResult>('/orders/pipeline/reconcile', { method: 'POST', body: JSON.stringify(payload) }),
  getOrderShopifyState: (orderId: string) =>
    request<{ ok: boolean; error?: string; state?: ShopifyOrderState }>(`/orders/pipeline/${encodeURIComponent(orderId)}/shopify-state`),
  refreshPipelineOrder: (orderId: string) =>
    request<{ ok: boolean; error?: string; updated?: boolean; changed?: string[] }>(`/orders/pipeline/${encodeURIComponent(orderId)}/refresh`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  fulfillOrder: (orderId: string, payload: { items: Array<{ sku: string; quantity: number }>; trackingNumber?: string | null; trackingCompany?: string | null; trackingUrl?: string | null; notifyCustomer?: boolean }) =>
    request<OrderActionResult>(`/orders/pipeline/${encodeURIComponent(orderId)}/fulfill`, { method: 'POST', body: JSON.stringify(payload) }),
  updateOrderTracking: (orderId: string, payload: { trackingNumber: string; trackingCompany?: string | null; trackingUrl?: string | null; notifyCustomer?: boolean }) =>
    request<OrderActionResult>(`/orders/pipeline/${encodeURIComponent(orderId)}/tracking`, { method: 'PATCH', body: JSON.stringify(payload) }),
  cancelPipelineOrder: (orderId: string, payload: { reason?: string; restock?: boolean; refund?: boolean; notifyCustomer?: boolean; note?: string }) =>
    request<OrderActionResult>(`/orders/pipeline/${encodeURIComponent(orderId)}/cancel`, { method: 'POST', body: JSON.stringify(payload) }),
  archivePipelineOrder: (orderId: string) =>
    request<OrderActionResult>(`/orders/pipeline/${encodeURIComponent(orderId)}/archive`, { method: 'POST', body: JSON.stringify({}) }),
  getOrderEvents: (orderId: string) =>
    request<{ data: Array<{ id: string; orderId: string; event: string; details: string | null; actor: string | null; createdAt: string }> }>(`/db/orders/${orderId}/events`),
  getOrderFull: (orderId: string) =>
    request<OrderFullDetail>(`/db/orders/${orderId}/full`),
  repairOrderPii: (orderIds?: string[]) =>
    request<{ ok: boolean; matched: number; repaired: Array<{ shopifyId: string; from: string; to: string }>; unmatched: string[] }>(
      '/db/orders/repair-pii',
      {
        method: 'POST',
        body: JSON.stringify(orderIds ? { orderIds } : {}),
      },
    ),
  customer360: (id: string) =>
    request<Customer360>(`/db/customers/${encodeURIComponent(id)}/summary`),
  bulkOrderStatus: (ids: string[], status: string) =>
    request<{ updated: number; status: string; invoicesCreated?: number; newInvoices?: string[] }>('/db/sales-orders/bulk-status', {
      method: 'POST',
      body: JSON.stringify({ ids, status }),
    }),
  bulkOrderInvoice: (ids: string[]) =>
    request<{ created: number; alreadyInvoiced: number; failed: number; errors: string[] }>('/db/sales-orders/bulk-invoice', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
  reorderSuggestions: () =>
    request<{ data: ReorderSuggestion[]; generatedAt: string }>('/db/inventory/reorder-suggestions'),
  /** Stock on hand with FIFO age, last-sold date and 30/60/90/180+ bands. */
  getStockAging: () => request<StockAgingResponse>('/db/inventory/aging'),
  getCustomers: () => list<Customer>('/db/customers', PAGED),
  /** Bounded type-ahead behind the invoice comboboxes (debounced by caller). */
  searchCustomers: (q: string): Promise<Customer[]> =>
    request<{ data: Customer[] }>(`/db/customers/search?q=${encodeURIComponent(q)}`).then((r) => r.data),
  searchProducts: (q: string): Promise<Product[]> =>
    request<{ data: Product[] }>(`/db/products/search?q=${encodeURIComponent(q)}`).then((r) => r.data),
  getSuppliers: () => list<Supplier>('/db/suppliers', PAGED),
  getSupplier: (id: string) => request<Supplier>(`/db/suppliers/${encodeURIComponent(id)}`),
  getSupplierSummary: () => request<SupplierSummary>('/db/suppliers/summary'),
  getSupplierPurchases: (id: string) =>
    request<SupplierPurchases>(`/db/suppliers/${encodeURIComponent(id)}/purchases`),
  getSupplierLedger: (id: string, range?: { from?: string; to?: string }) => {
    const query = new URLSearchParams()
    if (range?.from) query.set('from', range.from)
    if (range?.to) query.set('to', range.to)
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return request<SupplierLedger>(`/db/suppliers/${encodeURIComponent(id)}/ledger${suffix}`)
  },
  getInvoices: async (): Promise<Invoice[]> => {
    const invoices = await list<SalesInvoiceRow>('/db/invoices', PAGED)
    return invoices.map((inv) => ({ ...inv, items: [] }))
  },
  getInvoicesWithItems: async (): Promise<Invoice[]> => {
    const res = await request<{ data: Array<SalesInvoiceRow & { items: InvoiceItem[] }> }>('/db/invoices/with-items?limit=200')
    return res.data
  },
  getInvoiceById: async (id: string): Promise<Invoice | undefined> => {
    const inv = await maybe<SalesInvoiceRow>(`/db/invoices/${id}`)
    if (!inv) return undefined
    return withItems(inv)
  },
  getSalesOrders: () => list<SalesOrder>('/db/sales-orders', PAGED),
  getShipments: () => request<{ data: Shipment[] }>('/db/shipments'),
  dispatchShipment: (orderId: string, opts?: { courier?: string | null; trackingNumber?: string | null; expectedDelivery?: string | null; notes?: string | null }) =>
    request<{ ok: boolean }>('/db/shipments/dispatch', { method: 'POST', body: JSON.stringify({ orderId, ...opts }) }),
  confirmDelivery: (shipmentId: string) =>
    request<{ ok: boolean }>(`/db/shipments/${encodeURIComponent(shipmentId)}/delivered`, { method: 'POST' }),
  getNotificationLog: () => request<{ data: NotificationLogEntry[] }>('/db/notifications/log'),
  resendNotification: (id: string) =>
    request<{ ok: boolean }>('/db/notifications/resend', { method: 'POST', body: JSON.stringify({ id }) }),
  getProductDuplicates: () => request<{ data: Array<{ sku: string; cnt: number; products: string }> }>('/db/products/duplicates'),
  getCustomerDuplicateEmails: () => request<{ data: Array<{ email: string; cnt: number; customers: string }> }>('/db/customers/duplicate-emails'),
  /**
   * Resolve a scanned Code 128 barcode (product or variant) or a legacy SKU.
   * The reply carries the actual catalogue details and the variant identity
   * when the code belongs to one variant.
   */
  scanProduct: (code: string) =>
    request<{
      data: {
        id: string
        name: string
        sku: string
        barcode?: string | null
        stock: number | null
        category: string | null
        sellingPrice?: number | null
        netWeight?: number | null
        makingCharge?: number | null
        pieceRateProduct?: boolean | null
        fixedPieceRate?: number | null
        /** Set when the scanned code belonged to one variant of the product. */
        variantId?: string | null
        variantTitle?: string | null
        variantSku?: string | null
        variantBarcode?: string | null
        variantSellingPrice?: number | null
        variantStock?: number | null
      }
    }>(`/db/products/scan?code=${encodeURIComponent(code)}`),
  /**
   * Fresh backend-generated barcode proposal for the Add Product form. The
   * create route claims it (or mints a new one) on save.
   */
  getNextBarcode: () =>
    request<{ barcode: string }>(`/db/products/next-barcode?t=${Date.now()}`, { cache: 'no-store' }),
  /**
   * Apply a counted stock sheet at ONE location. The backend reads that
   * location's balance as the baseline and adjusts it, so a count never
   * silently corrects a different shop. Omitting locationId falls back to the
   * default store. A row may name a `variantId` to count one variant alone —
   * which is what a multi-variant product needs.
   */
  applyStockCount: (
    counts: Array<{ id: string; counted: number; variantId?: string }>,
    mode: 'set' | 'adjust',
    pushToShopify?: boolean,
    locationId?: string,
  ) =>
    request<{ ok: boolean; applied: number; mode: string; errors: string[]; shopifyPush?: { ok: boolean; updated: number; skipped: number; errors: string[] } | null }>(
      '/db/inventory/stock-count',
      {
        method: 'POST',
        body: JSON.stringify({ counts, mode, pushToShopify: pushToShopify === true, locationId }),
      },
    ),
  /**
   * Set a product's count. With a `locationId` (or a `variantId`) it sets that
   * one bucket; with neither it sets the PRODUCT'S TOTAL across every location
   * — which is what "Add Stock" means. The backend posts the difference as a
   * count_adjust movement, so balances are never overwritten.
   */
  setProductStock: (productId: string, stock: number, locationId?: string) =>
    request<{ ok: boolean; changed: boolean; stock: number; previous: number; locationId: string | null; scope?: string }>(
      `/db/products/${encodeURIComponent(productId)}/stock`,
      { method: 'PATCH', body: JSON.stringify(locationId ? { stock, locationId } : { stock }) },
    ),
  /**
   * Where stock cannot be explained yet: unattributed product-level balances
   * (a multi-variant product's stock no variant has claimed), product-level
   * balances on variant-less products, orphaned balances whose product row is
   * gone (report-only), plus the consistency re-check of every rollup and
   * mirror against its own balances.
   */
  getStockAnomalies: () => request<StockAnomalies>('/db/inventory/stock-anomalies'),
  /**
   * Attribute ONE unattributed balance to ONE variant of the same product.
   * `confirm` must be true: the caller has to have asked the user first, and
   * the action is written to the activity log. Nothing is deleted, split or
   * moved between locations — the balance simply becomes that variant's.
   */
  attributeStockBalance: (body: { productId: string; locationId: string; variantId: string; confirm: boolean }) =>
    request<{ ok: boolean; qty: number; variantSku: string; variantTitle: string; productSku: string }>(
      '/db/inventory/stock-anomalies/attribute',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  /**
   * Next free SKU for a category, computed by the backend from live product +
   * variant codes under the same advisory lock the create path uses. The
   * product dialog fills its SKU field from this; POST /products re-validates
   * (and claims) the code under the lock when the product is saved. `categoryId`
   * (a Collections & Categories row) supplies that category's own prefix, so a
   * proposal for a fixed-price collection's category matches what will be saved.
   */
  getNextSku: (category: string, categoryId?: string | null) =>
    request<{ sku: string; category: string }>(
      `/db/products/next-sku?category=${encodeURIComponent(category)}${
        categoryId ? `&categoryId=${encodeURIComponent(categoryId)}` : ''
      }`,
    ),
  /**
   * Shopify-style variants: the option definitions on the parent plus one row
   * per option-value combination. Saving is replace-all (the product dialog
   * owns the whole set) and the backend rolls the stock difference into the
   * parent's ledger as a count correction.
   */
  getProductVariants: (productId: string) =>
    request<{ options: ProductOption[]; variants: ProductVariant[] }>(
      `/db/products/${encodeURIComponent(productId)}/variants`,
    ),
  saveProductVariants: (
    productId: string,
    body: {
      options: ProductOption[]
      variants: Array<
        Pick<ProductVariant, 'title' | 'optionValues' | 'sku' | 'stock'> &
          Partial<Pick<ProductVariant, 'id' | 'sellingPrice' | 'priceAdjustment' | 'compareAtPrice' | 'costPrice' | 'grossWeight' | 'makingCharge' | 'gst' | 'reorderLevel' | 'status'>>
      >
    },
  ) =>
    request<{ options: ProductOption[]; variants: ProductVariant[]; stock: number }>(
      `/db/products/${encodeURIComponent(productId)}/variants`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  createInvoiceForOrder: (orderId: string) =>
    request<{ created: boolean; invoiceNumber: string | null }>(`/db/sales-orders/${encodeURIComponent(orderId)}/create-invoice`, {
      method: 'POST',
    }),
  /**
   * Cancel an order's current invoice and raise a fresh one from its line
   * items. The route resolves the order by the invoice number passed in the
   * path, so the caller only needs the invoice it is looking at.
   */
  reinvoiceOrder: (invoiceNumber: string) =>
    request<{ ok: boolean; cancelled: string; invoiceNumber: string }>(
      `/db/sales-orders/by-invoice/${encodeURIComponent(invoiceNumber)}/reinvoice`,
      { method: 'POST' },
    ),
  duplicateInvoice: (id: string) =>
    request<Invoice>(`/db/invoices/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }),
  createPOsFromReorder: (ids?: string[]) =>
    request<{ ok: boolean; created: Array<{ number: string; supplier: string; items: number; qty: number }>; suppliers: number; products: number }>(
      '/db/purchase-orders/from-reorder',
      { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) },
    ),
  getDues: () =>
    request<{ dues: Array<{ customer: string; invoiceCount: number; total: number; oldestDate: string | null; invoiceNumbers: string[] }>; total: number; customerCount: number }>('/db/dues'),
  emailDuesStatement: (to?: string) =>
    request<{ sent: boolean; reason?: string; recipient?: string; total?: number; customerCount?: number }>('/db/dues/email', {
      method: 'POST',
      body: JSON.stringify({ to }),
    }),
  sendPaymentReminders: (): Promise<{ sent: number; skipped: number; failures?: string[]; reason?: string }> =>
    request('/db/dues/remind', { method: 'POST' }),
  recordPayment: (payload: { customer: string; amount: number; method: string }) =>
    request<{ ok: boolean; ref: string; settled: string[]; remainingOutstanding: number }>('/db/dues/pay', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getPurchaseOrders: () => list<PurchaseOrder>('/db/purchase-orders', PAGED),
  getQuotations: () => list<Quotation>('/db/quotations', PAGED),
  getQuotationById: (id: string) => request<Quotation>(`/db/quotations/${id}`),
  createQuotation: (payload: Record<string, unknown>) =>
    request<Quotation>('/db/quotations', { method: 'POST', body: JSON.stringify(payload) }),
  updateQuotation: (id: string, payload: Record<string, unknown>) =>
    request<Quotation>(`/db/quotations/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteQuotation: (id: string) => request<{ ok: boolean }>(`/db/quotations/${id}`, { method: 'DELETE' }),
  /** Email the quotation to the customer with the PDF attached. */
  emailQuotation: (id: string, to?: string): Promise<{ ok: boolean; to?: string; message?: string; error?: string }> =>
    request(`/db/quotations/${encodeURIComponent(id)}/email`, {
      method: 'POST',
      body: JSON.stringify(to ? { to } : {}),
    }),
  /** Send the quotation summary on WhatsApp (marks a draft as sent). */
  sendQuotationWhatsApp: (id: string) =>
    request<{ ok: boolean; to?: string; messageId?: string; markedSent?: boolean; error?: string }>(
      `/whatsapp/quotation/${encodeURIComponent(id)}`,
      { method: 'POST' },
    ),
  /** E-invoicing: IRN status, generation and cancellation. */
  getEInvoiceStatus: (invoiceId: string): Promise<EInvoiceStatus> =>
    request(`/db/einvoice/${encodeURIComponent(invoiceId)}`),
  generateEInvoice: (invoiceId: string): Promise<{ ok: boolean; irn: string; irnDate: string; qrCode: string | null; provider: string }> =>
    request(`/db/einvoice/${encodeURIComponent(invoiceId)}/generate`, { method: 'POST' }),
  cancelEInvoice: (invoiceId: string, reason?: string): Promise<{ ok: boolean; cancelDate?: string }> =>
    request(`/db/einvoice/${encodeURIComponent(invoiceId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  /** Quotations, pipeline orders and bookings that need chasing. */
  getSalesFollowUps: (customer?: string): Promise<SalesFollowUpsResponse> =>
    request(`/sales/followups${customer ? `?customer=${encodeURIComponent(customer)}` : ''}`),
  /** Lifecycle: draft → sent → approved (→ converted), plus cancelled / reopen. */
  setQuotationStatus: (id: string, status: Quotation['status']) =>
    request<{ ok: boolean; previousStatus?: string; quotation: Quotation }>(`/db/quotations/${id}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),
  convertQuotation: (id: string) =>
    request<{ ok: boolean; invoiceNumber: string; invoiceId: string }>(`/db/quotations/${id}/convert`, { method: 'POST' }),
  convertQuotationToOrder: (id: string) =>
    request<{ ok: boolean; orderNumber: string; orderId: string }>(`/db/quotations/${id}/convert-order`, { method: 'POST' }),
  getPurchaseInvoices: () => list<PurchaseInvoice>('/db/purchase-invoices', PAGED),
  /** Line items + live balance for one purchase invoice. */
  getPurchaseInvoiceWithItems: (id: string): Promise<PurchaseInvoiceDetail> =>
    request(`/db/purchase-invoices/${encodeURIComponent(id)}/with-items`),
  /** Record a purchase: line items are required so each one lands in stock. */
  createPurchaseInvoice: (payload: PurchaseInvoiceInput): Promise<PurchaseInvoice & { lines: number; stockedSkus: number }> =>
    request('/db/purchase-invoices', { method: 'POST', body: JSON.stringify(payload) }),
  /** Edit a purchase: replacing lines restocks the difference, cancelling removes it. */
  updatePurchaseInvoice: (
    id: string,
    payload: Partial<PurchaseInvoiceInput> & { status?: string; orderId?: string | null },
  ): Promise<PurchaseInvoice & { balance: number; reversedSkus: number; stockedSkus: number }> =>
    request(`/db/purchase-invoices/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  /** Permanently remove a purchase invoice, reversing any stock it added. */
  deletePurchaseInvoice: (id: string): Promise<{ ok: boolean; id: string }> =>
    request(`/db/purchase-invoices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Cancel a purchase invoice and recreate it from scratch with a new number. */
  recreatePurchaseInvoice: (
    id: string,
  ): Promise<{ ok: boolean; cancelled: string; invoice: string } & PurchaseInvoice> =>
    request(`/db/purchase-invoices/${encodeURIComponent(id)}/recreate`, { method: 'POST' }),
  /** Purchase returns with their line items. */
  getPurchaseReturnsWithLines: (): Promise<PurchaseReturn[]> => list('/db/purchase-returns/with-lines', PAGED),
  /** Record a return; stock only leaves when status is `received`. */
  createPurchaseReturn: (payload: {
    number: string
    supplier: string
    invoiceId?: string | null
    status?: string
    items: Array<{
      product: string
      sku: string
      /** Catalogue identity — null on hand-typed and legacy lines. */
      productId?: string | null
      /** The variant returned; null = the product itself (flat line). */
      variantId?: string | null
      qty: number
      weight: number
      rate: number
      /** Line total; a piece-rate line sends this with weight/rate at 0. */
      amount?: number
    }>
  }): Promise<PurchaseReturn & { linesSaved: number; reversedSkus: number }> =>
    request('/db/purchase-returns', { method: 'POST', body: JSON.stringify(payload) }),
  /** Receiving a return takes the goods out of stock; leaving that state puts them back. */
  setPurchaseReturnStatus: (id: string, status: string): Promise<PurchaseReturn & { stockMoved: number }> =>
    request(`/db/purchase-returns/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  /** Ordered vs received for a purchase order (cancelled invoices ignored). */
  getOrderReceipt: (orderId: string): Promise<PurchaseOrderReceipt> =>
    request(`/db/purchase-orders/${encodeURIComponent(orderId)}/receipt`),
  /** Purchase orders with their line items attached. */
  getPurchaseOrdersWithItems: (): Promise<PurchaseOrder[]> => list('/db/purchase-orders/with-items', PAGED),
  getPurchaseOrderWithItems: (id: string): Promise<PurchaseOrder> =>
    request(`/db/purchase-orders/${encodeURIComponent(id)}/with-items`),
  /** Replace a PO's line items (stock only moves when the purchase invoice lands). */
  setPurchaseOrderLines: (
    id: string,
    items: Array<{ product: string; sku: string; qty: number; weight: number; rate: number }>,
  ): Promise<PurchaseOrder> =>
    request(`/db/purchase-orders/${encodeURIComponent(id)}/lines`, { method: 'PATCH', body: JSON.stringify({ items }) }),
  /**
   * Full PO edit — header fields plus replacement lines in one call. Totals
   * (subtotal, GST, grand total) are recomputed server-side.
   */
  updatePurchaseOrder: (
    id: string,
    body: {
      supplier?: string
      supplierId?: string | null
      status?: string
      date?: string
      expectedDate?: string | null
      notes?: string | null
      gst?: number
      discount?: number
      lines?: Array<{ product: string; sku: string; qty: number; weight: number; rate: number }>
    },
  ): Promise<PurchaseOrder> =>
    request(`/db/purchase-orders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  getSalesReturns: () => list<SalesReturn>('/db/sales-returns', PAGED),
  getPurchaseReturns: () => list<PurchaseReturn>('/db/purchase-returns', PAGED),
  getStockTransfers: () => list<StockTransfer>('/db/inventory/transfers', PAGED),
  getStockTransferDetail: (id: string) =>
    request<StockTransferDetail>(`/db/inventory/transfers/${encodeURIComponent(id)}`),
  getInventoryLocations: () => list<InventoryLocation>('/db/inventory/locations', PAGED),
  /**
   * Inventory pricing collections (Silver Jewels → silver-rate, Other
   * Products → fixed price). Foundation only: no pricing path reads them yet.
   */
  getCollections: async (): Promise<ProductCollection[]> => {
    const res = await request<{ data: ProductCollection[] }>('/db/inventory/collections')
    return Array.isArray(res?.data) ? res.data : []
  },
  /** Rename a collection. Its stable id — and every reference to it — is unchanged. */
  renameCollection: (collectionId: string, name: string) =>
    request<ProductCollection>(`/db/inventory/collections/${encodeURIComponent(collectionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  getProductCategories: async (collectionId?: string): Promise<ProductCategory[]> => {
    const suffix = collectionId ? `?collectionId=${encodeURIComponent(collectionId)}` : ''
    const res = await request<{ data: ProductCategory[] }>(`/db/inventory/categories${suffix}`)
    return Array.isArray(res?.data) ? res.data : []
  },
  createProductCategory: (body: { collectionId: string; name: string; prefix: string }) =>
    request<ProductCategory>('/db/inventory/categories', { method: 'POST', body: JSON.stringify(body) }),
  updateProductCategory: (
    categoryId: string,
    body: { name?: string; prefix?: string; collectionId?: string },
  ) =>
    request<ProductCategory & { productsUpdated: number }>(
      `/db/inventory/categories/${encodeURIComponent(categoryId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),
  getBankAccounts: () => list<BankAccount>('/db/bank-accounts', PAGED),
  restoreBankAccount: (id: string, token: string) =>
    request<{ ok: boolean; id: string }>(`/db/bank-accounts/${encodeURIComponent(id)}/undo`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  getLedgerEntries: () => list<LedgerEntry>('/db/ledger', PAGED),
  getExpenses: () => list<Expense>('/db/expenses', PAGED),
  getPayments: () => list<Payment>('/db/payments', PAGED),
  getUsers: () => list<User>('/db/users', PAGED),
  getAuditLogs: () => list<AuditLogEntry>('/db/audit-logs', PAGED),
  getActivityLogs: () => list<ActivityLogEntry>('/db/activity-logs', PAGED),
  getSyncLogs: () => list<SyncLog>('/db/sync-logs', PAGED),
  getStockCategories: async (): Promise<StockCategory[]> => {
    const res = await request<StockCategory[]>('/db/dashboard/stock-categories')
    return res
  },
  getStockRunning: async () => {
    const res = await request('/db/dashboard/stock-running')
    return res as {
      /** Per-location breakdown; the product rows below are the rollup. */
      byLocation: Array<{
        id: string
        name: string
        type: string
        products: number
        quantity: number
        valueAtCost: number
        valueAtRetail: number
        margin: number
        marginPct: number
      }>
      products: Array<{
        id: string
        name: string
        sku: string
        category: string
        currentStock: number
        reorderLevel: number
        totalSold: number
        avgDailySales: number
        daysOfStock: number
        demandLevel: 'high' | 'medium' | 'low' | 'none'
        stockValue: number
        stockValueAtCost: number
        potentialMargin: number
        marginPct: number
        activeDays: number
      }>
      summary: {
        totalProducts: number
        highDemand: number
        mediumDemand: number
        atRisk: number
        totalStockValue: number
        totalStockValueAtCost: number
        totalPotentialMargin: number
      }
    }
  },
  /** Append-only stock ledger, optionally scoped to one SKU. */
  getStockMovements: async (sku?: string, range?: { from?: string; to?: string }) => {
    const params = new URLSearchParams()
    if (sku) params.set('sku', sku)
    if (range?.from) params.set('from', range.from)
    if (range?.to) params.set('to', range.to)
    params.set('limit', '500')
    const res = await request(`/db/inventory/movements?${params.toString()}`)
    return res as Array<{
      id: string
      productId: string | null
      /** The variant these units moved; null on rows written before it existed. */
      variantId: string | null
      sku: string | null
      locationId: string | null
      /** Resolved location metadata for display; null when the location row is gone. */
      locationName: string | null
      locationType: string | null
      locationCity: string | null
      type: string
      qty: number
      stockAfter: number | null
      unitCost: number | null
      refType: string | null
      refId: string | null
      note: string | null
      createdBy: string | null
      date: string | null
      /** The variant these units moved — name and SKU for display. */
      variantTitle: string | null
      variantSku: string | null
      /**
       * No variant, on a product that HAS variants: genuinely unattributed
       * legacy stock. Never guessed onto a variant — displayed as what it is.
       */
      unattributed: boolean
    }>
  },
  /** Stock on hand per location, optionally narrowed to ONE variant. */
  getStockLevels: async (sku?: string, variantId?: string) => {
    const params = new URLSearchParams()
    if (sku) params.set('sku', sku)
    if (variantId) params.set('variantId', variantId)
    const qs = params.toString() ? `?${params.toString()}` : ''
    const res = await request(`/db/inventory/levels${qs}`)
    return res as Array<{
      productId: string
      sku: string | null
      /** The variant this balance belongs to; null for an unattributed row. */
      variantId: string | null
      variantSku: string | null
      variantTitle: string | null
      locationId: string
      qty: number
      /** Resolved location metadata for display; null when the location row is gone. */
      locationName: string | null
      locationType: string | null
      locationCity: string | null
    }>
  },
  /**
   * Create a pending transfer. Stock moves on dispatch, not on creation, and
   * the transfer number is minted server-side — never derived from a client
   * list count, which goes stale under multi-computer use.
   *
   * `variantId` names the exact variant being moved; it is REQUIRED for a
   * product with more than one variant, and optional (resolved to the single
   * variant) for everything else.
   */
  createStockTransfer: async (body: { sku: string; variantId?: string; qty: number; from: string; to: string; weight?: number }) => {
    return request<{ id: string; number: string; status: string }>('/db/inventory/transfers', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  },
  /** Dispatch a pending transfer — the goods leave the source location. */
  dispatchStockTransfer: async (id: string) =>
    request<{ id: string; status: string }>(`/db/inventory/transfers/${id}/dispatch`, { method: 'POST' }),
  /**
   * Receive an in-transit transfer — the goods arrive at the destination.
   * Pass the counted quantity when it differs from what was dispatched; the
   * shortfall or overage is recorded on the transfer rather than silently
   * absorbed. Omitting it receives the dispatched quantity in full.
   */
  receiveStockTransfer: async (id: string, receivedQty?: number) =>
    request<{ id: string; status: string; receivedQty: number; variance: number }>(
      `/db/inventory/transfers/${id}/receive`,
      { method: 'POST', body: JSON.stringify(receivedQty == null ? {} : { receivedQty }) },
    ),
  /** Aggregates (product count, units, value at cost) per location id. */
  getLocationStockSummary: async () => {
    const res = await request('/db/inventory/locations/stock-summary')
    return res as Record<string, LocationStockSummary>
  },
  /**
   * Create a location, optionally counting stock in at the point of opening it.
   * The counted quantities post as `opening` movements, so the total across all
   * locations rises — this is stock coming into the business, not a split of an
   * existing position (that is a transfer).
   */
  createInventoryLocation: async (body: {
    name: string
    type?: string
    city?: string
    manager?: string
    openingBalances?: Array<{ sku: string; qty: number }>
  }) =>
    request<InventoryLocation & { openingLines: number }>('/db/inventory/locations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** The store's EXISTING Shopify locations (read-only; nothing is created). */
  getShopifyStoreLocations: () =>
    request<{ locations: ShopifyStoreLocation[] }>('/db/inventory/locations/shopify'),
  /** Map this ERP location to an existing Shopify location; null clears it. */
  setInventoryLocationShopifyMapping: (id: string, shopifyLocationId: string | null) =>
    request<InventoryLocation>(`/db/inventory/locations/${encodeURIComponent(id)}/shopify-location`, {
      method: 'PATCH',
      body: JSON.stringify({ shopifyLocationId }),
    }),
  /** Cancel a transfer; an in-transit one returns its stock to the source. */
  cancelStockTransfer: async (id: string) =>
    request<{ id: string; status: string }>(`/db/inventory/transfers/${id}/cancel`, { method: 'POST' }),
  search: (q: string) =>
    request<SearchResults>(`/db/search?q=${encodeURIComponent(q)}`),

  create: <T = Record<string, unknown>>(resource: string, body: Record<string, unknown>) =>
    request<T>(`/db/${resource}`, { method: 'POST', body: JSON.stringify(body) }),
  get: <T>(resource: string) => request<T>(`/db/${resource}`),
  update: <T = Record<string, unknown>>(resource: string, id: string, body: Record<string, unknown>) =>
    request<T>(`/db/${resource}/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  remove: (resource: string, id: string) =>
    request<{ ok: boolean; undoToken?: string }>(`/db/${resource}/${id}`, { method: 'DELETE' }),
}
