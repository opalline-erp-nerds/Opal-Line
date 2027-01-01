import { pgTable, text, timestamp, numeric, integer, boolean, date, jsonb, index, uniqueIndex, foreignKey } from 'drizzle-orm/pg-core'

const ts = (name: string) => timestamp(name, { mode: 'string' })
const numericNumber = (name: string) => numeric(name, { mode: 'number' })

export const roles = pgTable('roles', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description'),
  permissions: jsonb('permissions').notNull(),
  isSystem: boolean('is_system').notNull().default(false),
  createdAt: ts('created_at'),
})

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  username: text('username').unique(),
  passwordHash: text('password_hash'),
  role: text('role').notNull(),
  lastLogin: ts('last_login'),
  status: text('status').notNull(),
  avatarColor: text('avatar_color'),
  permissions: jsonb('permissions'),
  emailVerified: boolean('email_verified'),
  requirePasswordChange: boolean('require_password_change'),
  resetToken: text('reset_token'),
  resetTokenExpiry: ts('reset_token_expiry'),
  emailVerificationToken: text('email_verification_token'),
  emailVerificationExpiry: ts('email_verification_expiry'),
})

export const products = pgTable('products', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sku: text('sku').notNull().unique(),
  barcode: text('barcode'),
  huid: text('huid'),
  category: text('category').notNull(),
  collection: text('collection'),
  /**
   * Stable link to the pricing collection (collections.id). `collection` above
   * stays the display name so existing screens keep working; the id is what the
   * pricing model is derived from and renaming a collection never touches it.
   */
  collectionId: text('collection_id'),
  /** Stable link to the category row (product_categories.id) whose prefix mints new SKUs. */
  categoryId: text('category_id'),
  metal: text('metal').default('silver'),
  purity: numericNumber('purity'),
  purityLabel: text('purity_label'),
  grossWeight: numericNumber('gross_weight'),
  stoneWeight: numericNumber('stone_weight'),
  diamondWeight: numericNumber('diamond_weight'),
  netWeight: numericNumber('net_weight'),
  makingCharge: numericNumber('making_charge'),
  gst: numericNumber('gst'),
  hsn: text('hsn'),
  /** Free-text supplier name kept for legacy rows and display. */
  supplier: text('supplier'),
  /** FK to suppliers.id when the product was linked to a supplier record. */
  supplierId: text('supplier_id'),
  silverRate: numericNumber('silver_rate'),
  sellingPrice: numericNumber('selling_price'),
  /**
   * Piece Rate Product: sellingPrice is a fixed price per piece instead of a
   * silver-rate calculation. Silver-rate changes and Shopify syncs must never
   * recompute or overwrite the price of such a product.
   */
  pieceRateProduct: boolean('piece_rate_product').notNull().default(false),
  /** Fixed piece rate (₹/pc) used when pieceRateProduct is set. */
  fixedPieceRate: numericNumber('fixed_piece_rate'),
  compareAtPrice: numericNumber('compare_at_price'),
  /**
   * Weighted-average cost per unit, maintained from purchase invoices so
   * margin reporting reflects what stock actually cost rather than a manual
   * figure that drifts as silver moves.
   */
  costPrice: numericNumber('cost_price'),
  stock: integer('stock'),
  reorderLevel: integer('reorder_level'),
  shopifyStatus: text('shopify_status'),
  shopifyId: text('shopify_id'),
  status: text('status'),
  image: text('image'),
  images: jsonb('images'),
  vendor: text('vendor'),
  productType: text('product_type'),
  description: text('description'),
  tags: text('tags'),
  trackInventory: boolean('track_inventory').notNull().default(true),
  chargeOnTax: boolean('charge_on_tax').notNull().default(true),
  /**
   * Shopify-style option definitions on the parent product:
   * `[{ name: 'Size', values: ['Small', 'Large'] }]`. Each combination of
   * option values is a row in product_variants; NULL/empty = a simple
   * (single-variant) product, exactly as before.
   */
  options: jsonb('options'),
  /**
   * Product Setup form preferences (local language, short name, margins, unit
   * conversions, store location hints …) kept as one jsonb value: they are read
   * only by the Add Product form, and ~40 columns would not earn their keep.
   * Validated by src/lib/productSetup.ts; NULL means the form's defaults.
   */
  setup: jsonb('setup'),
  branchId: text('branch_id'),
  // Timestamp (not date): the products list is ordered newest-first and
  // same-day creations must not tie. Existing date values upgrade to midnight
  // through the idempotent bootstrap ALTER.
  createdAt: timestamp('created_at', { mode: 'string' }),
}, (table) => ({
  skuIdx: uniqueIndex('products_sku_idx').on(table.sku),
  shopifyIdIdx: index('products_shopify_id_idx').on(table.shopifyId),
  categoryIdx: index('products_category_idx').on(table.category),
  collectionIdIdx: index('products_collection_id_idx').on(table.collectionId),
  categoryIdIdx: index('products_category_id_idx').on(table.categoryId),
  statusIdx: index('products_status_idx').on(table.status),
  shopifyStatusIdx: index('products_shopify_status_idx').on(table.shopifyStatus),
  supplierIdIdx: index('products_supplier_id_idx').on(table.supplierId),
  barcodeIdx: index('products_barcode_idx').on(table.barcode).where(sql`${table.barcode} is not null and ${table.barcode} <> ''`),
  barcodeUniqueIdx: uniqueIndex('products_barcode_unique_idx').on(table.barcode).where(sql`${table.barcode} is not null and ${table.barcode} <> ''`),
  nameSearchIdx: index('products_name_search_idx').using('gin', sql`to_tsvector('english', ${table.name})`),
}))

/**
 * Pricing collections group product categories by how they are priced.
 *
 * `Silver Jewels` (silver-rate pricing) and `Other Products` (fixed-price
 * pricing) are the two foundation rows; the id is the stable identity and the
 * name is only a display label, so renaming never rewrites references.
 * Products link through products.collectionId; the pricing type only decides
 * how a NEW product is priced (silver-rate formula vs a manually entered
 * selling price), never how an existing price is recalculated.
 */
export const collections = pgTable('collections', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** silver | fixed — how products in this collection are priced. */
  pricingType: text('pricing_type').notNull().default('fixed'),
  /**
   * System collections are foundational (Silver Jewels): their name and pricing
   * type are fixed so the existing silver-rate workflow keeps its meaning.
   */
  isSystem: boolean('is_system').notNull().default(false),
  createdAt: timestamp('created_at', { mode: 'string' }),
  updatedAt: timestamp('updated_at', { mode: 'string' }),
}, (table) => ({
  nameIdx: uniqueIndex('collections_name_unique').on(table.name),
}))

/**
 * Categories inside a pricing collection. Products keep their category name as
 * text so every existing filter and search keeps working, and carry `categoryId`
 * for the stable link; `prefix` is the globally unique SKU segment (RNG, CHN …)
 * that new product SKUs are minted from.
 */
export const productCategories = pgTable('product_categories', {
  id: text('id').primaryKey(),
  collectionId: text('collection_id').notNull().references(() => collections.id),
  name: text('name').notNull(),
  /** Uppercase 2–5 letter SKU prefix, unique across every collection. */
  prefix: text('prefix').notNull(),
  createdAt: timestamp('created_at', { mode: 'string' }),
  updatedAt: timestamp('updated_at', { mode: 'string' }),
}, (table) => ({
  collectionIdx: index('product_categories_collection_idx').on(table.collectionId),
  nameIdx: uniqueIndex('product_categories_name_unique').on(table.name),
  prefixIdx: uniqueIndex('product_categories_prefix_unique').on(table.prefix),
}))

/** Snapshot of a product's selling price whenever it is written. */
export const productPriceHistory = pgTable('product_price_history', {
  id: text('id').primaryKey(),
  productId: text('product_id').notNull(),
  sellingPrice: numericNumber('selling_price').notNull(),
  recordedAt: ts('recorded_at').notNull(),
}, (table) => ({
  productRecordedIdx: index('product_price_history_product_recorded_idx').on(table.productId, table.recordedAt),
}))

/**
 * Shopify-style variants: one row per option-value combination of the parent
 * product (products.options holds the option definitions). products.stock is
 * kept as the SUM of these rows' stock so every existing ledger, report and
 * sale flow keeps working against the parent unchanged.
 */
