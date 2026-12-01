import { eq, or } from 'drizzle-orm'
import { db, schema } from './db/client'
import { normalizeInvoicePayment } from './invoicePayment'
import { logger } from './logger'
import type { Tx } from './stock'
import { fetchRazorpayPaymentLink, type RazorpayLinkStatus } from './paymentLinks'
import { isFetchTimeoutError } from './lib/fetchTimeout'

// One source of truth for money arithmetic: Razorpay sends paise, every ERP
// payment row stores rupees with two decimal places.
const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100
const isPayId = (value: unknown): value is string => /^pay_[a-z0-9]+$/i.test(String(value ?? '').trim())
const isLinkId = (value: unknown): value is string => /^(pl|plink)_[a-z0-9]+$/i.test(String(value ?? '').trim())

const SETTLED_PAYMENT_STATUSES = new Set(['captured', 'success', 'settled', 'paid'])
const PAID_LINK_STATUSES = new Set(['paid', 'partially_paid'])
const TERMINAL_INVOICE_STATUSES = new Set(['cancelled', 'canceled', 'refunded', 'fully_returned'])

export interface RazorpayReconcileInput {
  paymentLinkId?: string | null
  paymentId?: string | null
  amountPaise: number
  status?: string
  entityType?: string
  entityId?: string
  referenceId?: string
}

export interface RazorpayReconcileResult {
  ok: boolean
  duplicate: boolean
  paymentId?: string
  entityType?: 'booking' | 'invoice'
  entityId?: string
  amount?: number
  reason?: string
}

type Target =
  | { kind: 'booking'; row: typeof schema.salesOrders.$inferSelect }
  | { kind: 'invoice'; row: typeof schema.salesInvoices.$inferSelect }

function nonBlank(value: unknown): string | null {
  const text = String(value ?? '').trim()
  return text === '' ? null : text
}

/**
 * Resolve the payment-link target by stored ids only. A name/amount guess
 * would silently credit the wrong customer when two redacted rows share a
 * blank name. The deterministic reference ids (`BK-…`, `INV-…`) are a fallback
 * for a webhook that races the link-id write.
 */
async function resolveTarget(
  tx: Tx,
  input: RazorpayReconcileInput,
): Promise<Target | null> {
  const entityType = nonBlank(input.entityType)?.toLowerCase()
  const entityId = nonBlank(input.entityId)
  if (entityType === 'booking' && entityId) {
    const [booking] = await tx.select().from(schema.salesOrders)
      .where(or(eq(schema.salesOrders.id, entityId), eq(schema.salesOrders.internalId, entityId)))
      .limit(1).for('update')
    if (booking) return { kind: 'booking', row: booking }
  }
  if (entityType === 'invoice' && entityId) {
    const [invoice] = await tx.select().from(schema.salesInvoices)
      .where(or(eq(schema.salesInvoices.id, entityId), eq(schema.salesInvoices.number, entityId)))
      .limit(1).for('update')
    if (invoice) return { kind: 'invoice', row: invoice }
  }

  const linkId = nonBlank(input.paymentLinkId)
  if (linkId) {
    const [booking] = await tx.select().from(schema.salesOrders)
      .where(eq(schema.salesOrders.paymentLinkId, linkId)).limit(1).for('update')
    if (booking) {
      const converted = nonBlank(booking.invoice)
      if (converted) {
        const [invoice] = await tx.select().from(schema.salesInvoices)
          .where(eq(schema.salesInvoices.number, converted)).limit(1).for('update')
        if (invoice) return { kind: 'invoice', row: invoice }
      }
      return { kind: 'booking', row: booking }
    }
    const [invoice] = await tx.select().from(schema.salesInvoices)
      .where(eq(schema.salesInvoices.paymentLinkId, linkId)).limit(1).for('update')
    if (invoice) return { kind: 'invoice', row: invoice }
  }

  // Legacy payloads / a delayed DB write: deterministic Razorpay reference ids
  // still identify exactly one row, so this is not fuzzy matching.
  const reference = nonBlank(input.referenceId)
  if (reference?.startsWith('BK-')) {
    const id = reference.slice(3)
    const [booking] = await tx.select().from(schema.salesOrders)
      .where(or(eq(schema.salesOrders.id, id), eq(schema.salesOrders.internalId, id)))
      .limit(1).for('update')
    if (booking) {
      const converted = nonBlank(booking.invoice)
      if (converted) {
        const [invoice] = await tx.select().from(schema.salesInvoices)
          .where(eq(schema.salesInvoices.number, converted)).limit(1).for('update')
        if (invoice) return { kind: 'invoice', row: invoice }
      }
      return { kind: 'booking', row: booking }
    }
  }
  if (reference?.startsWith('INV-')) {
    const id = reference.slice(4)
    const [invoice] = await tx.select().from(schema.salesInvoices)
      .where(or(eq(schema.salesInvoices.id, id), eq(schema.salesInvoices.number, id)))
      .limit(1).for('update')
    if (invoice) return { kind: 'invoice', row: invoice }
  }
  return null
}

