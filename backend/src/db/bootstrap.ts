import 'dotenv/config'
import type postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { eq } from 'drizzle-orm'
import * as schema from './schema'
import { getRawClient } from './client'
import { defaultRolePermissions, emptyPermissions, MODULE_KEYS, MODULES } from '../rbac'
import type { Permissions } from '../types'
import { roleNames } from './seedData'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import argon2 from 'argon2'
import { logger } from '../logger'

import { isPublicHost, seedAdminPassword } from '../hostedMode'

import { ensureCollectionFoundation } from './collectionsSeed'


/**
 * First-run database bootstrap.
 *
 * Runs at server startup and is safe to run on every start (all statements
 * are idempotent). On a fresh machine this creates the FULL schema matching
 * src/db/schema.ts exactly, seeds default roles, and provisions the initial
 * admin user so the desktop installer goes from empty PostgreSQL to a working
 * login with zero manual SQL.
 */

let bootstrapped = false

/**
 * Clears the once-per-process bootstrap guard.
 *
 * Only for tests that need to run the upgrade path twice in one process (a
 * fresh install, then an upgrade of that same database). Production calls
 * bootstrapDatabase once per start, which is what the guard is for.
 */
export function resetBootstrapForTests(): void {
  bootstrapped = false
}

async function tableExists(sql: postgres.Sql, name: string): Promise<boolean> {
  const rows = await sql`select 1 from information_schema.tables where table_schema = 'public' and table_name = ${name} limit 1`
  return rows.length > 0
}

/**
 * Durable outbound Shopify queue (ERP → Shopify), applied from both
 * createSchema (fresh installs) and applyUpgrades (existing installs) — the
 * same rule STOCK_LEDGER_DDL documents: never declare this DDL twice.
 */