export const productVariants = pgTable('product_variants', {
  id: text('id').primaryKey(),
  productId: text('product_id').notNull(),
  /** "Small / Red" — the option values joined in option-definition order. */
  title: text('title').notNull(),
  /** Aligned with products.options: ['Small', 'Red']. */
  optionValues: jsonb('option_values').notNull(),
  sku: text('sku').notNull(),
  barcode: text('barcode'),
  shopifyVariantId: text('shopify_variant_id'),
  /**
   * The variant's EFFECTIVE GST-inclusive price (base selling price +
   * priceAdjustment × 1.03), kept in sync by the variant save and every
   * silver-rate reprice. A Default-Title mirror row keeps its legacy absolute
   * value here.
   */
  sellingPrice: numericNumber('selling_price'),
  /**
   * The Shopify-style "Add to price (₹)" amount: 0 = the product's base price,
   * 200 = base + ₹200 ex-GST (the storefront price adds 3% GST on top).
   * Stored separately from `sellingPrice` so a rate change can rebuild the
   * effective price without ever losing the delta.
   */
  priceAdjustment: numericNumber('price_adjustment'),
  compareAtPrice: numericNumber('compare_at_price'),
  costPrice: numericNumber('cost_price'),
  grossWeight: numericNumber('gross_weight'),
  /**
   * Per-variant making charge (₹/g). Non-NULL marks a row whose price is
   * calculated independently from its own weight, making charge, silver rate
   * and GST (products saved before this column keep the legacy add-on pricing).
   */
  makingCharge: numericNumber('making_charge'),
  stock: integer('stock').notNull().default(0),
  reorderLevel: integer('reorder_level'),
  status: text('status'),
  createdAt: timestamp('created_at', { mode: 'string' }),
}, (table) => ({
  skuIdx: uniqueIndex('product_variants_sku_idx').on(table.sku),
  productIdIdx: index('product_variants_product_id_idx').on(table.productId),
  barcodeIdx: index('product_variants_barcode_idx').on(table.barcode).where(sql`${table.barcode} is not null and ${table.barcode} <> ''`),
  barcodeUniqueIdx: uniqueIndex('product_variants_barcode_unique_idx').on(table.barcode).where(sql`${table.barcode} is not null and ${table.barcode} <> ''`),
}))

export const customers = pgTable('customers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email'),
  phone: text('phone'),
  city: text('city'),
  province: text('province'),
  address: text('address'),
  shopifyId: text('shopify_id').unique(),
  emailVerified: boolean('email_verified'),
  orders: integer('orders'),
  totalSpent: numericNumber('total_spent'),
  status: text('status'),
  joined: date('joined'),
}, (table) => ({
  emailIdx: index('customers_email_idx').on(table.email),
  shopifyIdIdx: uniqueIndex('customers_shopify_id_idx').on(table.shopifyId),
  phoneIdx: index('customers_phone_idx').on(table.phone),
  nameSearchIdx: index('customers_name_search_idx').using('gin', sql`to_tsvector('english', ${table.name})`),
}))

export const suppliers = pgTable('suppliers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  contact: text('contact'),
  phone: text('phone'),
  /** Second contact number, kept alongside the primary in case the main line is busy. */
  alternatePhone: text('alternate_phone'),
  email: text('email'),
  /** 15-character GSTIN, stored upper-cased. Unique when present. */
  gstin: text('gstin'),
  city: text('city'),
  address: text('address'),
  status: text('status'),
  outstanding: numericNumber('outstanding'),
}, (table) => ({
  nameIdx: uniqueIndex('suppliers_name_idx').on(table.name),
}))

export const salesOrders = pgTable('sales_orders', {
  id: text('id').primaryKey(),
  shopifyId: text('shopify_id').unique(),
  internalId: text('internal_id'),
  customer: text('customer'),
  customerShopifyId: text('customer_shopify_id'),
  customerEmail: text('customer_email'),
  customerPhone: text('customer_phone'),
  value: numericNumber('value'),
  payment: text('payment'),
  fulfillment: text('fulfillment'),
  invoice: text('invoice'),
  status: text('status'),
  date: ts('date'),
  items: integer('items'),
  tags: text('tags'),
  currency: text('currency'),
  discount: numericNumber('discount'),
  lineItems: jsonb('line_items'),
  billingAddress: jsonb('billing_address'),
  shippingAddress: jsonb('shipping_address'),
  isBooking: boolean('is_booking'),
  advancePaid: numericNumber('advance_paid'),
  /** Latest Razorpay payment link issued for this booking's outstanding advance. */
  paymentLinkId: text('payment_link_id'),
  /**
   * Booking-form fields (also written by other local orders where set).
   * `note` already existed as a column but was never exposed here; the
   * booking workflow reads and writes all three.
   */
  note: text('note'),
  /** When the customer expects the booking to be delivered. */
  expectedDelivery: ts('expected_delivery'),
  /**
   * GST rate the document was booked at. NULL on legacy rows — conversion
   * then falls back to the store-wide settings rate, exactly as before.
   */
  gst: numericNumber('gst'),
  /**
   * Where this order was rung up, so its stock movements — and every reversal
   * of them — land on the same location's balance rather than the default one.
   */
  locationId: text('location_id'),
  // ── Shopify order state (Order Pipeline) ──────────────────────────────────
  /**
   * Shopify's order gid (`gid://shopify/Order/123`). `shopifyId` holds the
   * display name (`#1027`) and is what refunds/returns key on; every Admin
   * GraphQL mutation needs the gid, so it is stored alongside.
   */
  shopifyGid: text('shopify_gid'),
  /**
   * Shopify's own statuses, kept verbatim (PAID, PARTIALLY_REFUNDED,
   * UNFULFILLED, PARTIALLY_FULFILLED, …). The ERP `status` column stays the
   * operator's pipeline stage and is never overwritten by these.
   */
  shopifyFinancialStatus: text('shopify_financial_status'),
  shopifyFulfillmentStatus: text('shopify_fulfillment_status'),
  trackingNumber: text('tracking_number'),
  trackingCompany: text('tracking_company'),
  trackingUrl: text('tracking_url'),
  /** Shopify Fulfillment gids recorded for this order (audit + tracking). */
  fulfillmentIds: jsonb('fulfillment_ids'),
  cancelledAt: ts('cancelled_at'),
  /** Shopify `closed_at`: the order is archived in the Shopify admin. */
  closedAt: ts('closed_at'),
  /** Last time the local row was brought level with Shopify. */
  shopifySyncedAt: ts('shopify_synced_at'),
  /**
   * Which Shopify shop this order belongs to: the connected shop domain, or
   * 'not-in-store' once a sync of the connected shop no longer returns it
   * (a previous connection, or an order deleted in Shopify). Orders are never
   * deleted here — dashboards use this to stop counting sales that the
   * connected shop does not have.
   */
  shopifyStore: text('shopify_store'),
}, (table) => ({
  shopifyIdIdx: uniqueIndex('sales_orders_shopify_id_idx').on(table.shopifyId),
  shopifyGidIdx: index('sales_orders_shopify_gid_idx').on(table.shopifyGid),
  customerShopifyIdIdx: index('sales_orders_customer_shopify_id_idx').on(table.customerShopifyId),
  internalIdIdx: index('sales_orders_internal_id_idx').on(table.internalId),
  customerIdx: index('sales_orders_customer_idx').on(table.customer),
  dateIdx: index('sales_orders_date_idx').on(table.date),
  statusIdx: index('sales_orders_status_idx').on(table.status),
}))

/**
 * Explicit per-store allocation PLANNING for a booking line (Bookings Phase 3).
 *
 * Pure planning records: creating or editing them never moves or reserves
 * stock — the ledger only changes when an invoice is raised, and the existing
 * conversion guard re-validates the fulfilment store at that moment. One row
 * per (booking line, store); the unique index is what makes duplicate or
 * conflicting allocations impossible at the database level.
 *
 * Bookings without rows here — every legacy and single-store booking — keep
 * behaving exactly as before: `sales_orders.location_id` remains the store
 * conversion validates and deducts against, and nothing is ever auto-written
 * into this table for them.
 */
export const bookingAllocations = pgTable('booking_allocations', {
  id: text('id').primaryKey(),
  /** The booking — `sales_orders.id`. */
  orderId: text('order_id').notNull(),
  /** Index of the exact line inside `sales_orders.line_items`. */
  lineIndex: integer('line_index').notNull(),
  /**
   * Stable identity of the booked line (Phase 4): the `id` inside
   * `line_items[].id`, assigned on create/edit/first-allocation for every
   * catalogue-tracked line. NULL only on Phase-3 rows written before this
   * column existed — those still resolve by `line_index` + an identity
   * cross-check (product/variant/sku), so history is never remapped. Resolution
   * prefers this column and REFUSES when it no longer matches a line, rather
   * than silently fulfilling a different product.
   */
  lineId: text('line_id'),
  productId: text('product_id').notNull(),
  /** NULL for a product-level (flat) line — never another variant's id. */
  variantId: text('variant_id'),
  /** The line's own SKU (the variant SKU when a variant is allocated). */
  sku: text('sku').notNull(),
  locationId: text('location_id').notNull(),
  quantity: integer('quantity').notNull(),
  createdAt: timestamp('created_at', { mode: 'string' }),
  /**
   * Set inside the conversion transaction when this allocation is fulfilled —
   * the invoice number it became part of. Together with
   * `sales_invoice_items.booking_allocation_id` this makes fulfilment traceable
   * in both directions. NULL until converted (planning rows) and on every
   * pre-Phase-4 row that was never converted.
   */
  invoiceId: text('invoice_id'),
  /** When the allocation was consumed — written in the same transaction as the invoice. */
  fulfilledAt: timestamp('fulfilled_at', { mode: 'string' }),
}, (table) => ({
  orderIdx: index('booking_allocations_order_idx').on(table.orderId),
  /** One row per line per store — the database's duplicate/conflict guard. */
  lineStoreUq: uniqueIndex('booking_allocations_line_store_idx').on(table.orderId, table.lineIndex, table.locationId),
}))