/** `grandTotal − collected`, with the same settled statuses as outstanding.ts. */
async function invoiceDue(tx: Tx, invoiceNumber: string, grandTotal: number): Promise<number> {
  const rows = await tx.select({ amount: schema.payments.amount, status: schema.payments.status, gateway: schema.payments.gateway })
    .from(schema.payments).where(eq(schema.payments.invoice, invoiceNumber))
  let collected = 0
  for (const row of rows) {
    const amount = Number(row.amount ?? 0)
    const status = String(row.status ?? '').toLowerCase()
    const gateway = String(row.gateway ?? '').toLowerCase()
    if ((amount > 0 && ['success', 'settled', 'paid'].includes(status)) || (amount < 0 && gateway === 'return')) {
      collected = round2(collected + amount)
    }
  }
  return round2(Math.max(0, grandTotal - collected))
}

async function runReconciliation(
  tx: Tx,
  input: RazorpayReconcileInput,
): Promise<{ result: RazorpayReconcileResult; postedPaymentId?: string }> {
  const payId = isPayId(input.paymentId) ? String(input.paymentId).trim().toLowerCase() : null
  // Both id families are strict: an arbitrary caller-supplied string is not a
  // gateway id and must never become a payment idempotency key.
  const linkId = isLinkId(input.paymentLinkId) ? String(input.paymentLinkId).trim() : null
  // PK + partial unique index keyed by the real gateway ids. A retry or a
  // concurrent poll can never produce a second row, even if both arrive before
  // either commits (the target row lock serialises them first).
  const paymentRowId = payId ? `rzp_${payId}` : linkId ? `rzp-link_${linkId}` : null
  if (!paymentRowId) {
    return { result: { ok: false, duplicate: false, reason: 'missing gateway id' } }
  }

  const existing = await tx.select({ id: schema.payments.id, amount: schema.payments.amount })
    .from(schema.payments)
    .where(payId
      ? or(eq(schema.payments.id, paymentRowId), eq(schema.payments.gatewayPaymentId, payId))
      : eq(schema.payments.id, paymentRowId))
    .limit(1)
  if (existing.length) {
    return {
      result: {
        ok: true, duplicate: true, paymentId: existing[0].id,
        amount: round2(Number(existing[0].amount ?? 0)),
      },
    }
  }

  const target = await resolveTarget(tx, input)
  if (!target) {
    return { result: { ok: false, duplicate: false, reason: 'payment link is not linked to a booking or invoice' } }
  }
  const amountPaise = Number(input.amountPaise ?? 0)
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) {
    return { result: { ok: false, duplicate: false, reason: 'missing gateway amount' } }
  }
  const gatewayAmount = round2(amountPaise / 100)
  const date = new Date().toISOString()
  const ref = `RZP-${payId ?? linkId ?? paymentRowId}`

  if (target.kind === 'booking') {
    const booking = target.row
    const value = round2(Number(booking.value ?? 0))
    const advancePaid = round2(Number(booking.advancePaid ?? 0))
    const due = round2(Math.max(0, value - advancePaid))
    const applied = round2(Math.min(gatewayAmount, due))
    if (applied <= 0) {
      return { result: { ok: true, duplicate: true, paymentId: paymentRowId, entityType: 'booking', entityId: booking.id, amount: 0, reason: 'booking already settled' } }
    }
    const inserted = await tx.insert(schema.payments).values({
      id: paymentRowId,
      ref: booking.internalId ?? booking.id,
      invoice: null,
      customer: booking.customer,
      amount: applied,
      // The booking ledger derives collections by (ref, Advance, booking), so
      // an online advance must use the same identity or conversion would add
      // a second "Advance" row for money already received.
      method: 'Advance',
      gateway: 'booking',
      status: 'paid',
      date,
      reconciled: true,
      gatewayPaymentId: payId,
      paymentLinkId: linkId ?? null,
    }).onConflictDoNothing().returning({ id: schema.payments.id })
    if (!inserted.length) {
      return { result: { ok: true, duplicate: true, paymentId: paymentRowId, entityType: 'booking', entityId: booking.id, amount: applied } }
    }
    const nextAdvance = round2(Math.min(value, advancePaid + applied))
    await tx.update(schema.salesOrders)
      .set({
        advancePaid: nextAdvance,
        ...(nextAdvance >= value - 0.01 && booking.payment !== 'paid' ? { payment: 'paid' } : {}),
      })
      .where(eq(schema.salesOrders.id, booking.id))
    return {
      result: { ok: true, duplicate: false, paymentId: paymentRowId, entityType: 'booking', entityId: booking.id, amount: applied },
      postedPaymentId: paymentRowId,
    }
  }

  const invoice = target.row
  const grandTotal = round2(Number(invoice.grandTotal ?? 0))
  const due = await invoiceDue(tx, invoice.number, grandTotal)
  const applied = round2(Math.min(gatewayAmount, due))
  if (applied <= 0) {
    return { result: { ok: true, duplicate: true, paymentId: paymentRowId, entityType: 'invoice', entityId: invoice.id, amount: 0, reason: 'invoice already settled' } }
  }
  const inserted = await tx.insert(schema.payments).values({
    id: paymentRowId,
    ref,
    invoice: invoice.number,
    customer: invoice.customer,
    amount: applied,
    method: 'Razorpay',
    gateway: 'razorpay',
    status: 'success',
    date,
    reconciled: true,
    gatewayPaymentId: payId,
    paymentLinkId: linkId ?? null,
  }).onConflictDoNothing().returning({ id: schema.payments.id })
  if (!inserted.length) {
    return { result: { ok: true, duplicate: true, paymentId: paymentRowId, entityType: 'invoice', entityId: invoice.id, amount: applied } }
  }

  const settled = round2(due - applied) <= 0.01
  const terminal = TERMINAL_INVOICE_STATUSES.has(String(invoice.status ?? '').toLowerCase())
  const normalized = normalizeInvoicePayment({
    paymentMethod: 'razorpay',
    paymentGateway: 'razorpay',
    razorpayPaymentId: payId ?? undefined,
    paymentStatus: settled ? 'paid' : 'partial',
    status: terminal ? invoice.status : settled ? 'paid' : undefined,
  })
  await tx.update(schema.salesInvoices)
    .set({
      paymentMethod: normalized.paymentMethod,
      paymentStatus: normalized.paymentStatus,
      paymentId: normalized.paymentId,
      ...(normalized.status ? { status: normalized.status } : {}),
    })
    .where(eq(schema.salesInvoices.id, invoice.id))
  return {
    result: { ok: true, duplicate: false, paymentId: paymentRowId, entityType: 'invoice', entityId: invoice.id, amount: applied },
    postedPaymentId: paymentRowId,
  }
}

