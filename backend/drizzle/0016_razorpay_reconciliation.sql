-- Razorpay payment-link reconciliation.
--
-- Applied idempotently by bootstrap.ts on both fresh and upgraded installs and
-- mirrored in src/db/migrate.ts. This file records the same DDL for the SQL
-- migration trail. NULL means a legacy row, or a document that never had a
-- Razorpay link.
--
-- The unique index is the hard idempotency guard: a captured pay_… id can
-- never be recorded twice, however many webhook retries or concurrent manual
-- syncs deliver it.

ALTER TABLE "sales_orders" ADD COLUMN IF NOT EXISTS "payment_link_id" text;
ALTER TABLE "sales_invoices" ADD COLUMN IF NOT EXISTS "payment_link_id" text;
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "gateway_payment_id" text;
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "payment_link_id" text;
CREATE UNIQUE INDEX IF NOT EXISTS "payments_gateway_payment_id_unique"
  ON "payments" ("gateway_payment_id")
  WHERE "gateway_payment_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "payments_payment_link_id_idx"
  ON "payments" ("payment_link_id")
  WHERE "payment_link_id" IS NOT NULL;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "auto_reconcile_razorpay" boolean;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "razorpay_webhook_secret_encrypted" text;