export const salesInvoices = pgTable('sales_invoices', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  shopifyOrder: text('shopify_order'),
  customer: text('customer'),
  customerEmail: text('customer_email'),
  customerPhone: text('customer_phone'),
  customerAddress: text('customer_address'),
  customerCity: text('customer_city'),
  customerState: text('customer_state'),
  customerPincode: text('customer_pincode'),
  silverValue: numericNumber('silver_value'),
  makingCharge: numericNumber('making_charge'),
  subtotal: numericNumber('subtotal'),
  gst: numericNumber('gst'),
  gstAmount: numericNumber('gst_amount'),
  discount: numericNumber('discount'),
  grandTotal: numericNumber('grand_total'),
  tdsType: text('tds_type').default('none'),
  tdsRate: numericNumber('tds_rate'),
  tdsAmount: numericNumber('tds_amount'),
  tdsSection: text('tds_section'),
  buyerGstin: text('buyer_gstin'),
  irn: text('irn'),
  irnDate: ts('irn_date'),
  qrCode: text('qr_code'),
  paymentMethod: text('payment_method'),
  paymentStatus: text('payment_status'),
  paymentId: text('payment_id'),
  /** Latest Razorpay payment link issued for this invoice's outstanding dues. */
  paymentLinkId: text('payment_link_id'),
  status: text('status'),
  date: ts('date'),
  dueDate: ts('due_date'),
  currency: text('currency').default('INR'),
  /** Random token for the public invoice link. NULL on invoices raised before shop sales. */
  publicToken: text('public_token'),
  salesperson: text('salesperson'),
  /** `tax` or `estimate`. NULL means the historical tax invoice. */
  billType: text('bill_type'),
  oldSilverValue: numericNumber('old_silver_value'),
  paidAmount: numericNumber('paid_amount'),
}, (table) => ({
  numberIdx: uniqueIndex('sales_invoices_number_idx').on(table.number),
  publicTokenIdx: uniqueIndex('sales_invoices_public_token_idx').on(table.publicToken).where(sql`${table.publicToken} is not null`),
  shopifyOrderIdx: index('sales_invoices_shopify_order_idx').on(table.shopifyOrder),
  customerIdx: index('sales_invoices_customer_idx').on(table.customer),
  dateIdx: index('sales_invoices_date_idx').on(table.date),
  paymentStatusIdx: index('sales_invoices_payment_status_idx').on(table.paymentStatus),
  statusIdx: index('sales_invoices_status_idx').on(table.status),
}))

export const salesInvoiceItems = pgTable('sales_invoice_items', {
  id: text('id').primaryKey(),
  invoiceId: text('invoice_id').notNull(),
  product: text('product'),
  sku: text('sku'),
  /**
   * The exact `product_variants` row this line billed, when the product has
   * variants — so a converted booking (or any variant-aware invoice) keeps
   * pointing at the variant its stock was deducted from. NULL on flat lines
   * and on every historical invoice; a NULL always means "resolve through the
   * SKU", never a fabricated variant.
   */
  variantId: text('variant_id'),
  /** The variant "Add to price (₹)" amount carried on this line, when any. */
  priceAdjustment: numericNumber('price_adjustment'),
  qty: integer('qty'),
  weight: numericNumber('weight'),
  silverRate: numericNumber('silver_rate'),
  makingCharge: numericNumber('making_charge'),
  /** Total making rupees for the line. Additive variant lines store 300+40=340 here. */
  makingValue: numericNumber('making_value'),
  silverValue: numericNumber('silver_value'),
  tax: numericNumber('tax'),
  amount: numericNumber('amount'),
  /**
   * Rupee discount on this line. It does not change the line's taxable amount
   * or its GST — those stay on the silver-rate / piece-rate formula. The
   * invoice header stores the sum of these plus the header discount, and that
   * total is what comes off the grand total. NULL means no line discount.
   */
  discount: numericNumber('discount'),
  /** Hallmark HUID typed at the counter. NULL when the piece has none. */
  huid: text('huid'),
  /**
   * Where THIS line's units were fulfilled from (Phase 4, Option A). Written
   * on new invoices whenever this call moved stock — one row per allocated
   * store when a booking line was split across stores — and left NULL on every
   * historical invoice and on callers that did not deduct (the Shopify import),
   * so a NULL always means "legacy: resolve exactly as before"
   * (`resolveMovementLocation(order.location_id)`), never a fabricated store.
   * Every reversal (invoice edit / delete / re-invoice, credit note, RMA)
   * restores to this column first.
   */
  locationId: text('location_id'),
  /**
   * The booking line this item fulfils (`line_items[].id`). NULL on invoices
   * that did not come from a booking line and on all pre-Phase-4 invoices.
   */
  bookingLineId: text('booking_line_id'),
  /**
   * The exact `booking_allocations` row this item consumed — one allocation
   * maps to at most one invoice item, making fulfilment traceable in both
   * directions (the allocation also records the invoice number). NULL unless
   * the invoice was raised from explicit allocations.
   */
  bookingAllocationId: text('booking_allocation_id'),
}, (table) => ({
  invoiceIdIdx: index('sales_invoice_items_invoice_id_idx').on(table.invoiceId),
  skuIdx: index('sales_invoice_items_sku_idx').on(table.sku),
  bookingLineIdx: index('sales_invoice_items_booking_line_idx').on(table.bookingLineId),
  invoiceFk: foreignKey({ columns: [table.invoiceId], foreignColumns: [salesInvoices.id], name: 'sales_invoice_items_invoice_id_fk' }).onDelete('cascade'),
}))

export const purchaseOrders = pgTable('purchase_orders', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  supplier: text('supplier'),
  /** FK to suppliers.id when the order was raised from the supplier picker. */
  supplierId: text('supplier_id'),
  items: integer('items'),
  qty: integer('qty'),
  weight: numericNumber('weight'),
  /** Line-item subtotal, before GST and discount. */
  value: numericNumber('value'),
  /** GST rate in percent — defaults to 3 (silver manufacturing). */
  gst: numericNumber('gst').default(3),
  gstAmount: numericNumber('gst_amount'),
  discount: numericNumber('discount').default(0),
  /** value + gstAmount − discount. */
  grandTotal: numericNumber('grand_total'),
  notes: text('notes'),
  /** When the supplier is expected to deliver. */
  expectedDate: ts('expected_date'),
  status: text('status'),
  date: ts('date'),
}, (table) => ({
  numberIdx: uniqueIndex('purchase_orders_number_idx').on(table.number),
  supplierIdx: index('purchase_orders_supplier_idx').on(table.supplier),
  dateIdx: index('purchase_orders_date_idx').on(table.date),
}))

export const purchaseInvoices = pgTable('purchase_invoices', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  supplier: text('supplier'),
  /** Where the goods were received, so the stock lands in the right balance. */
  locationId: text('location_id'),
  items: integer('items'),
  qty: integer('qty'),
  weight: numericNumber('weight'),
  rate: numericNumber('rate'),
  cost: numericNumber('cost'),
  tax: numericNumber('tax'),
  total: numericNumber('total'),
  status: text('status'),
  date: ts('date'),
  /** How much has been paid against this invoice (ledger-backed). */
  paidAmount: numericNumber('paid_amount').default(0),
  /** Cash, Card, UPI, or Bank. NULL on bills saved before this field existed. */
  paymentMethod: text('payment_method'),
  /** Card number, UPI transaction id, or bank account number. NULL for cash. */
  paymentDetail: text('payment_detail'),
  /** Bank IFSC. NULL unless the method is Bank. */
  paymentIfsc: text('payment_ifsc'),
  /** Supplier's own invoice number, separate from our bill number. */
  invoiceNumber: text('invoice_number'),
  /** Supplier tax details — needed to claim input credit. */
  supplierGstin: text('supplier_gstin'),
  supplierState: text('supplier_state'),
  /** Input GST split, derived from the supplier's state vs ours. */
  cgst: numericNumber('cgst'),
  sgst: numericNumber('sgst'),
  igst: numericNumber('igst'),
  /** Tax collected at source on bullion purchases. */
  tcsRate: numericNumber('tcs_rate'),
  tcsAmount: numericNumber('tcs_amount'),
  /** The purchase order this invoice received, when it came from one. */
  orderId: text('order_id'),
}, (table) => ({
  numberIdx: uniqueIndex('purchase_invoices_number_idx').on(table.number),
  supplierIdx: index('purchase_invoices_supplier_idx').on(table.supplier),
  dateIdx: index('purchase_invoices_date_idx').on(table.date),
  statusIdx: index('purchase_invoices_status_idx').on(table.status),
  orderIdx: index('purchase_invoices_order_id_idx').on(table.orderId),
}))

/**
 * Line items on a purchase invoice. Without these there is nothing to add to
 * stock when a purchase is received — only totals were being stored.
 */