/**
 * Shared settlement path for BOTH the signed webhook and the authenticated
 * manual poll. A target row lock plus gateway-id-keyed inserts make retries,
 * out-of-order delivery and concurrent webhook+poll idempotent.
 */
export async function reconcileRazorpayPayment(
  input: RazorpayReconcileInput,
  options: { tx?: Tx; actor?: string | null; postJournal?: boolean } = {},
): Promise<RazorpayReconcileResult> {
  if (!db) throw new Error('Database not configured')
  if (options.tx) {
    const { result } = await runReconciliation(options.tx, input)
    if (result.ok && !result.duplicate && options.postJournal !== false) {
      const { postPaymentJournal } = await import('./accounting/postings')
      await postPaymentJournal(result.paymentId!, options.actor ?? null)
    }
    return result
  }
  const outcome = await db.transaction(async (tx) => runReconciliation(tx, input))
  if (outcome.postedPaymentId && options.postJournal !== false) {
    const { postPaymentJournal } = await import('./accounting/postings')
    await postPaymentJournal(outcome.postedPaymentId, options.actor ?? null)
  }
  return outcome.result
}

// ── Webhook payloads ───────────────────────────────────────────────────────

interface RazorpayEntity extends Record<string, unknown> {}

function entityOf(body: unknown, name: string): RazorpayEntity {
  const payload = (body as { payload?: Record<string, unknown> } | null)?.payload
  const section = payload?.[name] as { entity?: RazorpayEntity } | undefined
  return section?.entity ?? {}
}

