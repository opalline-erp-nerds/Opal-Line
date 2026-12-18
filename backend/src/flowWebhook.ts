import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db, schema } from './db/client'
import { logger } from './logger'

/**
 * Customer upsert for the Shopify Flow webhook (`/api/v1/shopify/flow-webhook`).
 *
 * The old inline code looked a customer up by email or phone only, then
 * inserted with `C-flow-${Date.now()}` — so a retried Flow delivery (or a
 * payload that only carries a name) created a duplicate customer every time.
 *
 * Two layers make the write idempotent:
 *   1. identity lookup email → phone → name, so a replay finds its row;
 *   2. a DETERMINISTIC id derived from that identity, so even two concurrent
 *      replays collide on the primary key instead of inserting twice
 *      (`onConflictDoNothing`).
 */
export interface FlowCustomerInput {
  name?: string | null
  email?: string | null
  phone?: string | null
  city?: string | null
  province?: string | null
}

/** Normalised identity the row is keyed on: email, else phone digits, else name. */
export function flowCustomerKey(input: FlowCustomerInput): string | null {
  const email = String(input.email ?? '').trim().toLowerCase()
  if (email) return `email:${email}`
  const phone = String(input.phone ?? '').replace(/\D/g, '')
  if (phone) return `phone:${phone}`
  const name = String(input.name ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  if (name) return `name:${name}`
  return null
}

/** Stable `C-flow-…` id for a key — the same payload always maps to the same row. */
export function flowCustomerId(key: string): string {
  return `C-flow-${createHash('sha1').update(key).digest('hex').slice(0, 20)}`
}

/**
 * Insert-or-update the Flow customer. Returns null when there is nothing to
 * write (no name/email/phone at all) or the database is unavailable.
 */
export async function upsertFlowCustomer(input: FlowCustomerInput): Promise<{ id: string; created: boolean } | null> {
  if (!db) return null
  const name = String(input.name ?? '').trim().replace(/\s+/g, ' ')
  const email = String(input.email ?? '').trim() || null
  const phone = String(input.phone ?? '').trim() || null
  const key = flowCustomerKey({ name, email, phone })
  if (!key) return null

  try {
    // 1. Find the row this payload belongs to (identity-first, name last).
    //    The name lookup is normalised the same way as the key — "  ASHA
    //    VERMA " and "Asha Verma" are one person, or a replay would insert.
    let existing: { id: string; name: string; email: string | null; phone: string | null } | undefined
    if (email) {
      ;[existing] = await db
        .select({ id: schema.customers.id, name: schema.customers.name, email: schema.customers.email, phone: schema.customers.phone })
        .from(schema.customers)
        .where(eq(schema.customers.email, email))
        .limit(1)
    }
    if (!existing && phone) {
      ;[existing] = await db
        .select({ id: schema.customers.id, name: schema.customers.name, email: schema.customers.email, phone: schema.customers.phone })
        .from(schema.customers)
        .where(eq(schema.customers.phone, phone))
        .limit(1)
    }
    if (!existing && name) {
      ;[existing] = await db
        .select({ id: schema.customers.id, name: schema.customers.name, email: schema.customers.email, phone: schema.customers.phone })
        .from(schema.customers)
        .where(sql`lower(regexp_replace(${schema.customers.name}, '\\s+', ' ', 'g')) = ${name.toLowerCase()}`)
        .limit(1)
    }

    if (existing) {
      await db
        .update(schema.customers)
        .set({
          // Same fill-only rule the old code used: a real name wins over a
          // Guest/blank placeholder, everything else is filled when missing.
          name: existing.name === 'Guest' || !existing.name ? name || existing.name : existing.name,
          email: email ?? existing.email,
          phone: phone ?? existing.phone,
          city: input.city ?? undefined,
          province: input.province ?? undefined,
        })
        .where(eq(schema.customers.id, existing.id))
      return { id: existing.id, created: false }
    }

    // 2. No match: insert under the deterministic id. A replayed delivery
    //    collides on the primary key and becomes a no-op — `returning` tells
    //    us whether the row was actually created or already existed.
    if (!name) return null // email/phone-only payloads never created a row
    const id = flowCustomerId(key)
    const inserted = await db
      .insert(schema.customers)
      .values({
        id,
        name,
        email,
        phone,
        city: input.city ?? null,
        province: input.province ?? null,
        status: 'active',
      })
      .onConflictDoNothing()
      .returning({ id: schema.customers.id })
    return { id, created: inserted.length > 0 }
  } catch (err) {
    logger.error({ err, key }, 'Flow webhook: customer upsert failed')
    return null
  }
}