export const purchaseInvoiceItems = pgTable('purchase_invoice_items', {
  id: text('id').primaryKey(),
  invoiceId: text('invoice_id').notNull(),
  product: text('product'),
  sku: text('sku'),
  /**
   * Catalogue identity of the line — so a received/returned unit keeps pointing
   * at the exact product and, below, the exact variant its stock moved from.
   * NULL on hand-typed lines and on every historical row.
   */
  productId: text('product_id'),
  /** The variant received/returned; NULL = the product itself (flat line). */
  variantId: text('variant_id'),
  qty: numericNumber('qty').default(1),
  weight: numericNumber('weight'),
  /** Silver rate per gram this was bought at. */
  rate: numericNumber('rate'),
  /** Rate × weight (+ making charge), pre-tax. */
  cost: numericNumber('cost'),
  tax: numericNumber('tax'),
  amount: numericNumber('amount'),
}, (table) => ({
  invoiceIdx: index('purchase_invoice_items_invoice_id_idx').on(table.invoiceId),
  skuIdx: index('purchase_invoice_items_sku_idx').on(table.sku),
  invoiceFk: foreignKey({ columns: [table.invoiceId], foreignColumns: [purchaseInvoices.id], name: 'purchase_invoice_items_invoice_id_fk' }).onDelete('cascade'),
}))

/** Line items on a purchase order — what was actually ordered from a supplier. */
export const purchaseOrderItems = pgTable('purchase_order_items', {
  id: text('id').primaryKey(),
  orderId: text('order_id').notNull(),
  product: text('product'),
  sku: text('sku'),
  /** Catalogue identity of the ordered line (see purchase_invoice_items). */
  productId: text('product_id'),
  /** The variant ordered; NULL = the product itself (flat line). */
  variantId: text('variant_id'),
  qty: numericNumber('qty').default(1),
  weight: numericNumber('weight'),
  rate: numericNumber('rate'),
  amount: numericNumber('amount'),
}, (table) => ({
  orderIdx: index('purchase_order_items_order_id_idx').on(table.orderId),
  skuIdx: index('purchase_order_items_sku_idx').on(table.sku),
  orderFk: foreignKey({ columns: [table.orderId], foreignColumns: [purchaseOrders.id], name: 'purchase_order_items_order_id_fk' }).onDelete('cascade'),
}))

/** Money actually paid to a supplier — the counterpart of `payments`. */
export const supplierPayments = pgTable('supplier_payments', {
  id: text('id').primaryKey(),
  ref: text('ref'),
  supplier: text('supplier'),
  amount: numericNumber('amount').notNull(),
  method: text('method'),
  note: text('note'),
  date: ts('date'),
  createdBy: text('created_by'),
}, (table) => ({
  refIdx: index('supplier_payments_ref_idx').on(table.ref),
  supplierIdx: index('supplier_payments_supplier_idx').on(table.supplier),
  dateIdx: index('supplier_payments_date_idx').on(table.date),
}))

/** How a supplier payment was split across their open invoices. */
export const supplierPaymentAllocations = pgTable('supplier_payment_allocations', {
  id: text('id').primaryKey(),
  paymentId: text('payment_id').notNull(),
  invoiceId: text('invoice_id'),
  invoiceNumber: text('invoice_number'),
  amount: numericNumber('amount').notNull(),
}, (table) => ({
  paymentIdx: index('supplier_payment_allocations_payment_id_idx').on(table.paymentId),
  invoiceIdx: index('supplier_payment_allocations_invoice_id_idx').on(table.invoiceId),
  paymentFk: foreignKey({ columns: [table.paymentId], foreignColumns: [supplierPayments.id], name: 'supplier_payment_allocations_payment_id_fk' }).onDelete('cascade'),
}))

/**
 * A sales return.
 *
 * Two entry points write here and both are kept:
 *
 *  - the invoice credit-note flow (src/invoiceReturn.ts) writes a `processed`
 *    row with a credit note number, a negative payment trail and an optional
 *    immediate restock — the legacy behaviour the Sales page's Return action has
 *    always had;
 *  - the Returns page writes a proper RMA: requested → approved → in transit →
 *    received → completed, with the goods only restocked at RECEIVED (after
 *    inspection), never at request time.
 *
 * `status` is therefore not one enum: the legacy flow uses pending/approved/
 * refunded/rejected (its old UI vocabulary) and `processed`, while the RMA flow
 * uses requested/approved/in_transit/received/rejected/completed. The status
 * machine that guards transitions lives in src/returns.ts.
 */
export const salesReturns = pgTable('sales_returns', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  invoiceId: text('invoice_id'),
  creditNoteNumber: text('credit_note_number'),
  restocked: boolean('restocked'),
  returnItems: jsonb('return_items'),
  order: text('order'),
  customer: text('customer'),
  items: integer('items'),
  amount: numericNumber('amount'),
  /**
   * ISO code of the money on this return, taken from the ORIGINAL order —
   * never converted. NULL on rows written before this column existed and on
   * legacy credit notes; readers fall back to the order's own currency.
   */
  currency: text('currency'),
  status: text('status'),
  date: ts('date'),
  // Optional client idempotency key: a retried submission with the same key
  // replays the original credit note instead of restocking the units again.
  idempotencyKey: text('idempotency_key'),
  // ── RMA fields (Returns page) ────────────────────────────────────────────
  /** sales_orders.id — the order this return was raised against. */
  orderId: text('order_id'),
  customerEmail: text('customer_email'),
  /** Why the customer is returning the goods (free text or a preset code). */
  reason: text('reason'),
  notes: text('notes'),
  /** 'erp' | 'shopify' — where the return record originated. */
  source: text('source'),
  /** Shopify's Return gid/number when the RMA came from Shopify. */
  shopifyReturnId: text('shopify_return_id'),
  /** What physically arrived: [{ sku, received, accepted, damaged }]. */
  receivedItems: jsonb('received_items'),
  requestedAt: ts('requested_at'),
  receivedAt: ts('received_at'),
  completedAt: ts('completed_at'),
  createdBy: text('created_by'),
  updatedAt: ts('updated_at'),
}, (table) => ({
  numberIdx: uniqueIndex('sales_returns_number_idx').on(table.number),
  customerIdx: index('sales_returns_customer_idx').on(table.customer),
  dateIdx: index('sales_returns_date_idx').on(table.date),
  // Unique only over non-null keys — NULLs never block new returns.
  idempotencyIdx: uniqueIndex('sales_returns_idempotency_key_idx').on(table.idempotencyKey),
  orderIdIdx: index('sales_returns_order_id_idx').on(table.orderId),
  // One row per Shopify return: a redelivered webhook cannot duplicate the RMA.
  shopifyReturnIdx: uniqueIndex('sales_returns_shopify_return_id_idx').on(table.shopifyReturnId),
}))

/**
 * A money refund against an order — Shopify's or our own record of it.
 *
 * Money and goods are deliberately separate: a refund can exist without any
 * physical return (a goodwill refund, a shipping refund), and goods can come
 * back without money moving. `shopifyRefundId` is the external unique
 * reference, so a webhook retry and an ERP-initiated refund for the same
 * Shopify refund collapse onto one row.
 *
 * Amounts are kept apart on purpose: `requestedAmount` is what the operator
 * asked for, `amount` is the authoritative total Shopify reported, and
 * `refundedAmount` is what actually settled.
 */
export const refunds = pgTable('refunds', {
  id: text('id').primaryKey(),
  /** Human reference shown in the UI (RF-… for ERP-created, Shopify's id otherwise). */
  number: text('number').notNull().unique(),
  /** Shopify Refund id (numeric legacy id or gid). Unique when present. */
  shopifyRefundId: text('shopify_refund_id'),
  /** Normalised Shopify order name, e.g. '#1027' — the ERP's order key. */
  shopifyOrder: text('shopify_order'),
  /** sales_orders.id when the order is in this ERP. */
  orderId: text('order_id'),
  /** sales_invoices.number when the refund maps to one of our invoices. */
  invoiceNumber: text('invoice_number'),
  /** sales_returns.id when this refund settles a return. */
  returnId: text('return_id'),
  customer: text('customer'),
  customerEmail: text('customer_email'),
  /** 'shopify' | 'erp' */
  source: text('source').notNull(),
  /** 'pending' | 'completed' | 'failed' — settled money, not the RMA stage. */
  status: text('status').notNull(),
  requestedAmount: numericNumber('requested_amount'),
  /** Authoritative refund total reported by Shopify (or requested for local-only). */
  amount: numericNumber('amount'),
  /** Portion that actually settled (completed transactions only). */
  refundedAmount: numericNumber('refunded_amount'),
  currency: text('currency'),
  /** Gateway / original payment method of the refunded transaction. */
  paymentMethod: text('payment_method'),
  gateway: text('gateway'),
  /** Shopify transaction ids of the refund, comma separated. */
  transactionIds: text('transaction_ids'),
  note: text('note'),
  /** Last synchronisation failure, shown with a retry action. */
  syncError: text('sync_error'),
  attempts: integer('attempts').notNull().default(0),
  createdBy: text('created_by'),
  /** Client idempotency key for ERP-initiated refunds. */
  idempotencyKey: text('idempotency_key'),
  createdAt: ts('created_at'),
  processedAt: ts('processed_at'),
  updatedAt: ts('updated_at'),
}, (table) => ({
  numberIdx: uniqueIndex('refunds_number_idx').on(table.number),
  shopifyRefundIdx: uniqueIndex('refunds_shopify_refund_id_idx').on(table.shopifyRefundId),
  orderIdx: index('refunds_shopify_order_idx').on(table.shopifyOrder),
  orderIdIdx: index('refunds_order_id_idx').on(table.orderId),
  createdAtIdx: index('refunds_created_at_idx').on(table.createdAt),
  statusIdx: index('refunds_status_idx').on(table.status),
  idempotencyIdx: uniqueIndex('refunds_idempotency_key_idx').on(table.idempotencyKey),
}))