/** Only these events carry money that may change a balance. */
export function parseRazorpayWebhook(body: unknown): RazorpayReconcileInput | null {
  const event = String((body as { event?: unknown } | null)?.event ?? '')
  if (!['payment_link.paid', 'payment_link.partially_paid', 'payment.captured'].includes(event)) return null

  const link = entityOf(body, 'payment_link')
  const payment = entityOf(body, 'payment')
  const notes = (link.notes ?? payment.notes ?? {}) as Record<string, unknown>
  const paymentId = isPayId(payment.id) ? String(payment.id) : null
  const amountPaise = Number(payment.amount ?? link.amount ?? 0)
  const status = String(payment.status ?? link.status ?? event.split('.')[1] ?? '')
  if (!SETTLED_PAYMENT_STATUSES.has(status.toLowerCase()) && !PAID_LINK_STATUSES.has(String(link.status ?? '').toLowerCase())) {
    return null
  }
  return {
    paymentLinkId: nonBlank(link.id ?? payment.link_id ?? payment.payment_link_id),
    paymentId,
    amountPaise,
    status,
    entityType: nonBlank(notes.entityType) ?? undefined,
    entityId: nonBlank(notes.entityId) ?? undefined,
    referenceId: nonBlank(link.reference_id ?? payment.reference_id) ?? undefined,
  }
}

export async function autoReconcileEnabled(): Promise<boolean> {
  if (!db) return false
  const rows = await db.select({ enabled: schema.settings.autoReconcileRazorpay })
    .from(schema.settings).where(eq(schema.settings.id, 'app')).limit(1)
  return rows[0]?.enabled !== false
}

export async function handleRazorpayWebhook(
  body: unknown,
  actor?: string | null,
): Promise<{ ok: true; skipped?: boolean; event: string; result?: RazorpayReconcileResult }> {
  const event = String((body as { event?: unknown } | null)?.event ?? '')
  if (!(await autoReconcileEnabled())) {
    // Acknowledge a valid delivery: a non-2xx makes Razorpay retry or disable
    // the endpoint, but the operator explicitly asked for no auto-posting.
    logger.info({ event, skipped: true }, 'Razorpay webhook acknowledged without reconciliation')
    return { ok: true, skipped: true, event }
  }
  const input = parseRazorpayWebhook(body)
  if (!input) return { ok: true, event, result: { ok: true, duplicate: true, reason: 'event ignored' } }
  const result = await reconcileRazorpayPayment(input, { actor })
  if (!result.ok) logger.warn({ event, result }, 'Razorpay webhook could not reconcile')
  return { ok: true, event, result }
}

// ── Authenticated manual poll ─────────────────────────────────────────────

export interface RazorpaySyncResult {
  ok: boolean
  status: string
  paid: boolean
  reconciled: RazorpayReconcileResult[]
  error?: string
  timeout?: boolean
}

export function isPaidLinkStatus(status: string): boolean {
  return PAID_LINK_STATUSES.has(String(status ?? '').toLowerCase())
}

export async function syncRazorpayPaymentLink(
  linkId: string,
  actor?: string | null,
  fetchLink: (id: string) => Promise<RazorpayLinkStatus | null> = (id) => fetchRazorpayPaymentLink(id),
): Promise<RazorpaySyncResult> {
  let live: RazorpayLinkStatus | null
  try {
    live = await fetchLink(linkId)
  } catch (err) {
    if (isFetchTimeoutError(err)) {
      return { ok: false, status: 'unknown', paid: false, reconciled: [], timeout: true, error: 'Razorpay request timed out' }
    }
    throw err
  }
  if (!live) return { ok: false, status: 'unknown', paid: false, reconciled: [], error: 'Payment link could not be fetched' }

  const paid = isPaidLinkStatus(live.status)
  if (!paid) {
    return { ok: true, status: live.status, paid: false, reconciled: [] }
  }
  const attempts = live.payments.filter((p) => SETTLED_PAYMENT_STATUSES.has(String(p.status ?? '').toLowerCase()) && p.amountPaise > 0)
  const inputs: RazorpayReconcileInput[] = attempts.length
    ? attempts.map((p) => ({ paymentLinkId: live!.id, paymentId: p.id, amountPaise: p.amountPaise, status: p.status }))
    : [{ paymentLinkId: live.id, amountPaise: live.amountPaise, status: live.status }]
  const reconciled: RazorpayReconcileResult[] = []
  // Serial on purpose: one row lock per target, and all attempts share the
  // same idempotency rules as an incoming webhook.
  for (const input of inputs) reconciled.push(await reconcileRazorpayPayment(input, { actor }))
  return { ok: reconciled.every((r) => r.ok), status: live.status, paid: true, reconciled }
}
