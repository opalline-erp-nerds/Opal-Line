/**
 * Upgrade-path regression test.
 *
 * The purchase DDL originally lived only in the fresh-install path, so an
 * existing database never got the purchase tables. The follow-up fix moved it
 * into applyUpgrades — but only the ALTERs and the line-item tables moved; the
 * three parent tables were still never CREATEd. Because upgrade statements are
 * swallowed per-statement, that failure was invisible: bootstrap reported
 * success and every purchase route failed at runtime.
 *
 * This test reproduces the affected install population directly: bootstrap a
 * database, delete everything purchases added, then upgrade it and assert the
 * full purchase schema comes back.
 *
 * Needs a real PostgreSQL. Set UPGRADE_TEST_DATABASE_URL to run it; without it
 * the test skips, so `npm test` still passes on a machine with no database.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import postgres from 'postgres'

const URL = process.env.UPGRADE_TEST_DATABASE_URL

const PURCHASE_TABLES = [
  'purchase_orders',
  'purchase_invoices',
  'purchase_returns',
  'purchase_invoice_items',
  'purchase_order_items',
  'purchase_return_items',
  'supplier_payments',
  'supplier_payment_allocations',
]

const STOCK_TABLES = ['stock_levels', 'stock_movements']

const VARIANT_COLUMNS = [
  'title',
  'option_values',
  'selling_price',
  'price_adjustment',
  'compare_at_price',
  'cost_price',
  'gross_weight',
  'reorder_level',
]

const KEY_COLUMNS = [
  'products.cost_price',
  'purchase_invoices.order_id',
  'purchase_invoices.paid_amount',
  'purchase_invoices.supplier_gstin',
  'purchase_invoices.tcs_amount',
  'purchase_returns.invoice_id',
  // Receipt variance was added to an existing table, so the upgrade path has
  // to ALTER it back in. Emulated as pre-feature below, because a column the
  // fresh path creates is not evidence the upgrade path can.
  'stock_transfers.received_qty',
  'stock_transfers.variance',
  // Same reason: these are ALTERed onto pre-existing tables, and a column the
  // fresh path creates proves nothing about the upgrade path.
  'sales_orders.location_id',
  'purchase_invoices.location_id',
  // Shopify location mapping: ALTERed onto inventory_locations (the CREATE
  // TABLE statement does not carry it), so the upgrade path must add it too.
  'inventory_locations.shopify_location_id',
  // Multi-store fulfilment traceability (Phase 4): ALTERed onto existing
  // tables by BOOKING_FULFILMENT_DDL, so the upgrade path must add them too.
  'sales_invoice_items.location_id',
  'sales_invoice_items.booking_line_id',
  'sales_invoice_items.booking_allocation_id',
  'booking_allocations.line_id',
  'booking_allocations.invoice_id',
  'booking_allocations.fulfilled_at',
  // Variant identity on an invoice line (ALTERed onto sales_invoice_items by
  // INVOICE_VARIANT_DDL — the fresh CREATE TABLE does not carry it either),
  // so a converted booking's invoice keeps naming the variant it drew from.
  'sales_invoice_items.variant_id',
  // Variant "Add to price (₹)" on a line (ALTERed by INVOICE_VARIANT_DDL), so
  // the invoice breakdown can still name the add-on after a reload.
  'sales_invoice_items.price_adjustment',
  // Line discount and hallmark HUID (ALTERed by INVOICE_LINE_DETAIL_DDL).
  'sales_invoice_items.discount',
  'sales_invoice_items.huid',
  // The same durable add-on on quotation lines, added by the upgrade ALTER.
  'quotation_items.price_adjustment',
  // Catalogue identity on purchase lines (ALTERed onto the three purchase item
  // tables by PURCHASE_VARIANT_DDL). Those tables are dropped wholesale in the
  // emulation below, so this is really asserting the ALTER runs AFTER the
  // CREATE TABLEs in applyUpgrades — the fresh CREATE TABLE does not carry
  // these columns either.
  'purchase_order_items.product_id',
  'purchase_order_items.variant_id',
  'purchase_invoice_items.product_id',
  'purchase_invoice_items.variant_id',
  'purchase_return_items.product_id',
  'purchase_return_items.variant_id',
  // Razorpay reconciliation columns are ALTERed onto existing tables by
  // RAZORPAY_RECONCILIATION_DDL, so the upgrade path must restore them.
  'sales_orders.payment_link_id',
  'sales_invoices.payment_link_id',
  'payments.gateway_payment_id',
  'payments.payment_link_id',
  'settings.auto_reconcile_razorpay',
  'settings.razorpay_webhook_secret_encrypted',
]

test('upgrade restores the full purchase schema on a pre-purchase database', async (t) => {
  if (!URL) {
    t.skip('set UPGRADE_TEST_DATABASE_URL to run the upgrade-path test')
    return
  }

  const admin = postgres(URL, { max: 1 })
  const previous = process.env.DATABASE_URL
  process.env.DATABASE_URL = URL

  try {
    const dbName = (await admin.unsafe('select current_database() as n'))[0].n as string
    // Start from a genuinely empty database so the first bootstrap takes the
    // fresh-install path and builds the complete current schema.
    await dropAndRecreate(admin, dbName)

    const { bootstrapDatabase, resetBootstrapForTests } = await import('./bootstrap')

    const fresh = await bootstrapDatabase()
    assert.equal(fresh.tablesCreated, true, 'first bootstrap should create the schema')

    const sql = postgres(URL, { max: 1 })
    try {
      // Emulate an install whose bootstrap ran before purchases existed.
      await sql.unsafe(
        `drop table if exists purchase_return_items, purchase_invoice_items, purchase_order_items,
           supplier_payment_allocations, supplier_payments, purchase_returns,
           purchase_invoices, purchase_orders, stock_movements, stock_levels cascade`,
      )
      await sql.unsafe('alter table products drop column if exists cost_price')
      // Emulate an install that predates transfer receipt variance.
      await sql.unsafe('alter table stock_transfers drop column if exists received_qty')
      await sql.unsafe('alter table stock_transfers drop column if exists variance')
      // …and one that predates per-location sales. purchase_invoices is dropped
      // wholesale above, so its location_id is covered by the upgrade recreating
      // the table rather than by the ALTER; the column assertion below still
      // guards that it exists afterwards.
      await sql.unsafe('alter table sales_orders drop column if exists location_id')
      // …and one that predates the Shopify location mapping column.
      await sql.unsafe('alter table inventory_locations drop column if exists shopify_location_id')
      // …and ones that predate multi-store fulfilment traceability (Phase 4):
      // all ALTERed onto existing tables, so the upgrade must add them back.
      await sql.unsafe(
        `alter table sales_invoice_items drop column if exists location_id,
           drop column if exists booking_line_id,
           drop column if exists booking_allocation_id,
           drop column if exists variant_id,
           drop column if exists price_adjustment,
           drop column if exists discount,
           drop column if exists huid`,
      )
      await sql.unsafe('alter table quotation_items drop column if exists price_adjustment')
      await sql.unsafe(
        `alter table booking_allocations drop column if exists line_id,
           drop column if exists invoice_id,
           drop column if exists fulfilled_at`,
      )
      // …and one that predates Razorpay payment-link reconciliation.
      await sql.unsafe('alter table sales_orders drop column if exists payment_link_id')
      await sql.unsafe('alter table sales_invoices drop column if exists payment_link_id')
      await sql.unsafe(
        `alter table payments drop column if exists gateway_payment_id,
           drop column if exists payment_link_id`,
      )
      await sql.unsafe(
        `alter table settings drop column if exists auto_reconcile_razorpay,
           drop column if exists razorpay_webhook_secret_encrypted`,
      )
      // Emulate an install whose products.created_at is still a DATE
      // (predates the timestamp upgrade): the upgrade must widen it back.
      await sql.unsafe('alter table products alter column created_at type date using created_at::date')
      // Emulate an install with the old colour-only variant table. The
      // Shopify-style columns must be ALTERed in, and the colour/price values
      // carried forward so existing variants still render.
      await sql.unsafe('drop table if exists product_variants cascade')
      await sql.unsafe(`
        create table product_variants (
          id text primary key,
          product_id text not null,
          colour_name text,
          colour_hex text,
          sku text not null,
          barcode text,
          price numeric,
          stock integer not null default 0,
          shopify_variant_id text,
          shopify_inventory_item_id text,
          status text not null default 'active',
          is_primary boolean not null default false,
          created_at timestamp,
          shopify_status text
        )`)
      // The parent's base is needed to prove the backfill materialises an
      // effective price (base + legacy add-on) instead of treating the stored
      // add-on as the final price.
      await sql.unsafe(`
        insert into products (id, name, sku, category, selling_price, status)
        values ('PROD-LEGACY', 'Upgrade Legacy Ring', 'UPGRADE-LEGACY-PARENT', 'Rings', 1000, 'active')`)
      await sql.unsafe(`
        insert into product_variants
          (id, product_id, colour_name, sku, price, stock, status, is_primary)
        values ('VAR-LEGACY', 'PROD-LEGACY', 'Red', 'SKU-LEGACY-RED', 100, 2, 'active', false)`)

      // Emulate legacy transfer data: rows created before canonical location
      // IDs became the stored reference carry display names. One resolves to
      // the seeded default location; the other names a location that no longer
      // exists, which the upgrade must preserve exactly as it found it.
      // Emulate an install that predates the default-store rename: legacy
      // transfers store the old display name 'Main Store'.
      await sql.unsafe(`update inventory_locations set name = 'Main Store' where id = 'LOC-DEFAULT'`)
      await sql.unsafe(
        `insert into stock_transfers (id, number, "from", "to", sku, qty, status, date)
         values ('upgrade-legacy-trf', 'ST-LEGACY-UPGRADE', 'Main Store', 'Vanished Warehouse', 'UPGRADE-SKU', 1, 'in-transit', now())`,
      )

      // Emulate a legacy install where the shipment upsert was not atomic and
      // two rows were written for one order. Drop the fresh-install index
      // first; the upgrade must dedupe and then recreate the backstop without
      // aborting the boot.
      await sql.unsafe(`drop index if exists shipments_order_id_unique_idx`)
      await sql.unsafe(`
        insert into shipments (id, order_id, status, dispatched_at, delivered_at, created_at)
        values ('SHIP-A-OLD', 'dup-a', 'delivered', now() - interval '2 days', now() - interval '1 day', now() - interval '2 days'),
               ('SHIP-A-NEW', 'dup-a', 'dispatched', now(), null, now()),
               ('SHIP-B-OLD', 'dup-b', 'dispatched', now() - interval '1 day', null, now() - interval '1 day'),
               ('SHIP-B-NEW', 'dup-b', 'dispatched', now(), null, now())`)

      assert.deepEqual(
        await purchaseTables(sql),
        [],
        'precondition: no purchase tables before the upgrade',
      )

      resetBootstrapForTests()
      const upgraded = await bootstrapDatabase()
      assert.equal(upgraded.ran, true)

      // Duplicate shipments are collapsed deterministically: delivered beats
      // dispatched even when it is older, and the latest row wins a tie.
      const survivors = await sql.unsafe(
        `select id, order_id from shipments where order_id in ('dup-a', 'dup-b') order by order_id`,
      )
      assert.deepEqual(
        survivors.map((r) => r.id),
        ['SHIP-A-OLD', 'SHIP-B-NEW'],
        'the upgrade keeps the delivered row and otherwise the most recent one',
      )
      const [shipmentIndex] = await sql.unsafe(
        `select indexdef from pg_indexes
          where schemaname = 'public' and indexname = 'shipments_order_id_unique_idx'`,
      )
      assert.ok(shipmentIndex, 'upgrade must recreate the one-shipment-per-order index')
      await sql.unsafe(`insert into shipments (id, order_id, status) values ('SHIP-C-1', 'dup-c', 'dispatched')`)
      await assert.rejects(
        () => sql.unsafe(`insert into shipments (id, order_id, status) values ('SHIP-C-2', 'dup-c', 'dispatched')`),
        (err: unknown) => /duplicate key|unique/i.test(err instanceof Error ? err.message : String(err)),
        'a second raw row for one order is rejected by the restored index',
      )
      await sql.unsafe(`delete from shipments where order_id in ('dup-a', 'dup-b', 'dup-c')`)

      // The parent tables must exist…
      assert.deepEqual(
        (await purchaseTables(sql)).sort(),
        [...PURCHASE_TABLES].sort(),
        'upgrade must produce every purchase table',
      )

      // …and so must the stock ledger and per-location balances.
      for (const table of STOCK_TABLES) {
        const rows = await sql.unsafe(
          `select 1 from information_schema.tables where table_schema = 'public' and table_name = $1`,
          [table],
        )
        assert.equal(rows.length, 1, `upgrade must produce ${table}`)
      }
      const [defaultLoc] = await sql.unsafe(`select id from inventory_locations where id = 'LOC-DEFAULT'`)
      assert.ok(defaultLoc, 'upgrade must seed the default stock location')

      // The legacy transfer row survived the upgrade…
      const [legacy] = await sql.unsafe(
        `select "from", "to" from stock_transfers where id = 'upgrade-legacy-trf'`,
      )
      assert.ok(legacy, 'upgrade must not drop existing transfer history')
      // …its resolvable location name became a canonical ID…
      assert.equal(legacy.from, 'LOC-DEFAULT', 'resolvable legacy location names migrate to IDs')
      // …and its unresolvable one is preserved verbatim: a migration that maps
      // nothing must still not rewrite the row it cannot map.
      assert.equal(legacy.to, 'Vanished Warehouse', 'unresolvable legacy references are preserved, not destroyed')

      // …and the columns added alongside them.
      for (const col of KEY_COLUMNS) {
        const [table, column] = col.split('.')
        const rows = await sql.unsafe(
          `select 1 from information_schema.columns
           where table_schema = 'public' and table_name = $1 and column_name = $2`,
          [table, column],
        )
        assert.equal(rows.length, 1, `upgrade must produce ${col}`)
      }

      // …including the PARTIAL unique index behind the mapping: without it two
      // ERP locations could silently claim the same store location, and a
      // non-partial version would reject the many unmapped (NULL) rows.
      const [mapIndex] = await sql.unsafe(
        `select indexdef from pg_indexes
          where schemaname = 'public' and indexname = 'inventory_locations_shopify_location_id_idx'`,
      )
      assert.ok(mapIndex, 'upgrade must produce the Shopify mapping index')
      assert.match(
        String(mapIndex.indexdef),
        /WHERE \(?shopify_location_id IS NOT NULL\)?$/i,
        'the mapping index must stay partial so unmapped rows never collide',
      )

      // …and the Shopify-style variant columns, with legacy colour/price data
      // migrated into them.
      for (const column of VARIANT_COLUMNS) {
        const rows = await sql.unsafe(
          `select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'product_variants' and column_name = $1`,
          [column],
        )
        assert.equal(rows.length, 1, `upgrade must produce product_variants.${column}`)
      }
      const [legacyVariant] = await sql.unsafe(
        `select title, option_values, selling_price, price_adjustment from product_variants where id = 'VAR-LEGACY'`,
      )
      assert.equal(legacyVariant?.title, 'Red')
      assert.deepEqual(legacyVariant?.option_values, ['Red'])
      // A pre-add-on row's legacy GST-INCLUSIVE price (100) is converted to the
      // EX-GST unit the dedicated column now stores (100 ÷ 1.03 = 97.09), and
      // selling_price is rebuilt as the EFFECTIVE price above its parent — the
      // customer-facing price stays exactly where the legacy row left it (1100).
      assert.equal(Number(legacyVariant?.price_adjustment), 97.09)
      assert.equal(Number(legacyVariant?.selling_price), 1100)

      // The backfill is guarded by `price_adjustment IS NULL`, so running the
      // upgrades again on an already-migrated database must not re-read the now
      // effective price as another add-on.
      resetBootstrapForTests()
      await bootstrapDatabase()
      const [afterSecondBoot] = await sql.unsafe(
        `select selling_price, price_adjustment from product_variants where id = 'VAR-LEGACY'`,
      )
      assert.equal(Number(afterSecondBoot?.price_adjustment), 97.09, 're-bootstrap must not re-convert the add-on')
      assert.equal(Number(afterSecondBoot?.selling_price), 1100, 'the effective price must stay base + add-on × 1.03')

      // …and products.created_at must be widened back to a full timestamp:
      // day granularity tied every same-day product, so "newest first" was
      // meaningless within a day.
      const [createdAtCol] = await sql.unsafe(
        `select data_type from information_schema.columns
         where table_schema = 'public' and table_name = 'products' and column_name = 'created_at'`,
      )
      assert.equal(
        createdAtCol?.data_type,
        'timestamp without time zone',
        'upgrade must widen products.created_at from date to timestamp',
      )
    } finally {
      await sql.end({ timeout: 5 })
    }
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previous
    await admin.end({ timeout: 5 })
  }
})

async function purchaseTables(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql.unsafe(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_name like 'purchase%'
        or table_schema = 'public' and table_name like 'supplier_payment%'
     order by table_name`,
  )
  return rows.map((r) => r.table_name as string)
}

async function dropAndRecreate(admin: postgres.Sql, dbName: string): Promise<void> {
  await admin.unsafe(
    `drop schema if exists public cascade; create schema public;
     grant all on schema public to public`,
  )
  void dbName
}