/** One refunded product inside a refund. */
export const refundLineItems = pgTable('refund_line_items', {
  id: text('id').primaryKey(),
  refundId: text('refund_id').notNull(),
  /** Shopify LineItem id/gid, so a repeated webhook can be matched. */
  shopifyLineItemId: text('shopify_line_item_id'),
  product: text('product'),
  sku: text('sku'),
  quantity: integer('quantity'),
  amount: numericNumber('amount'),
  /** RefundLineItemRestockType reported by Shopify (NO_RESTOCK/RETURN/CANCEL…). */
  restockType: text('restock_type'),
}, (table) => ({
  refundIdx: index('refund_line_items_refund_id_idx').on(table.refundId),
  skuIdx: index('refund_line_items_sku_idx').on(table.sku),
  refundFk: foreignKey({ columns: [table.refundId], foreignColumns: [refunds.id], name: 'refund_line_items_refund_id_fk' }).onDelete('cascade'),
}))

/** Append-only log of every refund sync attempt (webhook, ERP push, retry). */
export const refundSyncEvents = pgTable('refund_sync_events', {
  id: text('id').primaryKey(),
  refundId: text('refund_id'),
  /** 'webhook' | 'erp_push' | 'retry' | 'pull' */
  action: text('action').notNull(),
  /** 'success' | 'failed' | 'skipped' */
  status: text('status').notNull(),
  message: text('message'),
  createdAt: ts('created_at'),
}, (table) => ({
  refundIdx: index('refund_sync_events_refund_id_idx').on(table.refundId),
  createdIdx: index('refund_sync_events_created_at_idx').on(table.createdAt),
}))

export const orderEvents = pgTable('order_events', {
  id: text('id').primaryKey(),
  orderId: text('order_id'),
  event: text('event'),
  details: text('details'),
  actor: text('actor'),
  createdAt: ts('created_at'),
}, (table) => ({
  orderIdIdx: index('order_events_order_id_idx').on(table.orderId),
  createdIdx: index('order_events_created_idx').on(table.createdAt),
}))

export const shipments = pgTable('shipments', {
  id: text('id').primaryKey(),
  orderId: text('order_id').notNull(),
  orderRef: text('order_ref'),
  customer: text('customer'),
  courier: text('courier'),
  trackingNumber: text('tracking_number'),
  status: text('status').notNull().default('pending'),
  dispatchedAt: ts('dispatched_at'),
  expectedDelivery: date('expected_delivery'),
  deliveredAt: ts('delivered_at'),
  notes: text('notes'),
  createdAt: ts('created_at'),
}, (table) => ({
  orderIdIdx: index('shipments_order_id_idx').on(table.orderId),
  // One shipment per order. Created by bootstrap/migration with dedupe first;
  // the application's dispatch upsert relies on this as its final backstop.
  orderIdUniqueIdx: uniqueIndex('shipments_order_id_unique_idx').on(table.orderId),
}))

export const notificationLog = pgTable('notification_log', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  channel: text('channel').notNull(),
  recipient: text('recipient'),
  ref: text('ref'),
  status: text('status').notNull(),
  error: text('error'),
  createdAt: ts('created_at'),
}, (table) => ({
  createdIdx: index('notification_log_created_idx').on(table.createdAt),
}))

export const purchaseReturns = pgTable('purchase_returns', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  supplier: text('supplier'),
  items: integer('items'),
  weight: numericNumber('weight'),
  amount: numericNumber('amount'),
  status: text('status'),
  date: ts('date'),
  /** The purchase invoice being returned against. */
  invoiceId: text('invoice_id'),
}, (table) => ({
  numberIdx: uniqueIndex('purchase_returns_number_idx').on(table.number),
  supplierIdx: index('purchase_returns_supplier_idx').on(table.supplier),
  dateIdx: index('purchase_returns_date_idx').on(table.date),
  invoiceIdx: index('purchase_returns_invoice_id_idx').on(table.invoiceId),
}))

/**
 * Line items on a purchase return. Without these a return can only carry a
 * total, so nothing can be taken back out of stock.
 */
export const purchaseReturnItems = pgTable('purchase_return_items', {
  id: text('id').primaryKey(),
  returnId: text('return_id').notNull(),
  product: text('product'),
  sku: text('sku'),
  /** Catalogue identity of the returned line (see purchase_invoice_items). */
  productId: text('product_id'),
  /** The variant returned; NULL = the product itself (flat line). */
  variantId: text('variant_id'),
  qty: numericNumber('qty').default(1),
  weight: numericNumber('weight'),
  rate: numericNumber('rate'),
  amount: numericNumber('amount'),
}, (table) => ({
  returnIdx: index('purchase_return_items_return_id_idx').on(table.returnId),
  skuIdx: index('purchase_return_items_sku_idx').on(table.sku),
  returnFk: foreignKey({ columns: [table.returnId], foreignColumns: [purchaseReturns.id], name: 'purchase_return_items_return_id_fk' }).onDelete('cascade'),
}))

export const inventoryLocations = pgTable('inventory_locations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type'),
  city: text('city'),
  manager: text('manager'),
  /**
   * The EXISTING Shopify location this ERP stock location maps to — stored as
   * Shopify's numeric location id (what `inventory_levels/set` needs), never a
   * display name: renaming either side must not break the mapping, and two
   * ERP locations can never claim the same store location (partial unique
   * index below). Null = not mapped; stock here is not pushed to Shopify.
   */
  shopifyLocationId: text('shopify_location_id'),
}, (table) => ({
  nameIdx: uniqueIndex('inventory_locations_name_idx').on(table.name),
  shopifyLocationIdx: uniqueIndex('inventory_locations_shopify_location_id_idx')
    .on(table.shopifyLocationId)
    .where(sql`${table.shopifyLocationId} is not null`),
}))

export const stockTransfers = pgTable('stock_transfers', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  from: text('from'),
  to: text('to'),
  product: text('product'),
  /**
   * The exact variant being moved: dispatch, receive and cancel all credit and
   * debit THIS variant, never the parent product's total. NULL on transfers
   * created before variant selection existed — those keep moving whatever the
   * SKU resolved to when they were created.
   */
  variantId: text('variant_id'),
  sku: text('sku'),
  qty: integer('qty'),
  weight: numericNumber('weight'),
  initiatedBy: text('initiated_by'),
  status: text('status'),
  date: ts('date'),
  /** Quantity actually counted on arrival. Null means it matched `qty` exactly. */
  receivedQty: integer('received_qty'),
  /** receivedQty - qty: negative is short in transit, positive is an overage. */
  variance: integer('variance'),
}, (table) => ({
  numberIdx: uniqueIndex('stock_transfers_number_idx').on(table.number),
  skuIdx: index('stock_transfers_sku_idx').on(table.sku),
  variantIdx: index('stock_transfers_variant_id_idx').on(table.variantId).where(sql`${table.variantId} is not null`),
  dateIdx: index('stock_transfers_date_idx').on(table.date),
}))

/**
 * Per-location, per-variant stock balance — the source of truth for stock.
 *
 * Stock used to live only on products.stock, which made it impossible to say
 * how much was in which store or why a balance changed. It then grew a second,
 * independent counter (product_variants.stock) that a different set of code
 * paths updated, so the two drifted: Red 4 + White 4 = 8 while the product
 * showed 7, because nothing tied a movement to a variant.
 *
 * A balance is now keyed by (product, variant, location):
 *   - `productId`   the parent product, which products.stock rolls up from;
 *   - `variantId`   the exact variant the units belong to;
 *   - `locationId`  the store/warehouse holding them.
 *
 * `variantId` is NULL only for a product-level balance that cannot be
 * attributed to a variant (a legacy row on a multi-variant product the
 * backfill could not truthfully split, or a product with no variant rows at
 * all). Those rows still count towards products.stock — no quantity is ever
 * dropped — and are deliberately excluded from every variant's own total.
 * Two partial unique indexes (rather than one plain unique) keep BOTH shapes
 * legal: one row per location for an unattributed balance, one row per
 * variant per location otherwise.
 */