const SHOPIFY_OUTBOUND_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS shopify_sync_jobs (
    id text PRIMARY KEY,
    idempotency_key text NOT NULL,
    kind text NOT NULL,
    product_id text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamp,
    last_error text,
    created_at timestamp,
    updated_at timestamp
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shopify_sync_jobs_key_idx ON shopify_sync_jobs (idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS shopify_sync_jobs_status_idx ON shopify_sync_jobs (status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS shopify_sync_jobs_product_idx ON shopify_sync_jobs (product_id)`,
]

/**
 * Shopify location mapping on stock locations: the column plus the partial
 * unique index that keeps one ERP location per store location (NULLs exempt).
 *
 * Declared once and applied from BOTH createSchema (fresh installs) and
 * applyUpgrades (existing installs) — the same rule STOCK_LEDGER_DDL documents.
 * This is not theoretical: the ALTER was originally only in createSchema, and
 * createSchema runs only when `users` is missing, so every EXISTING install
 * took applyUpgrades and never gained the column. Drizzle lists every table
 * column in its INSERT column list (columns absent from `values()` are emitted
 * as `default`), so that one missing column broke every location insert with
 * `42703: column "shopify_location_id" … does not exist`.
 */
const INVENTORY_LOCATION_SHOPIFY_DDL: string[] = [
  `ALTER TABLE inventory_locations ADD COLUMN IF NOT EXISTS shopify_location_id text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS inventory_locations_shopify_location_id_idx ON inventory_locations (shopify_location_id) WHERE shopify_location_id IS NOT NULL`,
]

/**
 * Multi-store fulfilment traceability (Bookings Phase 4, Option A).
 *
 * Declared once and applied from BOTH createSchema (fresh installs) and
 * applyUpgrades (existing installs) — the same rule STOCK_LEDGER_DDL
 * documents. Additive only: `booking_allocations.line_id` is the stable
 * booking-line identity (NULL on Phase-3 rows, which still resolve by
 * line_index + identity), and the three sales_invoice_items columns record
 * where each invoiced line was fulfilled from and which booking line and
 * allocation it consumed. NULL everywhere on historical invoices — a NULL
 * always means "legacy: resolve exactly as before", never a fabricated
 * reference. No existing row is rewritten and no backfill runs.
 */
const BOOKING_FULFILMENT_DDL: string[] = [
  `ALTER TABLE booking_allocations ADD COLUMN IF NOT EXISTS line_id text`,
  `ALTER TABLE booking_allocations ADD COLUMN IF NOT EXISTS invoice_id text`,
  `ALTER TABLE booking_allocations ADD COLUMN IF NOT EXISTS fulfilled_at timestamp`,
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS location_id text`,
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS booking_line_id text`,
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS booking_allocation_id text`,
  `CREATE INDEX IF NOT EXISTS sales_invoice_items_booking_line_idx ON sales_invoice_items (booking_line_id)`,
]

/**
 * Which variant an invoiced line billed.
 *
 * Declared once and applied from BOTH createSchema and applyUpgrades (the
 * BOOKING_FULFILMENT_DDL rule): booking conversion writes it so a converted
 * booking's invoice keeps pointing at the exact variant its stock was taken
 * from, and the manual invoice flows write it for the same reason. Additive
 * only — historical lines stay NULL, which means "resolve through the SKU",
 * exactly as before. No backfill runs.
 */
const INVOICE_VARIANT_DDL: string[] = [
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS variant_id text`,
  // The "Add to price (₹)" amount carried by the variant line, so the invoice
  // breakdown can show it after a reload. NULL on historical/flat lines.
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS price_adjustment numeric`,
]

/**
 * Line discount and hallmark HUID on a sales invoice item.
 *
 * Applied from both createSchema and applyUpgrades. Additive only: existing
 * lines stay NULL, which means "no line discount" and "no HUID". The line
 * amount and its GST are not rewritten. No backfill runs.
 */
const INVOICE_LINE_DETAIL_DDL: string[] = [
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS discount numeric`,
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS huid text`,
]

/** Street address on the customer record, edited from Sales → Customers. */
const CUSTOMER_ADDRESS_DDL: string[] = [
  `ALTER TABLE customers ADD COLUMN IF NOT EXISTS address text`,
]

/** Stored making/silver rupees so additive variant lines are not re-derived as weight × one rate. */
const INVOICE_LINE_VALUE_DDL: string[] = [
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS making_value numeric`,
  `ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS silver_value numeric`,
]

/**
 * Shop-sale invoice fields. Additive only: historical invoices stay NULL,
 * which means "no public link, tax invoice, nothing paid recorded here".
 * The unique index ignores NULLs, so existing rows are left as they are.
 */
const SHOP_SALE_INVOICE_DDL: string[] = [
  `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS public_token text`,
  `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS salesperson text`,
  `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS bill_type text`,
  `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS old_silver_value numeric`,
  `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS paid_amount numeric`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sales_invoices_public_token_idx ON sales_invoices (public_token) WHERE public_token IS NOT NULL`,
]

/**
 * Razorpay payment-link reconciliation state. Applied only from applyUpgrades
 * (which also runs on fresh installs after every table exists): the payments
 * table is created later in createSchema, so running these ALTERs in that
 * statement loop would hit a relation that does not exist yet.
 */
const RAZORPAY_RECONCILIATION_DDL: string[] = [
  `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS payment_link_id text`,
  `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS payment_link_id text`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway_payment_id text`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_link_id text`,
  // A captured pay_… id must never create two payment rows, however many
  // webhook retries or concurrent manual syncs deliver it.
  `CREATE UNIQUE INDEX IF NOT EXISTS payments_gateway_payment_id_unique ON payments (gateway_payment_id) WHERE gateway_payment_id is not null`,
  `CREATE INDEX IF NOT EXISTS payments_payment_link_id_idx ON payments (payment_link_id) WHERE payment_link_id is not null`,
  // The toggle ships in fresh schemas but older installs never received it.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS auto_reconcile_razorpay boolean`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS razorpay_webhook_secret_encrypted text`,
]

/**
 * Catalogue identity on purchase line items (order / invoice / return).
 *
 * Added by `applyUpgrades` ONLY, and deliberately not from createSchema's
 * statement loop: that loop runs before `purchase_return_items` exists (the
 * fresh path creates it inside applyUpgrades itself), so an ALTER there would
 * abort a brand-new bootstrap. applyUpgrades runs on EVERY boot — fresh
 * installs included — immediately after the schema is created and before the
 * server accepts a request, so both populations gain the columns from the one
 * idempotent list. NULL on hand-typed and historical lines.
 */
const PURCHASE_VARIANT_DDL: string[] = [
  `ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS product_id text`,
  `ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS variant_id text`,
  `ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS product_id text`,
  `ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS variant_id text`,
  `ALTER TABLE purchase_return_items ADD COLUMN IF NOT EXISTS product_id text`,
  `ALTER TABLE purchase_return_items ADD COLUMN IF NOT EXISTS variant_id text`,
]

/**
 * Per-location stock balances and the append-only movement ledger.
 *
 * Declared once and applied from both createSchema (fresh installs) and
 * applyUpgrades (existing installs). The purchase tables showed exactly what
 * happens when that DDL is duplicated and the copies drift: an existing
 * install never received the tables and booted looking healthy.
 */
const STOCK_LEDGER_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS stock_levels (
    product_id text NOT NULL,
    variant_id text,
    location_id text NOT NULL,
    qty integer NOT NULL DEFAULT 0
  )`,
  // ── Variant-aware balances ────────────────────────────────────────────────
  // A balance is (product, variant, location), so the plain UNIQUE
  // (product_id, location_id) this table was born with cannot express it: a
  // product holds one row per location ONLY for an unattributed balance, and
  // one row per variant per location otherwise. The old constraint is dropped
  // and replaced by two partial uniques — for an EXISTING table right here
  // (a fresh table is created without it above), idempotently, in the same
  // statement list. Rows are untouched: a uniqueness rule is not data, and the
  // two new indexes together cover every row the old one did. To revert:
  //   re-aggregate stock_levels to (product_id, location_id), then
  //   ALTER TABLE stock_levels ADD CONSTRAINT stock_levels_product_location_idx
  //     UNIQUE (product_id, location_id);
  // and drop the variant_id columns — no quantity ever needs to move.
  `ALTER TABLE stock_levels ADD COLUMN IF NOT EXISTS variant_id text`,
  `ALTER TABLE stock_levels DROP CONSTRAINT IF EXISTS stock_levels_product_location_idx`,
  `DROP INDEX IF EXISTS stock_levels_product_location_idx`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_levels_product_location_idx ON stock_levels (product_id, location_id) WHERE variant_id IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_levels_product_variant_location_idx ON stock_levels (product_id, variant_id, location_id) WHERE variant_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS stock_levels_location_idx ON stock_levels (location_id)`,
  `CREATE INDEX IF NOT EXISTS stock_levels_variant_idx ON stock_levels (variant_id) WHERE variant_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS stock_movements (
    id text PRIMARY KEY,
    product_id text,
    variant_id text,
    sku text,
    location_id text,
    type text NOT NULL,
    qty numeric NOT NULL,
    stock_after numeric,
    unit_cost numeric,
    ref_type text,
    ref_id text,
    note text,
    created_by text,
    date timestamp
  )`,
  `ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS variant_id text`,
  `CREATE INDEX IF NOT EXISTS stock_movements_sku_idx ON stock_movements (sku)`,
  `CREATE INDEX IF NOT EXISTS stock_movements_product_id_idx ON stock_movements (product_id)`,
  `CREATE INDEX IF NOT EXISTS stock_movements_variant_id_idx ON stock_movements (variant_id) WHERE variant_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS stock_movements_location_id_idx ON stock_movements (location_id)`,
  `CREATE INDEX IF NOT EXISTS stock_movements_date_idx ON stock_movements (date)`,
  `CREATE INDEX IF NOT EXISTS stock_movements_ref_idx ON stock_movements (ref_type, ref_id)`,
  // Receipt variance. These live on stock_transfers, which predates this array,
  // so the columns are added rather than created. ADD COLUMN IF NOT EXISTS is
  // idempotent, which keeps this array safe to run on every boot.
  `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS received_qty integer`,
  `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS variance integer`,
  // Which variant a transfer moves: dispatch, receive and cancel must debit
  // and credit the SAME one. NULL on transfers created before variant
  // selection existed — those keep resolving through their stored SKU.
  `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS variant_id text`,
  `CREATE INDEX IF NOT EXISTS stock_transfers_variant_id_idx ON stock_transfers (variant_id) WHERE variant_id IS NOT NULL`,
  // Transfer routes used to store the location's display NAME in from/to and
  // pass it around the ledger by re-resolving it on every transition — a rename
  // orphaned the reference. New transfers store canonical inventory_locations
  // IDs; this backfill migrates the legacy rows in place. Row values that are
  // already an existing ID, or whose name can no longer be resolved, are left
  // exactly as they are: the migration never rewrites or drops history it
  // cannot confidently map. Idempotent like every statement in this array.
  `UPDATE stock_transfers t SET "from" = l.id FROM inventory_locations l
     WHERE t."from" IS NOT NULL AND t."from" <> ''
       AND l.name = t."from"
       AND NOT EXISTS (SELECT 1 FROM inventory_locations i WHERE i.id = t."from")`,
  `UPDATE stock_transfers t SET "to" = l.id FROM inventory_locations l
     WHERE t."to" IS NOT NULL AND t."to" <> ''
       AND l.name = t."to"
       AND NOT EXISTS (SELECT 1 FROM inventory_locations i WHERE i.id = t."to")`,
  // Which location a sale or a purchase belongs to. Without these the movements
  // fall back to the default store, so a sale rung up at a branch debits the
  // wrong balance. Existing documents keep NULL and resolve to the default,
  // which is what they already did.
  `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS location_id text`,
  `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS location_id text`,
  // Settings → Product codes: configurable SKU/barcode auto-generation
  // (src/lib/productCodes.ts). NULL means "use the shipped defaults" (SLV +
  // {PREFIX}-{CATEGORY}-{SEQ} + EAN-13 890…), so installs that never open the
  // new tab keep generating exactly the codes they always did.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS sku_prefix text`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS sku_suffix text`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS sku_format text`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS sku_seq_length integer`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS barcode_prefix text`,
  // Shopify-style options: `options` holds `[{ name, values }]` on the parent
  // product; each option-value combination is a row in product_variants.
  `ALTER TABLE products ADD COLUMN IF NOT EXISTS options jsonb`,
  `CREATE TABLE IF NOT EXISTS product_variants (
    id text PRIMARY KEY,
    product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    title text NOT NULL,
    option_values jsonb NOT NULL,
    sku text NOT NULL,
    barcode text,
    selling_price numeric,
    price_adjustment numeric,
    compare_at_price numeric,
    cost_price numeric,
    gross_weight numeric,
    making_charge numeric,
    stock integer NOT NULL DEFAULT 0,
    reorder_level integer,
    status text,
    created_at timestamp
  )`,
  // Existing installs can have an older colour-only product_variants table
  // (colour_name/colour_hex/price/shopify_variant_id/…). CREATE TABLE IF NOT
  // EXISTS leaves that shape untouched, so the Shopify sync then fails when it
  // writes title/option_values/selling_price. Add the current columns in place.
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS title text`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS option_values jsonb`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS selling_price numeric`,
  // Shopify-style per-variant "Add to price (₹)". Kept apart from the effective
  // price in selling_price so a silver-rate reprice can rebuild base + add-on.
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS price_adjustment numeric`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS compare_at_price numeric`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS cost_price numeric`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS gross_weight numeric`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS making_charge numeric`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS reorder_level integer`,
  // Carry the legacy colour/price data forward. The column checks keep this
  // safe on fresh installs, where those columns do not exist.
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'product_variants'
                  AND column_name = 'colour_name') THEN
       UPDATE product_variants
          SET title = COALESCE(NULLIF(colour_name, ''), 'Default Title')
        WHERE title IS NULL;
       UPDATE product_variants
          SET option_values = CASE
                WHEN NULLIF(colour_name, '') IS NULL THEN '["Default Title"]'::jsonb
                ELSE to_jsonb(ARRAY[colour_name])
              END
        WHERE option_values IS NULL;
     ELSE
       UPDATE product_variants
          SET title = 'Default Title'
        WHERE title IS NULL;
       UPDATE product_variants
          SET option_values = '["Default Title"]'::jsonb
        WHERE option_values IS NULL;
     END IF;
     IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'product_variants'
                  AND column_name = 'price') THEN
       UPDATE product_variants
          SET selling_price = price
        WHERE selling_price IS NULL AND price IS NOT NULL;
     END IF;
     -- One-time migration to the explicit add-on column. Before this column
     -- existed, selling_price held the GST-INCLUSIVE ADD-ON for a real option. Seed the
     -- new column with its EX-GST share, then materialise the EFFECTIVE GST-inclusive price in selling_price
     -- (base + add-on × 1.03). The price_adjustment IS NULL guard makes this safe to
     -- re-run on every boot and on installs that already use the new shape.
     UPDATE product_variants
        SET price_adjustment = ROUND((COALESCE(selling_price, 0) / 1.03)::numeric, 2)
      WHERE price_adjustment IS NULL
        AND COALESCE(lower(btrim(title)), '') NOT IN ('', 'default title');
     UPDATE product_variants
        SET price_adjustment = 0
      WHERE price_adjustment IS NULL;
     UPDATE product_variants v
        SET selling_price = ROUND((COALESCE(p.selling_price, 0) + COALESCE(v.price_adjustment, 0) * 1.03)::numeric, 2)
       FROM products p
      WHERE p.id = v.product_id
        AND COALESCE(lower(btrim(v.title)), '') NOT IN ('', 'default title')
        AND ROUND((COALESCE(p.selling_price, 0) + COALESCE(v.price_adjustment, 0) * 1.03)::numeric, 2)
            IS DISTINCT FROM v.selling_price;
   END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS product_variants_sku_idx ON product_variants (sku)`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS barcode text`,
  `ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS shopify_variant_id text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS product_variants_shopify_variant_id_idx ON product_variants (shopify_variant_id) WHERE shopify_variant_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS product_variants_product_id_idx ON product_variants (product_id)`,
  // Barcode identity: one barcode identifies exactly one product or variant.
  // Partial unique indexes (empty/NULL exempt) are the database backstop;
  // generation/claiming runs under an advisory lock in src/lib/barcodeIdentity.ts.
  // The DO block keeps an existing install with legacy duplicate values from
  // failing to boot: the index is simply retried on the next boot once the
  // duplicates are resolved, and the application still prevents new duplicates.
  `CREATE INDEX IF NOT EXISTS products_barcode_idx ON products (barcode) WHERE barcode IS NOT NULL AND barcode <> ''`,
  `DO $$ BEGIN
     BEGIN
       CREATE UNIQUE INDEX IF NOT EXISTS products_barcode_unique_idx ON products (barcode) WHERE barcode IS NOT NULL AND barcode <> '';
     EXCEPTION WHEN unique_violation THEN
       RAISE NOTICE 'products: duplicate legacy barcodes exist; unique barcode index deferred';
     END;
   END $$`,
  `CREATE INDEX IF NOT EXISTS product_variants_barcode_idx ON product_variants (barcode) WHERE barcode IS NOT NULL AND barcode <> ''`,
  `DO $$ BEGIN
     BEGIN
       CREATE UNIQUE INDEX IF NOT EXISTS product_variants_barcode_unique_idx ON product_variants (barcode) WHERE barcode IS NOT NULL AND barcode <> '';
     EXCEPTION WHEN unique_violation THEN
       RAISE NOTICE 'product_variants: duplicate legacy barcodes exist; unique barcode index deferred';
     END;
   END $$`,
]

/**
 * Inventory pricing collections and their categories. Declared once and
 * applied from both createSchema (fresh installs) and applyUpgrades (existing
 * installs), like STOCK_LEDGER_DDL. The rows themselves are seeded separately
 * (src/db/collectionsSeed.ts) so a rename survives every boot.
 */
const COLLECTIONS_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS collections (
    id text PRIMARY KEY,
    name text NOT NULL,
    pricing_type text NOT NULL DEFAULT 'fixed',
    is_system boolean NOT NULL DEFAULT false,
    created_at timestamp,
    updated_at timestamp
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS collections_name_unique ON collections (name)`,
  `CREATE TABLE IF NOT EXISTS product_categories (
    id text PRIMARY KEY,
    collection_id text NOT NULL REFERENCES collections(id),
    name text NOT NULL,
    prefix text NOT NULL,
    created_at timestamp,
    updated_at timestamp
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS product_categories_name_unique ON product_categories (name)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS product_categories_prefix_unique ON product_categories (prefix)`,
  `CREATE INDEX IF NOT EXISTS product_categories_collection_idx ON product_categories (collection_id)`,
  // Products link to their collection/category by stable id. Existing rows stay
  // NULL and keep their free-text category/collection (and their pricing), so
  // the catalogue is untouched; new products created through the dialog carry
  // the link. Same statements as drizzle/0012_product_collection_links.sql.
  `ALTER TABLE products ADD COLUMN IF NOT EXISTS collection_id text`,
  `ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id text`,
  `CREATE INDEX IF NOT EXISTS products_collection_id_idx ON products (collection_id)`,
  `CREATE INDEX IF NOT EXISTS products_category_id_idx ON products (category_id)`,
]

async function createSchema(sql: postgres.Sql): Promise<void> {
  await sql.begin(async (tx) => {
    // ── Identity ──────────────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS roles (
        id text PRIMARY KEY,
        name text NOT NULL,
        description text,
        permissions jsonb NOT NULL,
        is_system boolean NOT NULL DEFAULT false,
        created_at timestamp,
        CONSTRAINT roles_name_unique UNIQUE (name)
      )`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS users (
        id text PRIMARY KEY,
        name text NOT NULL,
        email text NOT NULL,
        username text,
        password_hash text,
        role text NOT NULL,
        last_login timestamp,
        status text NOT NULL,
        avatar_color text,
        permissions jsonb,
        email_verified boolean,
        require_password_change boolean,
        reset_token text,
        reset_token_expiry timestamp,
        email_verification_token text,
        email_verification_expiry timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email)`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users (username)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS sessions (
        token text PRIMARY KEY,
        user_id text NOT NULL,
        created_at timestamp,
        expires_at timestamp
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS login_attempts (
        identifier text PRIMARY KEY,
        count integer NOT NULL DEFAULT 0,
        last_attempt timestamp
      )`)

    // Per-IP rate-limit counters (express-rate-limit store) — kept in the DB
    // so restarts don't reset login/password-reset budgets.
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS rate_limit_hits (
        key text PRIMARY KEY,
        count integer NOT NULL DEFAULT 0,
        reset_at timestamptz
      )`)

    // Seen Shopify webhook delivery ids (replay/retry dedupe, 3-day window).
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        webhook_id text PRIMARY KEY,
        seen_at timestamptz NOT NULL DEFAULT now()
      )`)

    // ── Settings & rates ──────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS settings (
        id text PRIMARY KEY,
        business_name text,
        gstin text,
        phone text,
        email text,
        address text,
        default_purity numeric,
        making_charge numeric,
        gst_rate numeric,
        currency text,
        invoice_prefix text,
        rate_source text,
        auto_update_mcx boolean,
        require_rate_approval boolean,
        auto_reconcile_razorpay boolean,
        notification_settings jsonb,
        payment_reminders boolean,
        low_stock_alerts boolean,
        daily_summary boolean,
        order_imports boolean,
        login_lockout_enabled boolean DEFAULT false,
        lockout_threshold integer DEFAULT 5,
        lockout_duration_minutes integer DEFAULT 15,
        rate_schedule jsonb,
        scheduled_rate_changes jsonb,
        shopify_store_url_encrypted text,
        shopify_access_token_encrypted text,
        shopify_api_version text,
        webhook_secret_encrypted text,
        db_host_encrypted text,
        db_port_encrypted text,
        db_database_encrypted text,
        db_user_encrypted text,
        db_password_encrypted text,
        updated_at timestamp
      )`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS silver_rates (
        id text PRIMARY KEY,
        purity numeric,
        rate numeric,
        previous_rate numeric,
        updated_at timestamp,
        change numeric,
        change_percent numeric,
        currency text,
        updated_by text,
        source text,
        sync_status text,
        approved_by text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS silver_rates_updated_at_idx ON silver_rates (updated_at)`)
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS silver_rate_requests (
        id text PRIMARY KEY,
        rate numeric,
        previous_rate numeric,
        status text NOT NULL DEFAULT 'pending',
        sync_first boolean NOT NULL DEFAULT false,
        requested_by text,
        requested_by_id text,
        requested_by_role text,
        requested_at timestamp,
        decided_by text,
        decided_by_id text,
        decided_at timestamp,
        decision_note text,
        result_note text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS silver_rate_requests_status_idx ON silver_rate_requests (status)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS silver_rate_requests_requested_at_idx ON silver_rate_requests (requested_at)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS gold_rates (
        id text PRIMARY KEY,
        rate numeric NOT NULL,
        purity numeric NOT NULL DEFAULT 99.9,
        currency text NOT NULL DEFAULT 'INR',
        source text,
        updated_at timestamp DEFAULT now()
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS gold_rates_updated_at_idx ON gold_rates (updated_at)`)

    // ── Catalog & inventory ───────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS products (
        id text PRIMARY KEY,
        name text NOT NULL,
        sku text NOT NULL,
        barcode text,
        huid text,
        category text NOT NULL,
        collection text,
        purity numeric,
        gross_weight numeric,
        stone_weight numeric,
        net_weight numeric,
        making_charge numeric,
        gst numeric,
        hsn text,
        supplier text,
        supplier_id text,
        silver_rate numeric,
        selling_price numeric,
        piece_rate_product boolean NOT NULL DEFAULT false,
        fixed_piece_rate numeric,
        compare_at_price numeric,
        cost_price numeric,
        stock integer,
        reorder_level integer,
        shopify_status text,
        shopify_id text,
        status text,
        image text,
        images jsonb,
        description text,
        vendor text,
        product_type text,
        tags text,
        track_inventory boolean NOT NULL DEFAULT true,
        charge_on_tax boolean NOT NULL DEFAULT true,
        created_at timestamp,
        updated_at timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS products_sku_idx ON products (sku)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS products_shopify_id_idx ON products (shopify_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS products_category_idx ON products (category)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS products_status_idx ON products (status)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS products_shopify_status_idx ON products (shopify_status)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS products_supplier_id_idx ON products (supplier_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS products_name_search_idx ON products USING gin (to_tsvector('english', name))`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS customers (
        id text PRIMARY KEY,
        name text NOT NULL,
        email text,
        phone text,
        city text,
        province text,
        address text,
        shopify_id text,
        email_verified boolean,
        orders integer,
        total_spent numeric,
        status text,
        joined date
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS customers_shopify_id_idx ON customers (shopify_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS customers_email_idx ON customers (email)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS customers_phone_idx ON customers (phone)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS customers_name_search_idx ON customers USING gin (to_tsvector('english', name))`)
    for (const stmt of CUSTOMER_ADDRESS_DDL) await tx.unsafe(stmt)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS suppliers (
        id text PRIMARY KEY,
        name text NOT NULL,
        contact text,
        phone text,
        alternate_phone text,
        email text,
        gstin text,
        city text,
        address text,
        status text,
        outstanding numeric
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_idx ON suppliers (name)`)
    // A GSTIN identifies one taxpayer, so it may not be reused across suppliers.
    // Partial so the many legacy rows that carry no GSTIN stay valid.
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS suppliers_gstin_idx ON suppliers (lower(gstin)) WHERE gstin IS NOT NULL AND gstin <> ''`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS inventory_locations (
        id text PRIMARY KEY,
        name text NOT NULL,
        type text,
        city text,
        manager text
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS inventory_locations_name_idx ON inventory_locations (name)`)
    // The CREATE TABLE above deliberately does not carry the mapping column;
    // it is declared once in INVENTORY_LOCATION_SHOPIFY_DDL and applied here
    // (fresh) and from applyUpgrades (existing) so the two paths cannot drift.
    for (const stmt of INVENTORY_LOCATION_SHOPIFY_DDL) await tx.unsafe(stmt)

    // ── Sales ─────────────────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS sales_orders (
        id text PRIMARY KEY,
        shopify_id text,
        internal_id text,
        customer text,
        customer_shopify_id text,
        customer_email text,
        customer_phone text,
        value numeric,
        payment text,
        fulfillment text,
        invoice text,
        status text,
        date timestamp,
        items integer,
        tags text,
        currency text,
        discount numeric,
        line_items jsonb,
        billing_address jsonb,
        shipping_address jsonb,
        is_booking boolean,
        advance_paid numeric,
        note text,
        expected_delivery timestamp,
        gst numeric,
        shopify_gid text,
        shopify_financial_status text,
        shopify_fulfillment_status text,
        tracking_number text,
        tracking_company text,
        tracking_url text,
        fulfillment_ids jsonb,
        cancelled_at timestamp,
        closed_at timestamp,
        shopify_synced_at timestamp,
        shopify_store text,
        created_at timestamp DEFAULT now(),
        updated_at timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS sales_orders_shopify_id_idx ON sales_orders (shopify_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_orders_shopify_gid_idx ON sales_orders (shopify_gid)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_orders_customer_idx ON sales_orders (customer)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_orders_date_idx ON sales_orders (date)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS order_events (
        id text PRIMARY KEY,
        order_id text,
        event text,
        details text,
        actor text,
        created_at timestamp
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS order_events_order_id_idx ON order_events (order_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS order_events_created_idx ON order_events (created_at)`)

    // Booking allocation planning (Bookings Phase 3): additive — bookings
    // without rows here (every legacy/single-store booking) are unaffected.
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS booking_allocations (
        id text PRIMARY KEY,
        order_id text NOT NULL,
        line_index integer NOT NULL,
        product_id text NOT NULL,
        variant_id text,
        sku text NOT NULL,
        location_id text NOT NULL,
        quantity integer NOT NULL,
        created_at timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS booking_allocations_line_store_idx ON booking_allocations (order_id, line_index, location_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS booking_allocations_order_idx ON booking_allocations (order_id)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS sales_invoices (
        id text PRIMARY KEY,
        number text NOT NULL,
        shopify_order text,
        customer text,
        customer_email text,
        customer_phone text,
        customer_address text,
        customer_city text,
        customer_state text,
        customer_pincode text,
        silver_value numeric,
        making_charge numeric,
        subtotal numeric,
        gst numeric,
        gst_amount numeric,
        discount numeric,
        grand_total numeric,
        payment_method text,
        payment_status text,
        payment_id text,
        status text,
        date timestamp,
        due_date timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS sales_invoices_number_idx ON sales_invoices (number)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_invoices_shopify_order_idx ON sales_invoices (shopify_order)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS sales_invoice_items (
        id text PRIMARY KEY,
        invoice_id text NOT NULL,
        product text,
        sku text,
        price_adjustment numeric,
        qty integer,
        weight numeric,
        silver_rate numeric,
        making_charge numeric,
        tax numeric,
        amount numeric
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_invoice_items_invoice_id_idx ON sales_invoice_items (invoice_id)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS sales_returns (
        id text PRIMARY KEY,
        number text NOT NULL,
        invoice_id text,
        credit_note_number text,
        restocked boolean,
        return_items jsonb,
         "order" text,
        customer text,
        items integer,
        amount numeric,
        currency text,
        status text,
        date timestamp,
        order_id text,
        customer_email text,
        reason text,
        notes text,
        source text,
        shopify_return_id text,
        received_items jsonb,
        requested_at timestamp,
        received_at timestamp,
        completed_at timestamp,
        created_by text,
        updated_at timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS sales_returns_number_idx ON sales_returns (number)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_returns_customer_idx ON sales_returns (customer)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_returns_date_idx ON sales_returns (date)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS sales_returns_order_id_idx ON sales_returns (order_id)`)

    // Money refunds, their line items and the sync log. Kept separate from
    // sales_returns: goods and money are different events (a refund can exist
    // with no physical return, and a return can be received with no refund).
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS refunds (
        id text PRIMARY KEY,
        number text NOT NULL,
        shopify_refund_id text,
        shopify_order text,
        order_id text,
        invoice_number text,
        return_id text,
        customer text,
        customer_email text,
        source text NOT NULL,
        status text NOT NULL,
        requested_amount numeric,
        amount numeric,
        refunded_amount numeric,
        currency text,
        payment_method text,
        gateway text,
        transaction_ids text,
        note text,
        sync_error text,
        attempts integer NOT NULL DEFAULT 0,
        created_by text,
        idempotency_key text,
        created_at timestamp,
        processed_at timestamp,
        updated_at timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS refunds_number_idx ON refunds (number)`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS refunds_shopify_refund_id_idx ON refunds (shopify_refund_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refunds_shopify_order_idx ON refunds (shopify_order)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refunds_order_id_idx ON refunds (order_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refunds_created_at_idx ON refunds (created_at)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refunds_status_idx ON refunds (status)`)
    await tx.unsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS refunds_idempotency_key_idx ON refunds (idempotency_key) WHERE idempotency_key IS NOT NULL`,
    )

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS refund_line_items (
        id text PRIMARY KEY,
        refund_id text NOT NULL REFERENCES refunds(id) ON DELETE CASCADE,
        shopify_line_item_id text,
        product text,
        sku text,
        quantity integer,
        amount numeric,
        restock_type text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refund_line_items_refund_id_idx ON refund_line_items (refund_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refund_line_items_sku_idx ON refund_line_items (sku)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS refund_sync_events (
        id text PRIMARY KEY,
        refund_id text,
        action text NOT NULL,
        status text NOT NULL,
        message text,
        created_at timestamp
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refund_sync_events_refund_id_idx ON refund_sync_events (refund_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS refund_sync_events_created_at_idx ON refund_sync_events (created_at)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS quotations (
        id text PRIMARY KEY,
        number text NOT NULL,
        customer text,
        customer_phone text,
        customer_email text,
        customer_address text,
        customer_city text,
        customer_state text,
        customer_pincode text,
        subtotal numeric,
        gst numeric,
        gst_amount numeric,
        discount numeric,
        grand_total numeric,
        notes text,
        status text NOT NULL DEFAULT 'draft',
        valid_until timestamp,
        converted_invoice text,
        converted_at timestamp,
        created_by text,
        date timestamp NOT NULL DEFAULT now(),
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS quotations_number_unique ON quotations (number)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS quotations_status_idx ON quotations (status)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS quotations_customer_idx ON quotations (customer)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS quotations_date_idx ON quotations (date)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS quotation_items (
        id text PRIMARY KEY,
        quotation_id text NOT NULL,
        product text,
        sku text,
        price_adjustment numeric,
        qty integer,
        weight numeric,
        silver_rate numeric,
        making_charge numeric,
        amount numeric
      )`)
    await tx.unsafe(`ALTER TABLE quotation_items ADD COLUMN IF NOT EXISTS price_adjustment numeric`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS quotation_items_quotation_id_idx ON quotation_items (quotation_id)`)

    // ── Purchases & stock ─────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id text PRIMARY KEY,
        number text NOT NULL,
        supplier text,
        supplier_id text,
        items integer,
        qty integer,
        weight numeric,
        value numeric,
        gst numeric DEFAULT 3,
        gst_amount numeric,
        discount numeric DEFAULT 0,
        grand_total numeric,
        notes text,
        expected_date timestamp,
        status text,
        date timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS purchase_orders_number_idx ON purchase_orders (number)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx ON purchase_orders (supplier)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS purchase_invoices (
        id text PRIMARY KEY,
        number text NOT NULL,
        supplier text,
        location_id text,
        items integer,
        qty integer,
        weight numeric,
        rate numeric,
        cost numeric,
        tax numeric,
        total numeric,
        status text,
        date timestamp
      )`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS paid_amount numeric DEFAULT 0`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS supplier_gstin text`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS supplier_state text`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS cgst numeric`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS sgst numeric`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS igst numeric`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS tcs_rate numeric`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS tcs_amount numeric`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_method text`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_detail text`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_ifsc text`)
    await tx.unsafe(`ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS invoice_number text`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_invoices_status_idx ON purchase_invoices (status)`)

    // Purchase line items — what arrives, and what adds to stock.
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS purchase_invoice_items (
        id text PRIMARY KEY,
        invoice_id text NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
        product text,
        sku text,
        qty numeric DEFAULT 1,
        weight numeric,
        rate numeric,
        cost numeric,
        tax numeric,
        amount numeric
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_invoice_items_invoice_id_idx ON purchase_invoice_items (invoice_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_invoice_items_sku_idx ON purchase_invoice_items (sku)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id text PRIMARY KEY,
        order_id text NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        product text,
        sku text,
        qty numeric DEFAULT 1,
        weight numeric,
        rate numeric,
        amount numeric
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_order_items_order_id_idx ON purchase_order_items (order_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_order_items_sku_idx ON purchase_order_items (sku)`)

    // Supplier payment ledger + how each payment was allocated.
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS supplier_payments (
        id text PRIMARY KEY,
        ref text,
        supplier text,
        amount numeric NOT NULL,
        method text,
        note text,
        date timestamp,
        created_by text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS supplier_payments_supplier_idx ON supplier_payments (supplier)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS supplier_payments_date_idx ON supplier_payments (date)`)
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS supplier_payment_allocations (
        id text PRIMARY KEY,
        payment_id text NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
        invoice_id text,
        invoice_number text,
        amount numeric NOT NULL
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS supplier_payment_allocations_payment_id_idx ON supplier_payment_allocations (payment_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS supplier_payment_allocations_invoice_id_idx ON supplier_payment_allocations (invoice_id)`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS purchase_invoices_number_idx ON purchase_invoices (number)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS purchase_returns (
        id text PRIMARY KEY,
        number text NOT NULL,
        supplier text,
        items integer,
        weight numeric,
        amount numeric,
        status text,
        date timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS purchase_returns_number_idx ON purchase_returns (number)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_returns_supplier_idx ON purchase_returns (supplier)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS purchase_returns_date_idx ON purchase_returns (date)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS stock_transfers (
        id text PRIMARY KEY,
        number text NOT NULL,
        "from" text,
        "to" text,
        product text,
        sku text,
        qty integer,
        weight numeric,
        initiated_by text,
        status text,
        date timestamp
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS stock_transfers_number_idx ON stock_transfers (number)`)

    for (const stmt of STOCK_LEDGER_DDL) await tx.unsafe(stmt)
    for (const stmt of SHOPIFY_OUTBOUND_DDL) await tx.unsafe(stmt)
    for (const stmt of COLLECTIONS_DDL) await tx.unsafe(stmt)
    for (const stmt of BOOKING_FULFILMENT_DDL) await tx.unsafe(stmt)
    for (const stmt of INVOICE_VARIANT_DDL) await tx.unsafe(stmt)
    for (const stmt of INVOICE_LINE_DETAIL_DDL) await tx.unsafe(stmt)
    for (const stmt of INVOICE_LINE_VALUE_DDL) await tx.unsafe(stmt)
    for (const stmt of SHOP_SALE_INVOICE_DDL) await tx.unsafe(stmt)

    // ── Finance ───────────────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS payments (
        id text PRIMARY KEY,
        ref text,
        invoice text,
        customer text,
        amount numeric,
        method text,
        gateway text,
        status text,
        date timestamp,
        reconciled boolean
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS payments_ref_idx ON payments (ref)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS payments_invoice_idx ON payments (invoice)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS ledger_entries (
        id text PRIMARY KEY,
        date date,
        description text,
        ref text,
        debit numeric,
        credit numeric
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS ledger_entries_date_idx ON ledger_entries (date)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS ledger_entries_ref_idx ON ledger_entries (ref)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS expenses (
        id text PRIMARY KEY,
        category text,
        description text,
        amount numeric,
        payment_method text,
        date timestamp,
        status text,
        by text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS expenses_date_idx ON expenses (date)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS bank_accounts (
        id text PRIMARY KEY,
        name text NOT NULL,
        bank text,
        account_number text,
        account_number_encrypted text,
        balance numeric,
        ifsc text
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS bank_accounts_name_idx ON bank_accounts (name)`)

    // ── Operations / audit / notifications ────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS shipments (
        id text PRIMARY KEY,
        order_id text NOT NULL,
        order_ref text,
        customer text,
        courier text,
        tracking_number text,
        status text NOT NULL DEFAULT 'pending',
        dispatched_at timestamp,
        expected_delivery date,
        delivered_at timestamp,
        notes text,
        created_at timestamp
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS shipments_order_id_idx ON shipments (order_id)`)
    // Fresh installs have no legacy duplicates. Existing installs are handled
    // by ensureShipmentUniqueIndex() on the upgrade path (dedupe, then index).
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS shipments_order_id_unique_idx ON shipments (order_id)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS activity_logs (
        id text PRIMARY KEY,
        timestamp timestamp,
        "user" text,
        user_id text,
        role text,
        action text,
        module text,
        entity text,
        details text,
        ip text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS activity_logs_timestamp_idx ON activity_logs (timestamp)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id text PRIMARY KEY,
        timestamp timestamp,
        "user" text,
        action text,
        module text,
        entity text,
        changes text,
        ip text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS audit_logs_timestamp_idx ON audit_logs (timestamp)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS sync_logs (
        id text PRIMARY KEY,
        entity text,
        shopify_id text,
        direction text,
        action text,
        status text,
        time timestamp,
        error text,
        retry boolean
      )`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS notification_log (
        id text PRIMARY KEY,
        kind text NOT NULL,
        channel text NOT NULL,
        recipient text,
        ref text,
        status text NOT NULL,
        error text,
        created_at timestamp
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS notification_log_created_idx ON notification_log (created_at)`)

    // ── Batch / lot tracking ──────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS batches (
        id text PRIMARY KEY,
        product_id text NOT NULL,
        batch_number text NOT NULL,
        quantity integer NOT NULL DEFAULT 0,
        cost_price numeric,
        manufacturing_date date,
        expiry_date date,
        supplier text,
        status text DEFAULT 'active',
        created_at timestamp DEFAULT now()
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS batches_product_idx ON batches (product_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS batches_number_idx ON batches (batch_number)`)

    // ── Manufacturing / BOM ───────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS boms (
        id text PRIMARY KEY,
        name text NOT NULL,
        product_id text,
        description text,
        yield_qty integer DEFAULT 1,
        total_cost numeric,
        status text DEFAULT 'active',
        created_at timestamp DEFAULT now()
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS boms_product_idx ON boms (product_id)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS bom_items (
        id text PRIMARY KEY,
        bom_id text NOT NULL,
        product_id text NOT NULL,
        quantity numeric,
        unit text DEFAULT 'g',
        wastage_percent numeric,
        cost numeric
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS bom_items_bom_idx ON bom_items (bom_id)`)

    // ── Karigar (artisan / worker) ────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS karigars (
        id text PRIMARY KEY,
        name text NOT NULL,
        phone text,
        specialty text,
        rate numeric,
        rate_type text DEFAULT 'per_gram',
        balance numeric,
        address text,
        status text DEFAULT 'active',
        created_at timestamp DEFAULT now()
      )`)

    // ── Multi-branch ──────────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS branches (
        id text PRIMARY KEY,
        name text NOT NULL,
        code text NOT NULL,
        address text,
        phone text,
        manager_name text,
        is_active boolean DEFAULT true,
        created_at timestamp DEFAULT now()
      )`)
    await tx.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS branches_code_unique ON branches (code)`)

    // ── Loyalty ───────────────────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS loyalty_transactions (
        id text PRIMARY KEY,
        customer_id text NOT NULL,
        invoice_id text,
        invoice_number text,
        type text NOT NULL,
        points numeric NOT NULL,
        balance_after numeric,
        note text,
        created_by text,
        source text,
        external_ref text,
        value numeric,
        expires_at timestamp,
        date timestamp NOT NULL DEFAULT now()
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS loyalty_transactions_customer_id_idx ON loyalty_transactions (customer_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS loyalty_transactions_invoice_id_idx ON loyalty_transactions (invoice_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS loyalty_transactions_date_idx ON loyalty_transactions (date)`)

    // ── Multi-currency support ─────────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS currencies (
        id text PRIMARY KEY,
        code text NOT NULL,
        name text NOT NULL,
        symbol text NOT NULL,
        exchange_rate numeric,
        is_active boolean DEFAULT true,
        updated_at timestamp DEFAULT now(),
        CONSTRAINT currencies_code_unique UNIQUE (code)
      )`)

    // ── Double-entry accounting ──────────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS accounts (
        id text PRIMARY KEY,
        code text NOT NULL,
        name text NOT NULL,
        type text NOT NULL,
        sub_type text,
        parent_id text,
        is_group boolean DEFAULT false,
        opening_balance numeric DEFAULT 0,
        current_balance numeric DEFAULT 0,
        currency text DEFAULT 'INR',
        branch_id text,
        is_active boolean DEFAULT true,
        created_at timestamp DEFAULT now(),
        CONSTRAINT accounts_code_unique UNIQUE (code)
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS accounts_type_idx ON accounts (type)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS journal_entries (
        id text PRIMARY KEY,
        entry_number text NOT NULL,
        date date NOT NULL,
        description text,
        reference text,
        reference_type text,
        reference_id text,
        source text,
        is_auto boolean DEFAULT true,
        branch_id text,
        created_by text,
        created_at timestamp DEFAULT now(),
        CONSTRAINT journal_entries_entry_number_unique UNIQUE (entry_number)
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS journal_entries_date_idx ON journal_entries (date)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS journal_entries_ref_idx ON journal_entries (reference_type, reference_id)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS journal_entry_lines (
        id text PRIMARY KEY,
        journal_entry_id text NOT NULL,
        account_id text NOT NULL,
        debit numeric DEFAULT 0,
        credit numeric DEFAULT 0,
        description text,
        branch_id text
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS jel_entry_idx ON journal_entry_lines (journal_entry_id)`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS jel_account_idx ON journal_entry_lines (account_id)`)

    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS financial_periods (
        id text PRIMARY KEY,
        name text NOT NULL,
        start_date date NOT NULL,
        end_date date NOT NULL,
        is_open boolean DEFAULT true,
        closed_at timestamp
      )`)

    // ── Printable designer templates ────────────────────────────────────
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS print_templates (
        id text PRIMARY KEY,
        doc_type text NOT NULL,
        name text NOT NULL,
        config jsonb NOT NULL,
        is_default boolean NOT NULL DEFAULT false,
        updated_at timestamp
      )`)
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS print_templates_doc_type_idx ON print_templates (doc_type)`)
  })
}

async function seedDefaults(db: ReturnType<typeof drizzle>): Promise<{ adminPassword?: string }> {
  // Default roles
  for (const [i, name] of roleNames.entries()) {
    const existing = await db.select().from(schema.roles).where(eq(schema.roles.name, name)).limit(1)
    if (existing[0]) continue
    await db.insert(schema.roles).values({
      id: `ROLE${i + 1}`,
      name,
      description:
        name === 'Super Admin'
          ? 'Full access to every module'
          : 'No modules by default — a super admin grants access per user',
      permissions: defaultRolePermissions(name),
      isSystem: true,
      createdAt: new Date().toISOString(),
    })
    logger.info({ role: name }, 'Bootstrap: seeded role')
  }

  // Initial admin user (only when no users exist at all)
  const users = await db.select({ id: schema.users.id }).from(schema.users).limit(1)
  let generatedAdminPassword: string | undefined
  if (users.length === 0) {
    // Deterministic superadmin credential for every fresh install: the same
    // owner account ships on every new system — username "admin", password
    // below (SEED_ADMIN_PASSWORD overrides it). The earlier one-time random
    // secret made new installs look broken: it was shown once in a dialog,
    // easy to mistype, and five bad attempts hit the 15-minute lockout —
    // leaving users unable to log in with the "auto-generated" credential.
    // The default is published in this repo, so two things bound the
    // exposure: the server binds to 127.0.0.1 only, and requirePasswordChange
    // below forces a new password at the first sign-in — the default never
    // survives the initial setup screen.
    const tempPassword = seedAdminPassword()
    generatedAdminPassword = tempPassword
    const passwordHash = await argon2.hash(tempPassword)
    await db.insert(schema.users).values({
      id: randomBytes(8).toString('hex'),
      name: 'Administrator',
      email: 'admin@opalline.local',
      username: 'admin',
      passwordHash,
      role: 'Super Admin',
      status: 'active',
      requirePasswordChange: true,
      // No personal override: the owner is the superadmin who turns modules on
      // for everyone else, and must always inherit the Super Admin role.
      permissions: null,
    })
    logger.info('Bootstrap: created initial admin user')
    if (!isPublicHost()) {
      console.log('\n══════════════════════════════════════════════════════')
      console.log('  Initial admin account created:')
      console.log('    Username: admin')
      console.log(`    Password: ${tempPassword}`)
      console.log('  You will be asked to set a new password at first login.')
      console.log('══════════════════════════════════════════════════════\n')
    } else {
      logger.info('Bootstrap: admin password was not written to the log')
    }
    // Hand the one-time credential to the desktop app so it can show the real
    // password in its first-run dialog instead of a hardcoded placeholder.
    // The desktop shell deletes this file as soon as it has displayed it.
    const dataDir = process.env.APP_DATA_DIR?.trim()
    if (dataDir) {
      try {
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(
          join(dataDir, 'first-run-credentials.json'),
          JSON.stringify({ username: 'admin', password: tempPassword, createdAt: new Date().toISOString() }, null, 2),
          { encoding: 'utf8', mode: 0o600 },
        )
      } catch (err) {
        logger.warn({ err: (err as Error)?.message }, 'Bootstrap: could not write first-run credentials file')
      }
    }
  }

  // Settings row
  const settings = await db.select({ id: schema.settings.id }).from(schema.settings).limit(1)
  if (settings.length === 0) {
    await db.insert(schema.settings).values({ id: 'app', gstRate: 3, invoicePrefix: 'SI', currency: 'INR' })
    logger.info('Bootstrap: seeded default settings')
  }

  // Default currencies
  const existingCurrencies = await db.select({ id: schema.currencies.id }).from(schema.currencies).limit(1)
  if (existingCurrencies.length === 0) {
    const defaultCurrencies = [
      { id: 'CUR1', code: 'INR', name: 'Indian Rupee', symbol: '\u20B9', exchangeRate: 1 },
      { id: 'CUR2', code: 'USD', name: 'US Dollar', symbol: '$', exchangeRate: 83 },
      { id: 'CUR3', code: 'EUR', name: 'Euro', symbol: '\u20AC', exchangeRate: 90 },
      { id: 'CUR4', code: 'GBP', name: 'British Pound', symbol: '\u00A3', exchangeRate: 105 },
      { id: 'CUR5', code: 'AED', name: 'UAE Dirham', symbol: 'AED', exchangeRate: 22.5 },
      { id: 'CUR6', code: 'SAR', name: 'Saudi Riyal', symbol: 'SAR', exchangeRate: 22 },
    ]
    for (const c of defaultCurrencies) {
      await db.insert(schema.currencies).values({ ...c, isActive: true, updatedAt: new Date().toISOString() })
    }
    logger.info('Bootstrap: seeded default currencies')
  }

  // Default chart of accounts for Indian jewelry business
  const existingAccounts = await db.select({ id: schema.accounts.id }).from(schema.accounts).limit(1)
  if (existingAccounts.length === 0) {
    const defaultAccounts = [
      { id: 'ACC1001', code: '1001', name: 'Cash in Hand', type: 'asset', subType: 'current_asset' },
      { id: 'ACC1002', code: '1002', name: 'Bank Account', type: 'asset', subType: 'current_asset' },
      { id: 'ACC1003', code: '1003', name: 'Accounts Receivable', type: 'asset', subType: 'current_asset' },
      { id: 'ACC1004', code: '1004', name: 'Inventory - Raw Materials', type: 'asset', subType: 'current_asset' },
      { id: 'ACC1005', code: '1005', name: 'Inventory - Finished Goods', type: 'asset', subType: 'current_asset' },
      { id: 'ACC1006', code: '1006', name: 'GST Input Credit', type: 'asset', subType: 'current_asset' },
      { id: 'ACC2001', code: '2001', name: 'Accounts Payable', type: 'liability', subType: 'current_liability' },
      { id: 'ACC2002', code: '2002', name: 'GST Output', type: 'liability', subType: 'current_liability' },
      { id: 'ACC2003', code: '2003', name: 'TDS Payable', type: 'liability', subType: 'current_liability' },
      { id: 'ACC2004', code: '2004', name: 'TCS Payable', type: 'liability', subType: 'current_liability' },
      { id: 'ACC3001', code: '3001', name: "Owner's Equity", type: 'equity', subType: 'equity' },
      { id: 'ACC3002', code: '3002', name: 'Retained Earnings', type: 'equity', subType: 'equity' },
      { id: 'ACC4001', code: '4001', name: 'Sales Revenue', type: 'revenue', subType: 'operating_revenue' },
      { id: 'ACC4002', code: '4002', name: 'Other Income', type: 'revenue', subType: 'other_income' },
      { id: 'ACC5001', code: '5001', name: 'Cost of Goods Sold', type: 'expense', subType: 'cost_of_goods_sold' },
      { id: 'ACC5002', code: '5002', name: 'Salaries Expense', type: 'expense', subType: 'operating_expense' },
      { id: 'ACC5003', code: '5003', name: 'Rent Expense', type: 'expense', subType: 'operating_expense' },
      { id: 'ACC5004', code: '5004', name: 'Utilities Expense', type: 'expense', subType: 'operating_expense' },
      { id: 'ACC5005', code: '5005', name: 'Office Supplies', type: 'expense', subType: 'operating_expense' },
    ]
    for (const a of defaultAccounts) {
      await db.insert(schema.accounts).values({ ...a, currency: 'INR', isActive: true, createdAt: new Date().toISOString() })
    }
    logger.info('Bootstrap: seeded default chart of accounts')
  }
  return { adminPassword: generatedAdminPassword }
}

/**
 * One-time repair for installs that were bootstrapped before the Admin role
 * gained system.delete. The role row stores a snapshot of the defaults, so
 * changing defaultRolePermissions() alone would never reach an existing
 * database. Only the exact legacy shape is rewritten, so a permission an
 * administrator has since customised by hand is left untouched.
 */
async function repairAdminRolePermissions(db: ReturnType<typeof drizzle>): Promise<void> {
  const [adminRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, 'Admin')).limit(1)
  if (!adminRole) return
  const current = (adminRole.permissions ?? {}) as Record<string, Record<string, boolean>>
  const system = current.system
  if (!system) return
  const isLegacyShape =
    system.delete === false && system.view === true && system.create === true && system.edit === true
  if (!isLegacyShape) return
  const next = { ...(current as Record<string, unknown>), system: { view: true, create: true, edit: true, delete: true } }
  await db.update(schema.roles).set({ permissions: next }).where(eq(schema.roles.id, adminRole.id))
  logger.info('Bootstrap: repaired Admin role to allow system deletes')
}

/**
 * The bootstrap owner used to be created with a personal permission override
 * that was a snapshot of the Admin defaults. That snapshot carried
 * system.delete = false, so repairing the role was not enough — the user's own
 * override kept winning in mergePermissions(). Clear the override so the owner
 * inherits the role again. Only an exact match of the legacy snapshot is
 * cleared; a genuinely customised override is left alone.
 */
async function repairAdminUserOverride(db: ReturnType<typeof drizzle>): Promise<void> {
  const current_default = defaultRolePermissions('Admin') as unknown as Record<string, Record<string, boolean>>
  const [owner] = await db.select().from(schema.users).where(eq(schema.users.username, 'admin')).limit(1)
  if (!owner?.permissions) return
  const current = owner.permissions as Record<string, { view?: boolean; create?: boolean; edit?: boolean; delete?: boolean; sections?: object }>
  if (MODULE_KEYS.some((key) => current[key]?.sections && Object.keys(current[key].sections ?? {}).length > 0)) return
  // Only the exact legacy snapshot qualifies: every module matches today's Admin
  // defaults, except system.delete which is still the old `false`.
  const isLegacySnapshot = MODULE_KEYS.every((key) => {
    const a = current[key]
    const b = current_default[key]
    if (!a || !b) return false
    if (key === 'system') return a.view === b.view && a.create === b.create && a.edit === b.edit && a.delete === false
    return a.view === b.view && a.create === b.create && a.edit === b.edit && a.delete === b.delete
  })
  if (!isLegacySnapshot) return
  await db.update(schema.users).set({ permissions: null }).where(eq(schema.users.id, owner.id))
  logger.info('Bootstrap: cleared the stale permission override on the admin user')
}

/**
 * Frozen copy of the per-role module defaults that shipped before module
 * access became superadmin-controlled. Role rows store a snapshot of their
 * defaults, so changing defaultRolePermissions() alone never reaches an
 * existing database. repairDefaultRolePermissions() matches this legacy shape
 * to recognise stock rows; it is deliberately frozen here — it must keep
 * describing what OLD installs stored, not what the code does today.
 */
function legacyDefaultRolePermissions(name: string): Permissions {
  const p = emptyPermissions()
  const all = { view: true, create: true, edit: true, delete: true }
  const view = { view: true, create: false, edit: false, delete: false }
  switch (name) {
    case 'Admin':
      for (const m of MODULES) p[m.key] = { ...all }
      break
    case 'Manager':
      p.dashboard = { ...view }
      p.sales = { ...all }
      p.inventory = { ...all }
      p.purchase = { view: true, create: true, edit: true, delete: false }
      p['silver-rate'] = { ...all }
      p.accounts = { ...view }
      p.shopify = { view: true, create: false, edit: false, delete: false }
      break
    case 'Accounts':
      p.accounts = { ...all }
      p.sales = { view: true, create: false, edit: true, delete: false }
      p.purchase = { ...view }
      p.reports = { ...view }
      p.dashboard = { ...view }
      p.shopify = { view: true, create: false, edit: false, delete: false }
      break
    case 'Purchase':
      p.purchase = { ...all }
      p.inventory = { view: true, create: false, edit: true, delete: false }
      p.reports = { ...view }
      p.dashboard = { ...view }
      p.shopify = { view: true, create: false, edit: false, delete: false }
      break
    case 'Sales':
      p.sales = { ...all }
      p.dashboard = { ...view }
      p.inventory = { ...view }
      p.shopify = { view: true, create: false, edit: false, delete: false }
      break
    case 'Shopify Manager':
      p.shopify = { ...all }
      p.inventory = { view: true, create: false, edit: true, delete: false }
      p.dashboard = { ...view }
      break
    case 'Customer Support':
      p.sales = { view: true, create: false, edit: true, delete: false }
      p.dashboard = { ...view }
      p.shopify = { view: true, create: false, edit: false, delete: false }
      break
    default:
      return p // unknown name: legacy default was empty, nothing to recognise
  }
  return p
}

function samePermissions(a: Permissions | null, b: Permissions): boolean {
  const x = (a ?? {}) as Permissions
  return MODULE_KEYS.every((k) => {
    const lhs = x[k]
    const rhs = b[k]
    if (!lhs || !rhs) return false
    if (lhs.sections && Object.keys(lhs.sections).length > 0) return false
    return lhs.view === rhs.view && lhs.create === rhs.create && lhs.edit === rhs.edit && lhs.delete === rhs.delete
  })
}

/**
 * Module access is now superadmin-controlled: no role except Super Admin
 * ships with modules, so the install owner must actually BE a Super Admin —
 * otherwise the account that is supposed to switch modules on would have no
 * modules itself. Promotes the bootstrap owner (username "admin", role Admin)
 * once; afterwards the role no longer reads 'Admin', so the repair is a no-op.
 */
async function repairOwnerSuperAdmin(db: ReturnType<typeof drizzle>): Promise<void> {
  const [owner] = await db.select().from(schema.users).where(eq(schema.users.username, 'admin')).limit(1)
  if (!owner || owner.role !== 'Admin') return
  await db.update(schema.users).set({ role: 'Super Admin' }).where(eq(schema.users.id, owner.id))
  logger.info('Bootstrap: promoted the install owner (admin) to Super Admin')
}

/**
 * One-time reset of the stock role snapshots to the new empty defaults.
 *
 * Only rows that exactly match the legacy default shape are rewritten — a
 * role an admin customised by hand, a custom role, and the Super Admin role
 * itself are left untouched. Once cleared a row no longer matches a legacy
 * shape, so re-running (every start) is a no-op.
 */
async function repairDefaultRolePermissions(db: ReturnType<typeof drizzle>): Promise<void> {
  const roles = await db.select().from(schema.roles)
  for (const role of roles) {
    if (role.isSystem !== true || role.name === 'Super Admin') continue
    const legacy = legacyDefaultRolePermissions(role.name)
    if (!MODULE_KEYS.some((k) => legacy[k]?.view || legacy[k]?.create || legacy[k]?.edit || legacy[k]?.delete)) continue
    if (!samePermissions(role.permissions as Permissions | null, legacy)) continue
    await db.update(schema.roles).set({ permissions: emptyPermissions() }).where(eq(schema.roles.id, role.id))
    logger.info({ role: role.name }, 'Bootstrap: cleared default module access (now superadmin-controlled)')
  }
}

/**
 * Run bootstrap when the database is fresh (no users table). Idempotent and
 * safe on every start; upgrades add missing columns/tables for existing DBs.
 */
export async function bootstrapDatabase(): Promise<{ ran: boolean; tablesCreated: boolean; adminPassword?: string }> {
  if (bootstrapped) return { ran: false, tablesCreated: false }
  bootstrapped = true
  if (!process.env.DATABASE_URL) return { ran: false, tablesCreated: false }

  const sql = getRawClient()
  if (!sql) throw new Error('Database client is not initialized')

  const hasUsers = await tableExists(sql, 'users')
  if (!hasUsers) {
    if (isPublicHost()) seedAdminPassword()
    logger.info('Bootstrap: fresh database detected — creating schema')
    await createSchema(sql)
    // Bring the fresh schema fully up to date BEFORE seeding defaults —
    // seedDefaults inserts columns (settings.pan, TDS/UPI flags, …) that
    // createSchema's baseline DDL does not include yet.
    await applyUpgrades(sql)
    // Foundation rows (collections + categories) before defaults, so a fresh
    // install can open Inventory → Collections & Categories immediately.
    await ensureCollectionFoundation(sql)
    const drizzleDb = drizzle(sql, { schema })
    const seeded = await seedDefaults(drizzleDb)
    await import('../supplierLinking')
      .then((m) => m.linkProductsToSuppliersSafe(sql))
      .catch(() => undefined)
    return { ran: true, tablesCreated: true, adminPassword: seeded.adminPassword }
  }

  // Existing DB: apply idempotent additions for upgrades
  await applyUpgrades(sql)
  // Seed the collection foundation without touching rows that already exist
  // (a renamed collection or an edited category is left exactly as it is).
  await ensureCollectionFoundation(sql)
  const upgradeDb = drizzle(sql, { schema })
  await repairAdminRolePermissions(upgradeDb).catch(() => undefined)
  await repairAdminUserOverride(upgradeDb).catch(() => undefined)
  await repairOwnerSuperAdmin(upgradeDb).catch(() => undefined)
  await repairDefaultRolePermissions(upgradeDb).catch(() => undefined)
  // Stock balances predate the movement ledger. Give them a dated opening
  // entry so an upgraded install has real history instead of a balance that
  // appears from nowhere on the day of its first sale.
  await import('../stock').then((m) => m.backfillOpeningBalances(upgradeDb)).catch(() => undefined)
  // Invoice items raised before the weight snapshot carried weight 0. Fill
  // them from the catalogue (net weight × qty) so totals, prints and the
  // dashboard agree with new invoices. Idempotent; failures are logged but
  // never block boot.
  await import('../invoiceWeights')
    .then((m) => m.backfillInvoiceItemWeights(upgradeDb))
    .then((n) => {
      if (n > 0) logger.info({ items: n }, 'Bootstrap: backfilled invoice item weights')
    })
    .catch((err) => logger.warn({ err: (err as Error)?.message }, 'Bootstrap: invoice weight backfill failed'))
  return { ran: true, tablesCreated: false }
}

/**
 * Idempotent schema additions applied on EVERY bootstrap. Runs on existing
 * databases to upgrade them in place, and on freshly created schemas so a
 * brand-new install is on the latest shape before defaults are seeded
 * (createSchema's baseline DDL can lag behind what seedDefaults inserts —
 * e.g. the settings TDS/UPI columns were only ever added here).
 */
async function applyUpgrades(sql: postgres.Sql): Promise<void> {
  const upgrades: string[] = [
    // Location first: stock locations are written by seeding and by every
    // route as soon as the server listens, so their columns must exist before
    // anything else in this list (or any request) touches the table.
    ...INVENTORY_LOCATION_SHOPIFY_DDL,
    ...STOCK_LEDGER_DDL,
    ...SHOPIFY_OUTBOUND_DDL,
    ...BOOKING_FULFILMENT_DDL,
    ...INVOICE_VARIANT_DDL,
    ...INVOICE_LINE_DETAIL_DDL,
    ...CUSTOMER_ADDRESS_DDL,
    ...INVOICE_LINE_VALUE_DDL,
    ...SHOP_SALE_INVOICE_DDL,
    ...RAZORPAY_RECONCILIATION_DDL,
      // Quotations carry the same durable variant add-on as invoices. Existing
      // installs need the column too, or a saved add-on is silently dropped.
      `ALTER TABLE quotation_items ADD COLUMN IF NOT EXISTS price_adjustment numeric`,
      // Accounting: store the journal source so unified/Shopify filtering is exact.
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source text`,
      // Duplicate prevention at the database level: one journal per source record.
      // Existing databases that already contain duplicates are left untouched
      // (the app-level idempotent post still prevents new ones).
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'journal_entries_ref_unique') THEN
           IF NOT EXISTS (
             SELECT 1 FROM journal_entries
             WHERE reference_type IS NOT NULL AND reference_id IS NOT NULL
             GROUP BY reference_type, reference_id
             HAVING count(*) > 1
           ) THEN
             CREATE UNIQUE INDEX journal_entries_ref_unique
               ON journal_entries (reference_type, reference_id)
               WHERE reference_type IS NOT NULL AND reference_id IS NOT NULL;
           END IF;
         END IF;
       END $$`,
      // Expand COA for unified ERP+Shopify accounting (idempotent for existing installs)
      `INSERT INTO accounts (id, code, name, type, sub_type, is_group, opening_balance, current_balance, currency, is_active, created_at)
       VALUES
         ('ACC1006','1006','GST Input Credit','asset','current_asset',false,0,0,'INR',true,now()),
         ('ACC2004','2004','TCS Payable','liability','current_liability',false,0,0,'INR',true,now()),
         ('ACC5002','5002','Purchase Expense','expense','cost_of_goods_sold',false,0,0,'INR',true,now()),
         ('ACC5003','5003','Making Charges','expense','direct_expense',false,0,0,'INR',true,now()),
         ('ACC5004','5004','Operating Expenses','expense','operating_expense',false,0,0,'INR',true,now()),
         ('ACC5005','5005','Shopify Charges','expense','operating_expense',false,0,0,'INR',true,now()),
         ('ACC5006','5006','Shipping Expense','expense','operating_expense',false,0,0,'INR',true,now()),
         ('ACC5007','5007','Discounts Given','expense','operating_expense',false,0,0,'INR',true,now())
       ON CONFLICT (code) DO NOTHING`,
    ...COLLECTIONS_DDL,
    // Login lockout became a per-install switch (Settings → Security → Login
    // lockout), off by default. Existing installs get the column as false,
    // which keeps today's behaviour (no lockout) until it is turned on.
    `ALTER TABLE settings ADD COLUMN IF NOT EXISTS login_lockout_enabled boolean DEFAULT false`,
    `ALTER TABLE settings ADD COLUMN IF NOT EXISTS lockout_threshold integer DEFAULT 5`,
    `ALTER TABLE settings ADD COLUMN IF NOT EXISTS lockout_duration_minutes integer DEFAULT 15`,
    `ALTER TABLE settings ADD COLUMN IF NOT EXISTS rate_schedule jsonb`,
    `ALTER TABLE settings ADD COLUMN IF NOT EXISTS scheduled_rate_changes jsonb`,
    // Idempotency for sales returns: an optional client key on each credit
    // note so a retried / double-submitted return replays the original note
    // instead of restocking the same units twice. NULLs are unique-exempt,
    // so existing returns without a key are unaffected.
    `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS idempotency_key text`,
    `CREATE UNIQUE INDEX IF NOT EXISTS sales_returns_idempotency_key_idx ON sales_returns (idempotency_key)`,
    // products.created_at was a DATE, which tied every product created the
    // same day and made "newest first" meaningless within a day. Upgrade it
    // to a full timestamp (existing rows become midnight); guarded by the
    // column's current type so the statement is a no-op once migrated.
    `DO $$ BEGIN
       IF EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_name = 'products' AND column_name = 'created_at' AND data_type = 'date'
       ) THEN
         ALTER TABLE products ALTER COLUMN created_at TYPE timestamp USING created_at::timestamp;
       END IF;
     END $$`,
    `INSERT INTO inventory_locations (id, name, type) VALUES ('LOC-DEFAULT', 'Main Store - Colaba (Default)', 'store') ON CONFLICT DO NOTHING`,
    // Existing installs keep the old default display name. Rename the row only:
    // the id, stock balances, ledger rows and Shopify mapping are untouched.
    // Guarded by the old name so a later rename done in the UI is not undone.
    `UPDATE inventory_locations SET name = 'Main Store - Colaba (Default)' WHERE id = 'LOC-DEFAULT' AND name = 'Main Store'`,
      `CREATE TABLE IF NOT EXISTS loyalty_transactions (
        id text PRIMARY KEY,
        customer_id text NOT NULL,
        invoice_id text,
        invoice_number text,
        type text NOT NULL,
        points numeric NOT NULL,
        balance_after numeric,
        note text,
        created_by text,
        source text,
        external_ref text,
        value numeric,
        expires_at timestamp,
        date timestamp NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS quotations (
        id text PRIMARY KEY,
        number text NOT NULL,
        customer text,
        customer_phone text,
        customer_email text,
        customer_address text,
        customer_city text,
        customer_state text,
        customer_pincode text,
        subtotal numeric,
        gst numeric,
        gst_amount numeric,
        discount numeric,
        grand_total numeric,
        notes text,
        status text NOT NULL DEFAULT 'draft',
        valid_until timestamp,
        converted_invoice text,
        converted_at timestamp,
        created_by text,
        date timestamp NOT NULL DEFAULT now(),
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp
      )`,
      `CREATE TABLE IF NOT EXISTS quotation_items (
        id text PRIMARY KEY,
        quotation_id text NOT NULL,
        product text,
        sku text,
        price_adjustment numeric,
        qty integer,
        weight numeric,
        silver_rate numeric,
        making_charge numeric,
        amount numeric
      )`,
      `CREATE TABLE IF NOT EXISTS order_events (
        id text PRIMARY KEY,
        order_id text,
        event text,
        details text,
        actor text,
        created_at timestamp
      )`,
      // Booking allocation planning (Bookings Phase 3) — idempotent, so
      // existing databases gain the table without touching their bookings.
      `CREATE TABLE IF NOT EXISTS booking_allocations (
        id text PRIMARY KEY,
        order_id text NOT NULL,
        line_index integer NOT NULL,
        product_id text NOT NULL,
        variant_id text,
        sku text NOT NULL,
        location_id text NOT NULL,
        quantity integer NOT NULL,
        created_at timestamp
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS booking_allocations_line_store_idx ON booking_allocations (order_id, line_index, location_id)`,
      `CREATE INDEX IF NOT EXISTS booking_allocations_order_idx ON booking_allocations (order_id)`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS customer_phone text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS customer_address text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS customer_city text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS customer_state text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS customer_pincode text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS payment_id text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS due_date timestamp`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS huid text`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS images jsonb`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS reorder_level integer`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS description text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_email text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_phone text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS note text`,
      // Shopify order state for the Order Pipeline. Nullable by design: a
      // purely local order (POS walk-in, booking) never has any of it, and the
      // UI treats "no Shopify status" as a local order rather than unfulfilled.
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS shopify_gid text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS shopify_financial_status text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS shopify_fulfillment_status text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS tracking_number text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS tracking_company text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS tracking_url text`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS fulfillment_ids jsonb`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS cancelled_at timestamp`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS closed_at timestamp`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS shopify_synced_at timestamp`,
      // Which shop an order came from, so orders left behind by a previous
      // Shopify connection can be told apart from the connected shop's.
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS shopify_store text`,
      `CREATE INDEX IF NOT EXISTS sales_orders_shopify_gid_idx ON sales_orders (shopify_gid)`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS is_booking boolean`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS advance_paid numeric`,
      // Booking form: expected delivery date + the GST rate the booking was
      // taken at (nullable — a NULL means "use the settings rate" so rows
      // created before this column behave exactly as they always did).
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS expected_delivery timestamp`,
      `ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS gst numeric`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS metal text DEFAULT 'silver'`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS purity_label text`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS diamond_weight numeric`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS tds_type text DEFAULT 'none'`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS tds_rate numeric`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS tds_amount numeric`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS tds_section text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS buyer_gstin text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS irn text`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS irn_date timestamp`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS qr_code text`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS pan text`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS tds_enabled boolean DEFAULT false`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS tcs_enabled boolean DEFAULT false`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS default_tds_section text`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS einvoice_enabled boolean DEFAULT false`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS einvoice_mode text DEFAULT 'off'`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS eway_bill_enabled boolean DEFAULT false`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS upi_id text`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS upi_merchant_name text`,
      `CREATE TABLE IF NOT EXISTS gold_rates (
        id text PRIMARY KEY,
        rate numeric NOT NULL,
        purity numeric NOT NULL DEFAULT 99.9,
        currency text NOT NULL DEFAULT 'INR',
        source text,
        updated_at timestamp DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS currencies (
        id text PRIMARY KEY,
        code text NOT NULL,
        name text NOT NULL,
        symbol text NOT NULL,
        exchange_rate numeric,
        is_active boolean DEFAULT true,
        updated_at timestamp DEFAULT now(),
        CONSTRAINT currencies_code_unique UNIQUE (code)
      )`,
      `ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS currency text DEFAULT 'INR'`,
      `ALTER TABLE quotations ADD COLUMN IF NOT EXISTS currency text DEFAULT 'INR'`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS branch_id text`,
      `CREATE TABLE IF NOT EXISTS batches (
        id text PRIMARY KEY,
        product_id text NOT NULL,
        batch_number text NOT NULL,
        quantity integer NOT NULL DEFAULT 0,
        cost_price numeric,
        manufacturing_date date,
        expiry_date date,
        supplier text,
        status text DEFAULT 'active',
        created_at timestamp DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS batches_product_idx ON batches (product_id)`,
      `CREATE INDEX IF NOT EXISTS batches_number_idx ON batches (batch_number)`,
      `CREATE TABLE IF NOT EXISTS boms (
        id text PRIMARY KEY,
        name text NOT NULL,
        product_id text,
        description text,
        yield_qty integer DEFAULT 1,
        total_cost numeric,
        status text DEFAULT 'active',
        created_at timestamp DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS boms_product_idx ON boms (product_id)`,
      `CREATE TABLE IF NOT EXISTS bom_items (
        id text PRIMARY KEY,
        bom_id text NOT NULL,
        product_id text NOT NULL,
        quantity numeric,
        unit text DEFAULT 'g',
        wastage_percent numeric,
        cost numeric
      )`,
      `CREATE INDEX IF NOT EXISTS bom_items_bom_idx ON bom_items (bom_id)`,
      `CREATE TABLE IF NOT EXISTS karigars (
        id text PRIMARY KEY,
        name text NOT NULL,
        phone text,
        specialty text,
        rate numeric,
        rate_type text DEFAULT 'per_gram',
        balance numeric,
        address text,
        status text DEFAULT 'active',
        created_at timestamp DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS branches (
        id text PRIMARY KEY,
        name text NOT NULL,
        code text NOT NULL,
        address text,
        phone text,
        manager_name text,
        is_active boolean DEFAULT true,
        created_at timestamp DEFAULT now()
      )`,
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'branches_code_unique') THEN
          CREATE UNIQUE INDEX branches_code_unique ON branches (code);
        END IF;
      END $$`,
      `CREATE TABLE IF NOT EXISTS accounts (
        id text PRIMARY KEY,
        code text NOT NULL,
        name text NOT NULL,
        type text NOT NULL,
        sub_type text,
        parent_id text,
        is_group boolean DEFAULT false,
        opening_balance numeric DEFAULT 0,
        current_balance numeric DEFAULT 0,
        currency text DEFAULT 'INR',
        branch_id text,
        is_active boolean DEFAULT true,
        created_at timestamp DEFAULT now(),
        CONSTRAINT accounts_code_unique UNIQUE (code)
      )`,
      `CREATE INDEX IF NOT EXISTS accounts_type_idx ON accounts (type)`,
      `CREATE TABLE IF NOT EXISTS journal_entries (
        id text PRIMARY KEY,
        entry_number text NOT NULL,
        date date NOT NULL,
        description text,
        reference text,
        reference_type text,
        reference_id text,
        source text,
        is_auto boolean DEFAULT true,
        branch_id text,
        created_by text,
        created_at timestamp DEFAULT now(),
        CONSTRAINT journal_entries_entry_number_unique UNIQUE (entry_number)
      )`,
      `CREATE INDEX IF NOT EXISTS journal_entries_date_idx ON journal_entries (date)`,
      `CREATE INDEX IF NOT EXISTS journal_entries_ref_idx ON journal_entries (reference_type, reference_id)`,
      `CREATE TABLE IF NOT EXISTS journal_entry_lines (
        id text PRIMARY KEY,
        journal_entry_id text NOT NULL,
        account_id text NOT NULL,
        debit numeric DEFAULT 0,
        credit numeric DEFAULT 0,
        description text,
        branch_id text
      )`,
      `CREATE INDEX IF NOT EXISTS jel_entry_idx ON journal_entry_lines (journal_entry_id)`,
      `CREATE INDEX IF NOT EXISTS jel_account_idx ON journal_entry_lines (account_id)`,
      `CREATE TABLE IF NOT EXISTS financial_periods (
        id text PRIMARY KEY,
        name text NOT NULL,
        start_date date NOT NULL,
        end_date date NOT NULL,
        is_open boolean DEFAULT true,
        closed_at timestamp
      )`,
      `CREATE TABLE IF NOT EXISTS print_templates (
        id text PRIMARY KEY,
        doc_type text NOT NULL,
        name text NOT NULL,
        config jsonb NOT NULL,
        is_default boolean NOT NULL DEFAULT false,
        updated_at timestamp
      )`,
      `CREATE INDEX IF NOT EXISTS print_templates_doc_type_idx ON print_templates (doc_type)`,
      // Per-IP rate-limit counters (express-rate-limit store).
      `CREATE TABLE IF NOT EXISTS rate_limit_hits (
        key text PRIMARY KEY,
        count integer NOT NULL DEFAULT 0,
        reset_at timestamptz
      )`,
      // Seen Shopify webhook delivery ids (replay/retry dedupe).
      `CREATE TABLE IF NOT EXISTS webhook_deliveries (
        webhook_id text PRIMARY KEY,
        seen_at timestamptz NOT NULL DEFAULT now()
      )`,
      // Silver rate audit fields + staff rate-change approval workflow.
      `ALTER TABLE silver_rates ADD COLUMN IF NOT EXISTS updated_by text`,
      `ALTER TABLE silver_rates ADD COLUMN IF NOT EXISTS source text`,
      `ALTER TABLE silver_rates ADD COLUMN IF NOT EXISTS sync_status text`,
      `ALTER TABLE silver_rates ADD COLUMN IF NOT EXISTS approved_by text`,
      // Per-step record of each rate update (timestamps, counts, error text)
      // behind the pipeline tracker + history View dialog.
      `ALTER TABLE silver_rates ADD COLUMN IF NOT EXISTS step_log jsonb`,
      `CREATE TABLE IF NOT EXISTS silver_rate_requests (
        id text PRIMARY KEY,
        rate numeric,
        previous_rate numeric,
        status text NOT NULL DEFAULT 'pending',
        sync_first boolean NOT NULL DEFAULT false,
        requested_by text,
        requested_by_id text,
        requested_by_role text,
        requested_at timestamp,
        decided_by text,
        decided_by_id text,
        decided_at timestamp,
        decision_note text,
        result_note text
      )`,
      `CREATE INDEX IF NOT EXISTS silver_rate_requests_status_idx ON silver_rate_requests (status)`,
      `CREATE INDEX IF NOT EXISTS silver_rate_requests_requested_at_idx ON silver_rate_requests (requested_at)`,
      // The Settings toggles existed in the UI but not on older databases.
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS require_rate_approval boolean DEFAULT true`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS auto_update_mcx boolean DEFAULT false`,
      // Purchase lines, input-GST split, TCS and the supplier payment ledger.
      // These also live in createSchema, but that only runs on a brand-new
      // database — an existing install gets them from here.
      //
      // The three parent tables must be CREATED here, not just altered. An
      // install whose bootstrap ran before purchases existed never had them,
      // and every statement below (the ALTERs and the line-item tables, which
      // reference these by foreign key) fails against a missing relation. Those
      // failures are swallowed per-statement, so the install booted clean with
      // a silently non-functional purchase module.
      `CREATE TABLE IF NOT EXISTS purchase_orders (
        id text PRIMARY KEY,
        number text NOT NULL,
        supplier text,
        items integer,
        qty integer,
        weight numeric,
        value numeric,
        gst numeric DEFAULT 3,
        gst_amount numeric,
        discount numeric DEFAULT 0,
        grand_total numeric,
        notes text,
        expected_date timestamp,
        status text,
        date timestamp
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS purchase_orders_number_idx ON purchase_orders (number)`,
      `CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx ON purchase_orders (supplier)`,
      `CREATE TABLE IF NOT EXISTS purchase_invoices (
        id text PRIMARY KEY,
        number text NOT NULL,
        supplier text,
        location_id text,
        items integer,
        qty integer,
        weight numeric,
        rate numeric,
        cost numeric,
        tax numeric,
        total numeric,
        status text,
        date timestamp
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS purchase_invoices_number_idx ON purchase_invoices (number)`,
      `CREATE TABLE IF NOT EXISTS purchase_returns (
        id text PRIMARY KEY,
        number text NOT NULL,
        supplier text,
        items integer,
        weight numeric,
        amount numeric,
        status text,
        date timestamp
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS purchase_returns_number_idx ON purchase_returns (number)`,
      `CREATE INDEX IF NOT EXISTS purchase_returns_supplier_idx ON purchase_returns (supplier)`,
      `CREATE INDEX IF NOT EXISTS purchase_returns_date_idx ON purchase_returns (date)`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS paid_amount numeric DEFAULT 0`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS order_id text`,
      `CREATE INDEX IF NOT EXISTS purchase_invoices_order_id_idx ON purchase_invoices (order_id)`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price numeric`,
      // Piece Rate Product: a fixed price per piece that silver-rate changes
      // and Shopify syncs must never recompute. Off for every existing row.
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS piece_rate_product boolean NOT NULL DEFAULT false`,
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS fixed_piece_rate numeric`,
      `ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS invoice_id text`,
      `CREATE INDEX IF NOT EXISTS purchase_returns_invoice_id_idx ON purchase_returns (invoice_id)`,
      `CREATE TABLE IF NOT EXISTS purchase_return_items (
        id text PRIMARY KEY,
        return_id text NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
        product text,
        sku text,
        qty numeric DEFAULT 1,
        weight numeric,
        rate numeric,
        amount numeric
      )`,
      `CREATE INDEX IF NOT EXISTS purchase_return_items_return_id_idx ON purchase_return_items (return_id)`,
      `CREATE INDEX IF NOT EXISTS purchase_return_items_sku_idx ON purchase_return_items (sku)`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS supplier_gstin text`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS supplier_state text`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS cgst numeric`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS sgst numeric`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS igst numeric`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS tcs_rate numeric`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS tcs_amount numeric`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_method text`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_detail text`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_ifsc text`,
      `ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS invoice_number text`,
      `CREATE INDEX IF NOT EXISTS purchase_invoices_status_idx ON purchase_invoices (status)`,
      `CREATE TABLE IF NOT EXISTS purchase_invoice_items (
        id text PRIMARY KEY,
        invoice_id text NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
        product text,
        sku text,
        qty numeric DEFAULT 1,
        weight numeric,
        rate numeric,
        cost numeric,
        tax numeric,
        amount numeric
      )`,
      `CREATE INDEX IF NOT EXISTS purchase_invoice_items_invoice_id_idx ON purchase_invoice_items (invoice_id)`,
      `CREATE INDEX IF NOT EXISTS purchase_invoice_items_sku_idx ON purchase_invoice_items (sku)`,
      `CREATE TABLE IF NOT EXISTS purchase_order_items (
        id text PRIMARY KEY,
        order_id text NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        product text,
        sku text,
        qty numeric DEFAULT 1,
        weight numeric,
        rate numeric,
        amount numeric
      )`,
      `CREATE INDEX IF NOT EXISTS purchase_order_items_order_id_idx ON purchase_order_items (order_id)`,
      `CREATE INDEX IF NOT EXISTS purchase_order_items_sku_idx ON purchase_order_items (sku)`,
      `CREATE TABLE IF NOT EXISTS supplier_payments (
        id text PRIMARY KEY,
        ref text,
        supplier text,
        amount numeric NOT NULL,
        method text,
        note text,
        date timestamp,
        created_by text
      )`,
      `CREATE INDEX IF NOT EXISTS supplier_payments_supplier_idx ON supplier_payments (supplier)`,
      `CREATE INDEX IF NOT EXISTS supplier_payments_date_idx ON supplier_payments (date)`,
      `CREATE TABLE IF NOT EXISTS supplier_payment_allocations (
        id text PRIMARY KEY,
        payment_id text NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
        invoice_id text,
        invoice_number text,
        amount numeric NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS supplier_payment_allocations_payment_id_idx ON supplier_payment_allocations (payment_id)`,
      `CREATE INDEX IF NOT EXISTS supplier_payment_allocations_invoice_id_idx ON supplier_payment_allocations (invoice_id)`,
      // Supplier contact/GST details. These tables predate the columns, so an
      // existing install only gets them from here (createSchema is fresh-only).
      `ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS alternate_phone text`,
      `ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS email text`,
      `ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS gstin text`,
      `ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS address text`,
      // Product Setup form (Add Product): display/pricing preferences that do
      // not deserve a column each, kept as one validated jsonb value. NULL on
      // every existing row, which reads as the form's defaults.
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS setup jsonb`,
      // Linking products / purchase orders to a real supplier record.
      `ALTER TABLE products ADD COLUMN IF NOT EXISTS supplier_id text`,
      `CREATE INDEX IF NOT EXISTS products_supplier_id_idx ON products (supplier_id)`,
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_id text`,
      // Purchase order detail page: GST breakdown (3% default), discount,
      // grand total, notes and expected delivery date. Existing rows get the
      // default rate and a computed GST/grand total so old POs display the
      // same way new ones do.
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS gst numeric DEFAULT 3`,
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS gst_amount numeric`,
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount numeric DEFAULT 0`,
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS grand_total numeric`,
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS notes text`,
      `ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS expected_date timestamp`,
      `UPDATE purchase_orders SET gst = 3 WHERE gst IS NULL`,
      `UPDATE purchase_orders SET gst_amount = round(coalesce(value, 0) * 0.03, 2) WHERE gst_amount IS NULL`,
      `UPDATE purchase_orders SET discount = 0 WHERE discount IS NULL`,
      `UPDATE purchase_orders SET grand_total = round(coalesce(value, 0) + coalesce(gst_amount, 0) - coalesce(discount, 0), 2) WHERE grand_total IS NULL`,
      `CREATE INDEX IF NOT EXISTS audit_logs_timestamp_id_idx ON audit_logs (timestamp DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS activity_logs_timestamp_id_idx ON activity_logs (timestamp DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS product_price_history (
        id text PRIMARY KEY,
        product_id text NOT NULL,
        selling_price numeric NOT NULL,
        recorded_at timestamp NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS product_price_history_product_recorded_idx ON product_price_history (product_id, recorded_at)`,
      `INSERT INTO product_price_history (id, product_id, selling_price, recorded_at)
       SELECT 'pph-' || id, id, selling_price, COALESCE(created_at::timestamp, now() - interval '1 day')
       FROM products
       WHERE selling_price IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM product_price_history h WHERE h.id = 'pph-' || products.id)`,
      // ── Loyalty program ──────────────────────────────────────────────────
      // Settings (Loyalty page → Settings, src/loyalty.ts). NULL means "use the
      // shipped defaults" (1 point per ₹100, 1 point = ₹1, no minimum order,
      // points never expire, Shopify push off), so existing installs keep the
      // rules they have always run under.
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_enabled boolean DEFAULT true`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_points_per numeric`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_point_value numeric`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_min_order numeric`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_expiry_months integer`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_shopify_sync boolean DEFAULT false`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_metafield_namespace text`,
      `ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_metafield_key text`,
      // Ledger provenance + idempotency. `external_ref` is the business event
      // key (invoice:<id>, order:#1001, refund:<id>, expire:<row id>) that the
      // partial unique index below makes unique, so retried webhooks and
      // double-clicked returns cannot post the same movement twice.
      `ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS source text`,
      `ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS external_ref text`,
      `ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS value numeric`,
      `ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS expires_at timestamp`,
      // Backfill the key for existing invoice earns. If an install already has
      // duplicate earns for one invoice, only the first keeps the ref so the
      // unique index can be built; the history itself is never rewritten.
      `UPDATE loyalty_transactions t SET external_ref = 'invoice:' || t.invoice_id
         WHERE t.type = 'earn' AND t.external_ref IS NULL AND t.invoice_id IS NOT NULL
           AND t.id = (SELECT min(x.id) FROM loyalty_transactions x
                        WHERE x.type = 'earn' AND x.invoice_id = t.invoice_id)`,
      `UPDATE loyalty_transactions t SET external_ref = NULL
         WHERE t.external_ref IS NOT NULL
           AND t.id <> (SELECT min(x.id) FROM loyalty_transactions x
                         WHERE x.external_ref = t.external_ref)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_external_ref_uidx ON loyalty_transactions (external_ref) WHERE external_ref IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS loyalty_transactions_external_ref_idx ON loyalty_transactions (external_ref)`,
      `CREATE INDEX IF NOT EXISTS loyalty_transactions_type_idx ON loyalty_transactions (type)`,
      `CREATE INDEX IF NOT EXISTS loyalty_transactions_expires_at_idx ON loyalty_transactions (expires_at)`,
      // ── Returns & refunds ────────────────────────────────────────────────
      // RMA fields on the existing sales_returns table (the invoice credit-note
      // flow keeps writing the same rows it always did — these columns are all
      // nullable, so nothing it relies on changes).
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS order_id text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS currency text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS customer_email text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS reason text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS notes text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS source text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS shopify_return_id text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS received_items jsonb`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS requested_at timestamp`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS received_at timestamp`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS completed_at timestamp`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS created_by text`,
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS updated_at timestamp`,
      `CREATE INDEX IF NOT EXISTS sales_returns_order_id_idx ON sales_returns (order_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS sales_returns_shopify_return_id_idx ON sales_returns (shopify_return_id) WHERE shopify_return_id IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS refunds (
        id text PRIMARY KEY,
        number text NOT NULL,
        shopify_refund_id text,
        shopify_order text,
        order_id text,
        invoice_number text,
        return_id text,
        customer text,
        customer_email text,
        source text NOT NULL,
        status text NOT NULL,
        requested_amount numeric,
        amount numeric,
        refunded_amount numeric,
        currency text,
        payment_method text,
        gateway text,
        transaction_ids text,
        note text,
        sync_error text,
        attempts integer NOT NULL DEFAULT 0,
        created_by text,
        idempotency_key text,
        created_at timestamp,
        processed_at timestamp,
        updated_at timestamp
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS refunds_number_idx ON refunds (number)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS refunds_shopify_refund_id_idx ON refunds (shopify_refund_id) WHERE shopify_refund_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS refunds_shopify_order_idx ON refunds (shopify_order)`,
      `CREATE INDEX IF NOT EXISTS refunds_order_id_idx ON refunds (order_id)`,
      `CREATE INDEX IF NOT EXISTS refunds_created_at_idx ON refunds (created_at)`,
      `CREATE INDEX IF NOT EXISTS refunds_status_idx ON refunds (status)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS refunds_idempotency_key_idx ON refunds (idempotency_key) WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS refund_line_items (
        id text PRIMARY KEY,
        refund_id text NOT NULL REFERENCES refunds(id) ON DELETE CASCADE,
        shopify_line_item_id text,
        product text,
        sku text,
        quantity integer,
        amount numeric,
        restock_type text
      )`,
      `CREATE INDEX IF NOT EXISTS refund_line_items_refund_id_idx ON refund_line_items (refund_id)`,
      `CREATE INDEX IF NOT EXISTS refund_line_items_sku_idx ON refund_line_items (sku)`,
      `CREATE TABLE IF NOT EXISTS refund_sync_events (
        id text PRIMARY KEY,
        refund_id text,
        action text NOT NULL,
        status text NOT NULL,
        message text,
        created_at timestamp
      )`,
      `CREATE INDEX IF NOT EXISTS refund_sync_events_refund_id_idx ON refund_sync_events (refund_id)`,
      `CREATE INDEX IF NOT EXISTS refund_sync_events_created_at_idx ON refund_sync_events (created_at)`,
      // Currency backfill for returns written before the currency was stored
      // on the row. A return's amount comes from the order's line prices, so
      // the order's currency is exactly its currency; only NULLs are filled and
      // no amount is ever converted. Refund rows are deliberately NOT
      // backfilled from the order: a multi-currency refund is in the customer's
      // presentment currency, which is captured from Shopify at write time.
      `UPDATE sales_returns r SET currency = upper(o.currency)
         FROM sales_orders o
        WHERE r.currency IS NULL AND o.shopify_id = r.order
          AND o.currency IS NOT NULL AND btrim(o.currency) <> ''`,
    // AFTER every CREATE TABLE above: the purchase item tables are created in
    // this same list, so an ALTER placed with the other DDL spreads at the top
    // would run against a table that does not exist yet — and the per-statement
    // catch below would log and skip it, leaving the columns missing on a
    // fresh install forever.
    ...PURCHASE_VARIANT_DDL,
    ]
    for (const stmt of upgrades) {
      // Failures are swallowed so one impossible-to-apply statement cannot
      // stop a boot — but they are LOGGED now: silently dropping them is what
      // let a missing column reach production looking like a healthy start.
      await sql.unsafe(stmt).catch((err) =>
        logger.warn(
          { err: (err as Error)?.message, statement: stmt.trim().split('\n')[0] },
          'Bootstrap: schema upgrade statement failed',
        ),
      )
    }
    await ensureSupplierUniqueIndexes(sql)
    await ensureShipmentUniqueIndex(sql)
    // Invoices raised by the pre-hotfix order path omitted payment_status.
    await backfillNullInvoicePaymentStatus(sql)
    // Purchase bills marked paid before the paid amount was stored left a
    // settled bill quoting its whole value as balance. Reconcile the stored
    // rows with the payment ledger on every boot (idempotent: only disagreeing
    // rows are written).
    await import('../purchases')
      .then((m) => m.reconcilePurchaseInvoicePayments())
      .then((repaired) => {
        if (repaired > 0) logger.info({ invoices: repaired }, 'Bootstrap: reconciled purchase invoice payments')
      })
      .catch((err) =>
        logger.warn({ err: (err as Error)?.message }, 'Bootstrap: purchase payment reconciliation failed'),
      )
    await sql.unsafe(`ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_shopify_id text`).catch(() => undefined)
    await sql.unsafe(`CREATE INDEX IF NOT EXISTS sales_orders_customer_shopify_id_idx ON sales_orders (customer_shopify_id)`).catch(() => undefined)
    await sql.unsafe(`CREATE INDEX IF NOT EXISTS sales_orders_customer_email_idx ON sales_orders (customer_email)`).catch(() => undefined)

    // ── Variant attribution ───────────────────────────────────────────────
    // Runs LAST, once the variant columns and indexes above exist: stock that
    // predates the variant-aware ledger is named against its variants (and, per
    // location, split by their recorded shares where that is unambiguous). A
    // failure here must never stop a boot — unattributed balances still count
    // towards the product — but it is logged loudly, because silently skipping
    // this is how product/variant drift went unnoticed for so long.
    await import('./variantStockBackfill')
      .then((m) => m.attributeLegacyVariantStock(sql))
      .then((r) => {
        const touched = r.defaultVariantsCreated + r.levelsAttributed + r.movementsAttributed + r.transfersAttributed
        if (touched > 0 || r.levelsUnattributed > 0) {
          logger.info(r, 'Bootstrap: attributed existing stock to variants')
        }
      })
      .catch((err) =>
        logger.warn({ err: (err as Error)?.message }, 'Bootstrap: variant stock attribution failed'),
      )
}

/**
 * Create the unique supplier indexes (name, GSTIN) without ever failing the
 * boot. Legacy installs may already hold duplicate supplier names or GSTINs
 * from the days when both were free text: a unique index would then error and,
 * if unchecked, could stop the server from starting. Instead we detect the
 * duplicates first, log exactly which values collide, and skip only the index
 * that cannot be built. Nothing is deleted, merged or rewritten — the operator
 * resolves the duplicates and the index is created on a later boot.
 */
async function ensureSupplierUniqueIndexes(sql: postgres.Sql): Promise<void> {
  // suppliers_name_idx is a case-sensitive unique index on name, so look for
  // exact duplicates — the same comparison the index itself enforces.
  const duplicateNames = await sql<{ name: string; count: number }[]>`
    SELECT name, count(*)::int AS count
      FROM suppliers
     WHERE name IS NOT NULL AND btrim(name) <> ''
     GROUP BY name
    HAVING count(*) > 1`
    .catch(() => [] as { name: string; count: number }[])

  if (duplicateNames.length > 0) {
    logger.warn(
      { duplicates: duplicateNames.map((d) => `${d.name} (x${d.count})`) },
      'Bootstrap: duplicate supplier names found — skipping suppliers_name_idx',
    )
  } else {
    await sql
      .unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_idx ON suppliers (name)`)
      .catch((err) => logger.warn({ err: (err as Error)?.message }, 'Bootstrap: could not create suppliers_name_idx'))
  }

  const duplicateGstins = await sql<{ gstin: string; count: number }[]>`
    SELECT lower(gstin) AS gstin, count(*)::int AS count
      FROM suppliers
     WHERE gstin IS NOT NULL AND btrim(gstin) <> ''
     GROUP BY lower(gstin)
    HAVING count(*) > 1`
    .catch(() => [] as { gstin: string; count: number }[])

  if (duplicateGstins.length > 0) {
    logger.warn(
      { duplicates: duplicateGstins.map((d) => `${d.gstin} (x${d.count})`) },
      'Bootstrap: duplicate supplier GSTINs found — skipping suppliers_gstin_idx',
    )
    return
  }

  await sql
    .unsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS suppliers_gstin_idx ON suppliers (lower(gstin)) WHERE gstin IS NOT NULL AND btrim(gstin) <> ''`,
    )
    .catch((err) => logger.warn({ err: (err as Error)?.message }, 'Bootstrap: could not create suppliers_gstin_idx'))
}

/**
 * One shipment per order, WITHOUT making a legacy install fail to boot.
 *
 * Duplicates were possible before dispatch serialised its upsert, so a plain
 * CREATE UNIQUE INDEX can abort Render startup. Determine the most useful row
 * per order (delivered > dispatched, then latest activity, then id as a stable
 * tie-break), delete the extras, and create the index. Every statement stays
 * idempotent and non-fatal: a later boot retries if anything is blocked.
 */
async function ensureShipmentUniqueIndex(sql: postgres.Sql): Promise<void> {
  const [state] = await sql<{ ready: boolean }[]>`
    SELECT to_regclass('public.shipments') IS NOT NULL
       AND to_regclass('public.shipments_order_id_unique_idx') IS NULL AS ready`
    .catch(() => [] as { ready: boolean }[])
  if (!state?.ready) return

  const duplicates = await sql<{ orderId: string; count: number }[]>`
    SELECT order_id AS "orderId", count(*)::int AS count
      FROM shipments
     GROUP BY order_id
    HAVING count(*) > 1`
    .catch(() => [] as { orderId: string; count: number }[])
  if (duplicates.length > 0) {
    logger.warn(
      { duplicates: duplicates.map((d) => `${d.orderId} (x${d.count})`) },
      'Bootstrap: deduplicating shipments before the order_id unique index',
    )
    const deleted = await sql.unsafe(`
      WITH ranked AS (
        SELECT id,
               row_number() OVER (
                 PARTITION BY order_id
                 ORDER BY CASE status
                            WHEN 'delivered' THEN 0
                            WHEN 'dispatched' THEN 1
                            ELSE 2 END,
                          COALESCE(delivered_at, dispatched_at, created_at) DESC NULLS LAST,
                          id
               ) AS rn
          FROM shipments
      )
      DELETE FROM shipments s USING ranked r
       WHERE s.id = r.id AND r.rn > 1
      RETURNING s.id, s.order_id`)
      .catch((err) => {
        logger.warn({ err: (err as Error)?.message }, 'Bootstrap: shipment dedupe failed')
        return []
      })
    if (Array.isArray(deleted) && deleted.length > 0) {
      logger.warn({ removed: deleted.length }, 'Bootstrap: removed duplicate shipment rows')
    }
  }

  await sql
    .unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS shipments_order_id_unique_idx ON shipments (order_id)`)
    .catch((err) =>
      logger.warn({ err: (err as Error)?.message }, 'Bootstrap: could not create shipments_order_id_unique_idx'),
    )
}

/**
 * Repair invoices written by the order-to-invoice path that omitted
 * `payment_status`: NULL is not "unknown but settled", it is unpaid. The same
 * canonical normalizer used on every write decides the stored state (and the
 * method/id), so a legacy row matches a freshly raised invoice. Only NULL rows
 * are touched, batches are re-read until none remain, and a failure is logged
 * and retried on the next boot rather than blocking startup.
 */
async function backfillNullInvoicePaymentStatus(sql: postgres.Sql): Promise<void> {
  const [state] = await sql<{ ready: boolean }[]>`
    SELECT to_regclass('public.sales_invoices') IS NOT NULL AS ready`
    .catch(() => [] as { ready: boolean }[])
  if (!state?.ready) return

  // Dynamic import keeps this bootstrap module out of the invoice write-path
  // dependency graph; invoicePayment.ts is pure and has no imports of its own.
  const { normalizeInvoicePayment } = await import('../invoicePayment')
  let repaired = 0
  for (;;) {
    const rows = await sql<{
      id: string
      paymentMethod: string | null
      paymentId: string | null
      status: string | null
    }[]>`
      SELECT id,
             payment_method AS "paymentMethod",
             payment_id AS "paymentId",
             status
        FROM sales_invoices
       WHERE payment_status IS NULL
       LIMIT 500`
      .catch((err) => {
        logger.warn({ err: (err as Error)?.message }, 'Bootstrap: could not read invoices with NULL payment_status')
        return [] as Array<{ id: string; paymentMethod: string | null; paymentId: string | null; status: string | null }>
      })
    if (rows.length === 0) break

    let failed = false
    for (const row of rows) {
      const normalized = normalizeInvoicePayment({
        paymentMethod: row.paymentMethod,
        paymentStatus: null,
        paymentId: row.paymentId,
        status: row.status,
      })
      const updated = await sql`
        UPDATE sales_invoices
           SET payment_status = ${normalized.paymentStatus},
               payment_method = ${normalized.paymentMethod},
               payment_id = ${normalized.paymentId},
               status = coalesce(${normalized.status ?? null}::text, status)
         WHERE id = ${row.id} AND payment_status IS NULL`
        .catch((err) => {
          logger.warn(
            { err: (err as Error)?.message, invoiceId: row.id },
            'Bootstrap: invoice payment backfill failed',
          )
          return null
        })
      if (!updated) {
        failed = true
        break
      }
      repaired++
    }
    // A failed UPDATE leaves the same rows selected forever. Stop this boot
    // and let the next startup retry instead of spinning.
    if (failed) break
  }
  if (repaired > 0) {
    logger.info({ invoices: repaired }, 'Bootstrap: backfilled NULL invoice payment statuses')
  }
}
