-- Dispatch atomicity: one shipment per order.
--
-- Applied idempotently by bootstrap.ts as well (fresh-install DDL plus
-- ensureShipmentUniqueIndex() on the upgrade path). This file records the same
-- SQL for the drizzle migration trail. The dedupe STEP IS REQUIRED on a legacy
-- install: an unconditional CREATE UNIQUE INDEX would fail if an earlier race
-- created two shipment rows for one order, and Render would start "healthy"
-- with no protection. The survivor is chosen deterministically:
--   delivered > dispatched > other, then latest activity, then id.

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
 WHERE s.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS shipments_order_id_unique_idx ON shipments (order_id);