export const stockLevels = pgTable('stock_levels', {
  productId: text('product_id').notNull(),
  /** NULL = unattributed product-level balance (see the doc comment above). */
  variantId: text('variant_id'),
  locationId: text('location_id').notNull(),
  qty: integer('qty').notNull().default(0),
}, (table) => ({
  productLocationIdx: uniqueIndex('stock_levels_product_location_idx')
    .on(table.productId, table.locationId)
    .where(sql`${table.variantId} is null`),
  productVariantLocationIdx: uniqueIndex('stock_levels_product_variant_location_idx')
    .on(table.productId, table.variantId, table.locationId)
    .where(sql`${table.variantId} is not null`),
  locationIdx: index('stock_levels_location_idx').on(table.locationId),
  variantIdx: index('stock_levels_variant_idx').on(table.variantId).where(sql`${table.variantId} is not null`),
}))

/**
 * Append-only record of every stock change.
 *
 * Every write goes through applyStockMovement in src/stock.ts, so this is the
 * audit trail for a balance: what moved, which direction, why, and what the
 * balance became. Nothing here is ever updated or deleted.
 */
export const stockMovements = pgTable('stock_movements', {
  id: text('id').primaryKey(),
  productId: text('product_id'),
  /**
   * The variant these units moved. NULL on movements written before the
   * variant-aware ledger (and on ones for a product-level balance that has no
   * variant to name) — history is annotated forward, never rewritten.
   */
  variantId: text('variant_id'),
  sku: text('sku'),
  locationId: text('location_id'),
  /** purchase_in, purchase_return_out, sale_out, sale_return_in, transfer_in, transfer_out, count_adjust, shopify_sync, manual */
  type: text('type').notNull(),
  /** Signed: positive adds stock, negative removes it. */
  qty: numericNumber('qty').notNull(),
  /** Balance at this location immediately after the movement. */
  stockAfter: numericNumber('stock_after'),
  unitCost: numericNumber('unit_cost'),
  refType: text('ref_type'),
  refId: text('ref_id'),
  note: text('note'),
  createdBy: text('created_by'),
  date: ts('date'),
}, (table) => ({
  skuIdx: index('stock_movements_sku_idx').on(table.sku),
  productIdx: index('stock_movements_product_id_idx').on(table.productId),
  variantIdx: index('stock_movements_variant_id_idx').on(table.variantId).where(sql`${table.variantId} is not null`),
  locationIdx: index('stock_movements_location_id_idx').on(table.locationId),
  dateIdx: index('stock_movements_date_idx').on(table.date),
  refIdx: index('stock_movements_ref_idx').on(table.refType, table.refId),
}))

export const bankAccounts = pgTable('bank_accounts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  bank: text('bank'),
  accountNumber: text('account_number'),
  accountNumberEncrypted: text('account_number_encrypted'),
  balance: numericNumber('balance'),
  ifsc: text('ifsc'),
}, (table) => ({
  nameIdx: uniqueIndex('bank_accounts_name_idx').on(table.name),
}))

export const ledgerEntries = pgTable('ledger_entries', {
  id: text('id').primaryKey(),
  date: date('date'),
  description: text('description'),
  ref: text('ref'),
  debit: numericNumber('debit'),
  credit: numericNumber('credit'),
}, (table) => ({
  dateIdx: index('ledger_entries_date_idx').on(table.date),
  refIdx: index('ledger_entries_ref_idx').on(table.ref),
}))

export const expenses = pgTable('expenses', {
  id: text('id').primaryKey(),
  category: text('category'),
  description: text('description'),
  amount: numericNumber('amount'),
  paymentMethod: text('payment_method'),
  date: ts('date'),
  status: text('status'),
  by: text('by'),
}, (table) => ({
  dateIdx: index('expenses_date_idx').on(table.date),
  categoryIdx: index('expenses_category_idx').on(table.category),
  statusIdx: index('expenses_status_idx').on(table.status),
}))

export const payments = pgTable('payments', {
  id: text('id').primaryKey(),
  ref: text('ref'),
  invoice: text('invoice'),
  customer: text('customer'),
  amount: numericNumber('amount'),
  method: text('method'),
  gateway: text('gateway'),
  status: text('status'),
  date: ts('date'),
  reconciled: boolean('reconciled'),
  /** Razorpay `pay_…` settlement id — the strict gateway idempotency key. */
  gatewayPaymentId: text('gateway_payment_id'),
  /** Razorpay `pl_…` / `plink_…` link that produced this row. */
  paymentLinkId: text('payment_link_id'),
}, (table) => ({
  refIdx: index('payments_ref_idx').on(table.ref),
  invoiceIdx: index('payments_invoice_idx').on(table.invoice),
  customerIdx: index('payments_customer_idx').on(table.customer),
  dateIdx: index('payments_date_idx').on(table.date),
  reconciledIdx: index('payments_reconciled_idx').on(table.reconciled),
  gatewayPaymentIdx: uniqueIndex('payments_gateway_payment_id_unique').on(table.gatewayPaymentId).where(sql`${table.gatewayPaymentId} is not null`),
  paymentLinkIdx: index('payments_payment_link_id_idx').on(table.paymentLinkId).where(sql`${table.paymentLinkId} is not null`),
}))

export const auditLogs = pgTable('audit_logs', {
  id: text('id').primaryKey(),
  timestamp: ts('timestamp'),
  user: text('user'),
  action: text('action'),
  module: text('module'),
  entity: text('entity'),
  changes: text('changes'),
  ip: text('ip'),
}, (table) => ({
  timestampIdx: index('audit_logs_timestamp_idx').on(table.timestamp),
  userIdx: index('audit_logs_user_idx').on(table.user),
  moduleIdx: index('audit_logs_module_idx').on(table.module),
}))

export const activityLogs = pgTable('activity_logs', {
  id: text('id').primaryKey(),
  timestamp: ts('timestamp'),
  user: text('user'),
  userId: text('user_id'),
  role: text('role'),
  action: text('action'),
  module: text('module'),
  entity: text('entity'),
  details: text('details'),
  ip: text('ip'),
}, (table) => ({
  timestampIdx: index('activity_logs_timestamp_idx').on(table.timestamp),
  userIdIdx: index('activity_logs_user_id_idx').on(table.userId),
  moduleIdx: index('activity_logs_module_idx').on(table.module),
}))

export const syncLogs = pgTable('sync_logs', {
  id: text('id').primaryKey(),
  entity: text('entity'),
  shopifyId: text('shopify_id'),
  direction: text('direction'),
  action: text('action'),
  status: text('status'),
  time: ts('time'),
  error: text('error'),
  retry: boolean('retry'),
}, (table) => ({
  timeIdx: index('sync_logs_time_idx').on(table.time),
  entityIdx: index('sync_logs_entity_idx').on(table.entity),
  shopifyIdIdx: index('sync_logs_shopify_id_idx').on(table.shopifyId),
}))

/**
 * Durable outbound Shopify work queue (ERP → Shopify).
 *
 * Inbound sync (Shopify → ERP) is a pull; ERP-originated edits used to reach
 * Shopify only when the user clicked a push button, and a failed push was
 * forgotten. Every ERP write now records an intent here, and the worker in
 * src/shopifyOutbound.ts drains it with retries. `idempotency_key` is
 * `kind:productId`, so ten edits of one product coalesce into one job and a
 * duplicate enqueue can never apply the same change twice.
 */
export const shopifySyncJobs = pgTable('shopify_sync_jobs', {
  id: text('id').primaryKey(),
  /** `kind:productId` — one open job per resource, enforced by the unique index. */
  idempotencyKey: text('idempotency_key').notNull(),
  /** product | price | inventory */
  kind: text('kind').notNull(),
  productId: text('product_id').notNull(),
  /** pending | running | done | failed (failed = attempts exhausted, needs a human). */
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  /** Earliest time the worker may pick this job up (retry backoff). */
  nextAttemptAt: ts('next_attempt_at'),
  lastError: text('last_error'),
  createdAt: ts('created_at'),
  updatedAt: ts('updated_at'),
}, (table) => ({
  keyIdx: uniqueIndex('shopify_sync_jobs_key_idx').on(table.idempotencyKey),
  statusIdx: index('shopify_sync_jobs_status_idx').on(table.status, table.nextAttemptAt),
  productIdx: index('shopify_sync_jobs_product_idx').on(table.productId),
}))

/** One step of a silver-rate apply run, stored with the rate row (step_log). */
export interface SilverRateStepRecord {
  key: 'sync' | 'rate' | 'reprice' | 'match' | 'push'
  label: string
  status: 'done' | 'failed' | 'skipped'
  /** When the step started/finished (ISO-8601) — the View modal shows both. */
  startedAt: string
  finishedAt: string
  detail?: string
  /** Failure text for a failed step ("Shopify sync failed: …"). */
  error?: string
}

/**
 * Full record of one rate update: which steps ran, when, and with what
 * outcome. Persisted on the silver_rates row so the history log can show
 * per-step status long after the in-memory apply result is gone.
 */
export interface SilverRateStepLog {
  startedAt: string
  finishedAt: string
  ok: boolean
  /** Products recomputed / matched / pushed / skipped by this run. */
  counts: { repriced: number; matched: number; pushed: number; skipped: number }
  steps: SilverRateStepRecord[]
}

