import { logger } from './logger'
import { decryptSecret } from './lib/crypto'
import { fetchWithTimeout } from './lib/fetchTimeout'

// Same timeout as link creation: a manual sync must never hold an Express
// worker open longer than the outbound Razorpay call.
const RAZORPAY_REQUEST_TIMEOUT_MS = 15_000

export interface RazorpayLinkPayment {
  id: string
  amountPaise: number
  status: string
}

export interface RazorpayLinkStatus {
  id: string
  status: string
  amountPaise: number
  payments: RazorpayLinkPayment[]
}

function resolveCredentials(): { keyId: string; keySecret: string } | null {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim()
  // Settings stores secrets encrypted (encV1:…). Using the raw value here
  // silently breaks every UI-configured Razorpay account.
  const keySecret = decryptSecret(process.env.RAZORPAY_KEY_SECRET)
  return keyId && keySecret ? { keyId, keySecret } : null
}

function authHeader(): string | null {
  const creds = resolveCredentials()
  return creds ? `Basic ${Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString('base64')}` : null
}

/**
 * Generate a Razorpay payment link for a given customer/amount.
 * Requires RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET env vars.
 * `notes.entityType` / `notes.entityId` are deterministic correlation keys:
 * reconciliation must never depend on a customer name or amount match.
 */
export async function createRazorpayPaymentLink(opts: {
  amount: number           // in INR (will be converted to paise)
  customer: string
  description: string
  referenceId?: string
  callbackUrl?: string
  notes?: Record<string, string>
}): Promise<{ url: string; id: string } | null> {
  const auth = authHeader()
  if (!auth) {
    logger.debug('Razorpay not configured — skipping payment link generation')
    return null
  }

  try {
    const res = await fetchWithTimeout(
      'https://api.razorpay.com/v1/payment_links',
      {
        method: 'POST',
        headers: {
          Authorization: auth,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: Math.round(opts.amount * 100), // paise
          currency: 'INR',
          accept_partial: false,
          description: opts.description,
          customer: {
            name: opts.customer,
            contact: opts.customer,
          },
          notify: {
            sms: false,
            email: true,
          },
          reference_id: opts.referenceId ?? `PL-${Date.now().toString(36).toUpperCase()}`,
          notes: opts.notes ?? {},
          callback_url: opts.callbackUrl ?? undefined,
          callback_method: opts.callbackUrl ? 'get' : undefined,
        }),
      },
      RAZORPAY_REQUEST_TIMEOUT_MS,
      'Razorpay',
    )
    const data = await res.json() as Record<string, unknown>
    if (res.ok && data.short_url && typeof data.id === 'string') {
      return { url: data.short_url as string, id: data.id }
    }
    logger.warn({ status: res.status, error: data }, 'Razorpay payment link creation failed')
    return null
  } catch (err) {
    logger.error({ err }, 'Razorpay payment link request failed')
    return null
  }
}

function paise(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** Normalise the tolerant shapes Razorpay returns for `payments` on a link. */
export function parseRazorpayLinkStatus(
  data: Record<string, unknown>,
  fallbackId: string,
): RazorpayLinkStatus {
  const rawPayments = Array.isArray(data.payments) ? data.payments : []
  const payments: RazorpayLinkPayment[] = []
  for (const entry of rawPayments) {
    const entity = (entry && typeof entry === 'object' && 'entity' in entry)
      ? (entry as { entity?: Record<string, unknown> }).entity ?? {}
      : (entry as Record<string, unknown>) ?? {}
    const id = String(entity.id ?? '')
    if (!/^pay_[a-z0-9]+$/i.test(id)) continue
    payments.push({
      id,
      amountPaise: paise(entity.amount),
      status: String(entity.status ?? ''),
    })
  }
  return {
    id: typeof data.id === 'string' && data.id ? data.id : fallbackId,
    status: String(data.status ?? ''),
    amountPaise: paise(data.amount),
    payments,
  }
}

/**
 * Fetch the live state of a stored payment link. The caller supplies the link
 * id returned by Razorpay at creation time — no client-reported status is ever
 * trusted. The timeout helper keeps an unresponsive upstream from hanging an
 * authenticated sync request.
 */
export async function fetchRazorpayPaymentLink(
  linkId: string,
  request: typeof fetchWithTimeout = fetchWithTimeout,
): Promise<RazorpayLinkStatus | null> {
  if (!/^(pl|plink)_[a-zA-Z0-9]+$/i.test(linkId)) return null
  const auth = authHeader()
  if (!auth) return null
  const res = await request(
    `https://api.razorpay.com/v1/payment_links/${encodeURIComponent(linkId)}`,
    { method: 'GET', headers: { Authorization: auth } },
    RAZORPAY_REQUEST_TIMEOUT_MS,
    'Razorpay',
  )
  const data = await res.json() as Record<string, unknown>
  if (!res.ok) {
    logger.warn({ linkId, status: res.status, error: data }, 'Razorpay payment link lookup failed')
    return null
  }
  return parseRazorpayLinkStatus(data, linkId)
}

/**
 * Returns true when the Razorpay key id and a decrypted key secret are present.
 */
export function isRazorpayConfigured(): boolean {
  return Boolean(resolveCredentials())
}