export const silverRates = pgTable('silver_rates', {
  id: text('id').primaryKey(),
  purity: numericNumber('purity'),
  rate: numericNumber('rate'),
  previousRate: numericNumber('previous_rate'),
  updatedAt: ts('updated_at'),
  change: numericNumber('change'),
  changePercent: numericNumber('change_percent'),
  currency: text('currency'),
  /** Display name of who applied the change (admin, scheduler, or approver). */
  updatedBy: text('updated_by'),
  /** How the change was applied: manual | auto | approval. */
  source: text('source'),
  /** Shopify push outcome for this change: synced | skipped | failed. */
  syncStatus: text('sync_status'),
  /** Admin/superadmin who approved a staff request (approval source only). */
  approvedBy: text('approved_by'),
  /** Per-step record of this update: timestamps, counts, error text. */
  stepLog: jsonb('step_log').$type<SilverRateStepLog>(),
}, (table) => ({
  updatedAtIdx: index('silver_rates_updated_at_idx').on(table.updatedAt),
}))

// Staff silver-rate change requests awaiting Admin / Super Admin approval.
export const silverRateRequests = pgTable('silver_rate_requests', {
  id: text('id').primaryKey(),
  rate: numericNumber('rate'),
  previousRate: numericNumber('previous_rate'),
  /** pending | approved | rejected */
  status: text('status').notNull().default('pending'),
  syncFirst: boolean('sync_first').notNull().default(false),
  requestedBy: text('requested_by'),
  requestedById: text('requested_by_id'),
  requestedByRole: text('requested_by_role'),
  requestedAt: ts('requested_at'),
  decidedBy: text('decided_by'),
  decidedById: text('decided_by_id'),
  decidedAt: ts('decided_at'),
  decisionNote: text('decision_note'),
  /** What happened when the request was applied (repriced/pushed counts or errors). */
  resultNote: text('result_note'),
}, (table) => ({
  statusIdx: index('silver_rate_requests_status_idx').on(table.status),
  requestedAtIdx: index('silver_rate_requests_requested_at_idx').on(table.requestedAt),
}))

export const goldRates = pgTable('gold_rates', {
  id: text('id').primaryKey(),
  rate: numeric('rate').notNull(),
  purity: numeric('purity').notNull().default('99.9'),
  currency: text('currency').notNull().default('INR'),
  source: text('source'),
  updatedAt: ts('updated_at').defaultNow(),
}, (table) => ({
  updatedAtIdx: index('gold_rates_updated_at_idx').on(table.updatedAt),
}))

export const settings = pgTable('settings', {
  id: text('id').primaryKey(),
  businessName: text('business_name'),
  gstin: text('gstin'),
  pan: text('pan'),
  tdsEnabled: boolean('tds_enabled').default(false),
  tcsEnabled: boolean('tcs_enabled').default(false),
  defaultTdsSection: text('default_tds_section'),
  einvoiceEnabled: boolean('einvoice_enabled').default(false),
  /**
   * How IRNs get generated: off | manual | automatic.
   * `automatic` pushes every newly issued invoice to the gateway.
   */
  einvoiceMode: text('einvoice_mode').default('off'),
  ewayBillEnabled: boolean('eway_bill_enabled').default(false),
  upiId: text('upi_id'),
  upiMerchantName: text('upi_merchant_name'),
  phone: text('phone'),
  email: text('email'),
  address: text('address'),
  defaultPurity: numericNumber('default_purity'),
  makingCharge: numericNumber('making_charge'),
  gstRate: numericNumber('gst_rate'),
  currency: text('currency'),
  invoicePrefix: text('invoice_prefix'),
  rateSource: text('rate_source'),
  autoUpdateMcx: boolean('auto_update_mcx'),
  requireRateApproval: boolean('require_rate_approval'),
  autoReconcileRazorpay: boolean('auto_reconcile_razorpay'),
  /** Encrypted Razorpay webhook signing secret (never returned in plaintext). */
  razorpayWebhookSecretEncrypted: text('razorpay_webhook_secret_encrypted'),
  notificationSettings: jsonb('notification_settings'),
  paymentReminders: boolean('payment_reminders'),
  lowStockAlerts: boolean('low_stock_alerts'),
  dailySummary: boolean('daily_summary'),
  orderImports: boolean('order_imports'),
  /**
   * Account lockout after repeated failed logins (5 failures / 15 minutes —
   * see src/lockout.ts). Default off: the product ships with lockout disabled
   * for testing and it is switched on per install from Settings → Security →
   * Login lockout. Read on every login attempt; NULL means disabled.
   */
  loginLockoutEnabled: boolean('login_lockout_enabled').default(false),
  /**
   * How many failed sign-ins inside the window lock the account
   * (Settings → Security → Login lockout). NULL → shipped default of 5.
   */
  lockoutThreshold: integer('lockout_threshold').default(5),
  /**
   * Lockout window/length in minutes (Settings → Security → Login lockout).
   * NULL → shipped default of 15.
   */
  lockoutDurationMinutes: integer('lockout_duration_minutes').default(15),
  /**
   * Run days/time for the silver-rate auto-update (Silver Rate page →
   * Edit schedule). JSONB `{ days: [0=Sun…6=Sat], time: 'HH:MM' }` in
   * Asia/Kolkata; NULL → every day at 09:00 (the original behaviour).
   */
  rateSchedule: jsonb('rate_schedule'),
  /**
   * One-off rate changes scheduled from the Silver Rate page: an array of
   * `{ id, rate, applyAt, requestedBy }` (see src/lib/scheduledRate.ts).
   * Pending entries only — applied/cancelled ones are removed (the activity
   * log keeps the trail). NULL → nothing scheduled.
   */
  scheduledRateChanges: jsonb('scheduled_rate_changes'),
  shopifyStoreUrlEncrypted: text('shopify_store_url_encrypted'),
  shopifyAccessTokenEncrypted: text('shopify_access_token_encrypted'),
  shopifyApiVersion: text('shopify_api_version'),
  webhookSecretEncrypted: text('webhook_secret_encrypted'),
  dbHostEncrypted: text('db_host_encrypted'),
  dbPortEncrypted: text('db_port_encrypted'),
  dbDatabaseEncrypted: text('db_database_encrypted'),
  dbUserEncrypted: text('db_user_encrypted'),
  dbPasswordEncrypted: text('db_password_encrypted'),
  /**
   * Auto-generated product identifiers (Settings → Product codes, consumed by
   * src/lib/productCodes.ts). NULL everywhere means the shipped defaults:
   * prefix SLV, template {PREFIX}-{CATEGORY}-{SEQ}, 5-digit sequence, EAN-13
   * barcode prefix 890 — the house style the app has always generated.
   */
  skuPrefix: text('sku_prefix'),
  skuSuffix: text('sku_suffix'),
  skuFormat: text('sku_format'),
  skuSeqLength: integer('sku_seq_length'),
  barcodePrefix: text('barcode_prefix'),
  /**
   * Loyalty program (Loyalty page → Settings). NULL everywhere means the
   * shipped defaults: enabled, 1 point per ₹100 spent, 1 point = ₹1, no
   * minimum order, points never expire, Shopify push off — see
   * src/loyalty.ts resolveConfig().
   */
  loyaltyEnabled: boolean('loyalty_enabled').default(true),
  /** Rupees of eligible spend that earn one point. */
  loyaltyPointsPer: numericNumber('loyalty_points_per'),
  /** Rupee value of one point when redeemed. */
  loyaltyPointValue: numericNumber('loyalty_point_value'),
  /** Orders below this value earn no points (0/NULL = no minimum). */
  loyaltyMinOrder: numericNumber('loyalty_min_order'),
  /** Months after which earned points expire (NULL/0 = never). */
  loyaltyExpiryMonths: integer('loyalty_expiry_months'),
  /** Push each customer's balance to a Shopify customer metafield. */
  loyaltyShopifySync: boolean('loyalty_shopify_sync').default(false),
  loyaltyMetafieldNamespace: text('loyalty_metafield_namespace'),
  loyaltyMetafieldKey: text('loyalty_metafield_key'),
  updatedAt: ts('updated_at'),
})

export const sessions = pgTable('sessions', {
  token: text('token').primaryKey(),
  userId: text('user_id').notNull(),
  createdAt: ts('created_at'),
  expiresAt: ts('expires_at'),
}, (table) => [
  index('sessions_expires_at_idx').on(table.expiresAt),
])

export const loginAttempts = pgTable('login_attempts', {
  identifier: text('identifier').primaryKey(),
  count: integer('count').notNull().default(0),
  lastAttempt: ts('last_attempt'),
})

export const rateLimitHits = pgTable('rate_limit_hits', {
  key: text('key').primaryKey(),
  count: integer('count').notNull().default(0),
  resetAt: timestamp('reset_at', { mode: 'string', withTimezone: true }),
})

export const webhookDeliveries = pgTable('webhook_deliveries', {
  webhookId: text('webhook_id').primaryKey(),
  seenAt: timestamp('seen_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
})

export const quotations = pgTable('quotations', {
  id: text('id').primaryKey(),
  number: text('number').notNull().unique(),
  customer: text('customer'),
  customerPhone: text('customer_phone'),
  customerEmail: text('customer_email'),
  customerAddress: text('customer_address'),
  customerCity: text('customer_city'),
  customerState: text('customer_state'),
  customerPincode: text('customer_pincode'),
  subtotal: numericNumber('subtotal'),
  gst: numericNumber('gst'),
  gstAmount: numericNumber('gst_amount'),
  discount: numericNumber('discount'),
  grandTotal: numericNumber('grand_total'),
  notes: text('notes'),
  status: text('status').notNull().default('draft'),
  validUntil: ts('valid_until'),
  convertedInvoice: text('converted_invoice'),
  convertedAt: ts('converted_at'),
  createdBy: text('created_by'),
  date: ts('date').notNull().defaultNow(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at'),
  currency: text('currency').default('INR'),
}, (table) => ({
  statusIdx: index('quotations_status_idx').on(table.status),
  customerIdx: index('quotations_customer_idx').on(table.customer),
  dateIdx: index('quotations_date_idx').on(table.date),
}))

export const quotationItems = pgTable('quotation_items', {
  id: text('id').primaryKey(),
  quotationId: text('quotation_id').notNull(),
  product: text('product'),
  sku: text('sku'),
  /** GST-inclusive variant "Add to price (₹)" carried onto the quotation line. */
  priceAdjustment: numericNumber('price_adjustment'),
  qty: integer('qty'),
  weight: numericNumber('weight'),
  silverRate: numericNumber('silver_rate'),
  makingCharge: numericNumber('making_charge'),
  amount: numericNumber('amount'),
}, (table) => ({
  quotationIdIdx: index('quotation_items_quotation_id_idx').on(table.quotationId),
  skuIdx: index('quotation_items_sku_idx').on(table.sku),
  quotationFk: foreignKey({ columns: [table.quotationId], foreignColumns: [quotations.id], name: 'quotation_items_quotation_id_fk' }).onDelete('cascade'),
}))

import { sql } from 'drizzle-orm'
// ─── Loyalty points ─────────────────────────────────────────────────────────

// ─── Batch / lot tracking ──────────────────────────────────────────────────

export const batches = pgTable('batches', {
  id: text('id').primaryKey(),
  productId: text('product_id').notNull(),
  batchNumber: text('batch_number').notNull(),
  quantity: integer('quantity').notNull().default(0),
  costPrice: numericNumber('cost_price'),
  manufacturingDate: date('manufacturing_date'),
  expiryDate: date('expiry_date'),
  supplier: text('supplier'),
  status: text('status').default('active'),
  createdAt: timestamp('created_at').defaultNow(),
}, (table) => ({
  productIdx: index('batches_product_idx').on(table.productId),
  batchNumberIdx: index('batches_number_idx').on(table.batchNumber),
}))

// ─── Manufacturing / BOM ──────────────────────────────────────────────────

export const boms = pgTable('boms', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  productId: text('product_id'),
  description: text('description'),
  yieldQty: integer('yield_qty').default(1),
  totalCost: numericNumber('total_cost'),
  status: text('status').default('active'),
  createdAt: timestamp('created_at').defaultNow(),
}, (table) => ({
  productIdx: index('boms_product_idx').on(table.productId),
}))

export const bomItems = pgTable('bom_items', {
  id: text('id').primaryKey(),
  bomId: text('bom_id').notNull(),
  productId: text('product_id').notNull(),
  quantity: numericNumber('quantity'),
  unit: text('unit').default('g'),
  wastagePercent: numericNumber('wastage_percent'),
  cost: numericNumber('cost'),
}, (table) => ({
  bomIdx: index('bom_items_bom_idx').on(table.bomId),
}))

// ─── Karigar (artisan / worker) ───────────────────────────────────────────

export const karigars = pgTable('karigars', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone'),
  specialty: text('specialty'),
  rate: numericNumber('rate'),
  rateType: text('rate_type').default('per_gram'),
  balance: numericNumber('balance'),
  address: text('address'),
  status: text('status').default('active'),
  createdAt: timestamp('created_at').defaultNow(),
})

// ─── Multi-branch ─────────────────────────────────────────────────────────

export const branches = pgTable('branches', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  address: text('address'),
  phone: text('phone'),
  managerName: text('manager_name'),
  isActive: boolean('is_active').default(true),
  createdAt: timestamp('created_at').defaultNow(),
})

export const loyaltyTransactions = pgTable('loyalty_transactions', {
  id: text('id').primaryKey(),
  customerId: text('customer_id').notNull(),
  invoiceId: text('invoice_id'),
  invoiceNumber: text('invoice_number'),
  /** 'earn' | 'redeem' | 'adjust' | 'refund' | 'expire' */
  type: text('type').notNull(),
  /** positive earn, negative redeem / refund / expiry */
  points: numericNumber('points').notNull(),
  balanceAfter: numericNumber('balance_after'),
  note: text('note'),
  createdBy: text('created_by'),
  /**
   * Where the movement came from: invoice | shopify_order | shopify_refund |
   * return | manual | expiry. NULL on rows written before this column existed
   * (those were all invoice earns or manual adjustments).
   */
  source: text('source'),
  /**
   * Idempotency key. One row per business event — `invoice:<id>`,
   * `order:#1001`, `refund:<shopify id>`, `return:<invoice>:<value>`,
   * `expire:<earn row id>` — enforced by a partial unique index, so a retried
   * webhook or a double-submitted return can never post twice.
   */
  externalRef: text('external_ref'),
  /** Monetary value (₹) this movement relates to, used for refund proration. */
  value: numericNumber('value'),
  /** When the points earned by this row expire (NULL = never). */
  expiresAt: ts('expires_at'),
  date: ts('date').notNull().defaultNow(),
}, (table) => ({
  customerIdx: index('loyalty_transactions_customer_id_idx').on(table.customerId),
  invoiceIdx: index('loyalty_transactions_invoice_id_idx').on(table.invoiceId),
  dateIdx: index('loyalty_transactions_date_idx').on(table.date),
  externalRefIdx: index('loyalty_transactions_external_ref_idx').on(table.externalRef),
  typeIdx: index('loyalty_transactions_type_idx').on(table.type),
  expiresAtIdx: index('loyalty_transactions_expires_at_idx').on(table.expiresAt),
}))

// ─── Multi-currency support ─────────────────────────────────────────────────

export const currencies = pgTable('currencies', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  symbol: text('symbol').notNull(),
  exchangeRate: numericNumber('exchange_rate'),
  isActive: boolean('is_active').default(true),
  updatedAt: ts('updated_at').defaultNow(),
})

// ─── Double-entry accounting ──────────────────────────────────────────────

export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  subType: text('sub_type'),
  parentId: text('parent_id'),
  isGroup: boolean('is_group').default(false),
  openingBalance: numericNumber('opening_balance').default(0),
  currentBalance: numericNumber('current_balance').default(0),
  currency: text('currency').default('INR'),
  branchId: text('branch_id'),
  isActive: boolean('is_active').default(true),
  createdAt: ts('created_at'),
}, (table) => ({
  typeIdx: index('accounts_type_idx').on(table.type),
}))

export const journalEntries = pgTable('journal_entries', {
  id: text('id').primaryKey(),
  entryNumber: text('entry_number').notNull().unique(),
  date: date('date').notNull(),
  description: text('description'),
  reference: text('reference'),
  referenceType: text('reference_type'),
  referenceId: text('reference_id'),
  source: text('source'),
  isAuto: boolean('is_auto').default(true),
  branchId: text('branch_id'),
  createdBy: text('created_by'),
  createdAt: ts('created_at'),
}, (table) => ({
  dateIdx: index('journal_entries_date_idx').on(table.date),
  refIdx: index('journal_entries_ref_idx').on(table.referenceType, table.referenceId),
}))

export const journalEntryLines = pgTable('journal_entry_lines', {
  id: text('id').primaryKey(),
  journalEntryId: text('journal_entry_id').notNull(),
  accountId: text('account_id').notNull(),
  debit: numericNumber('debit').default(0),
  credit: numericNumber('credit').default(0),
  description: text('description'),
  branchId: text('branch_id'),
}, (table) => ({
  entryIdx: index('jel_entry_idx').on(table.journalEntryId),
  accountIdx: index('jel_account_idx').on(table.accountId),
}))

export const financialPeriods = pgTable('financial_periods', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  startDate: date('start_date').notNull(),
  endDate: date('end_date').notNull(),
  isOpen: boolean('is_open').default(true),
  closedAt: timestamp('closed_at'),
})

/** Saved designs for printable documents (invoice, quotation, order). */
export const printTemplates = pgTable('print_templates', {
  id: text('id').primaryKey(),
  /** invoice | quotation | order — one default design per document type. */
  docType: text('doc_type').notNull(),
  name: text('name').notNull(),
  /** PrintDesignerConfig JSON: accent color, header style, toggles, margins… */
  config: jsonb('config').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  updatedAt: ts('updated_at'),
}, (table) => ({
  docTypeIdx: index('print_templates_doc_type_idx').on(table.docType),
}))
