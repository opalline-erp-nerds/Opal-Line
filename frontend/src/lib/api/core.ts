// Core HTTP plumbing for the API modules: base URL, CSRF handling, request
// wrapper with 403-retry, list pagination and small helpers.
import type {
  Customer,
  Invoice,
  InvoiceItem,
  Payment,
  Product,
  PurchaseInvoice,
  SalesOrder,
  Supplier,
} from '@/types'
import { notifyUnauthorized, sessionEpoch } from '@/auth/sessionSignal'

// `?.` keeps this module importable outside Vite (node --test, SSR) where
// import.meta.env does not exist; Vite still statically injects the env object.
export const API_BASE = (import.meta.env?.VITE_API_BASE ?? '/api/v1').replace(/\/$/, '')

let csrfToken: string | null = null
let csrfTokenTime: number = 0
const CSRF_TOKEN_MAX_AGE = 30 * 60 * 1000 // 30 minutes

// ---- Shared GET cache ------------------------------------------------------
// Pages own their fetchers, so route changes re-request the same reference
// data (settings, categories, suppliers, dashboard widgets). Successful GETs
// are shared for a short window, and concurrent identical GETs share a single
// request. Any successful write clears the cache so a mutation is never hidden.
const GET_CACHE_TTL_MS = 20_000
const GET_CACHE_MAX_ENTRIES = 200

interface GetCacheEntry {
  at: number
  value: unknown
}

const getCache = new Map<string, GetCacheEntry>()
const inFlightGets = new Map<string, Promise<unknown>>()
let cacheGeneration = 0

export function invalidateApiCache(): void {
  cacheGeneration += 1
  getCache.clear()
  inFlightGets.clear()
}

async function fetchCsrfToken(): Promise<string> {
  if (csrfToken && (Date.now() - csrfTokenTime) < CSRF_TOKEN_MAX_AGE) return csrfToken
  csrfToken = null
  csrfTokenTime = 0
  try {
    const res = await fetch(`${API_BASE}/csrf-token`, { credentials: 'include' })
    if (!res.ok) return ''
    const data = await res.json()
    csrfToken = data.csrfToken ?? null
    csrfTokenTime = Date.now()
    return csrfToken ?? ''
  } catch {
    return ''
  }
}

function resetCsrfToken(): void {
  csrfToken = null
}

export { resetCsrfToken }

/**
 * One CSRF token refresh + retry, shared by JSON and text requests. A 403 can
 * mean the cached token expired or the server rotated its CSRF secret; both
 * callers need the same reset-and-retry behaviour.
 */
async function retryWithFreshCsrfToken(
  path: string,
  init: RequestInit | undefined,
  headers: Record<string, string>,
): Promise<Response | null> {
  resetCsrfToken()
  const newToken = await fetchCsrfToken()
  if (!newToken) return null
  return fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...headers, 'X-CSRF-Token': newToken, ...(init?.headers as Record<string, string> | undefined) },
  })
}

export interface ApiErrorDetail {
  error?: string
  code?: string
  message?: string
  /** Per-product stock shortfalls for `INSUFFICIENT_STOCK`. */
  products?: Array<{
    sku: string
    name: string
    available: number
    requested: number
    shortage?: number
    /** Catalogue identity of the short line (Phase 4). */
    productId?: string
    variantId?: string | null
    /** Which store THIS line was measured at — each entry carries its own. */
    locationId?: string
    location?: string
  }>
  /** Per-line validation detail (e.g. allocation over-allocation errors). */
  details?: Array<{ lineIndex?: number; sku?: string; required?: number; allocated?: number }>
  /** The store a single-store refusal was measured at, by id and name. */
  location?: { id: string; name: string }
}

export class ApiError extends Error {
  status: number
  code?: string
  products?: ApiErrorDetail['products']
  details?: ApiErrorDetail['details']
  location?: ApiErrorDetail['location']

  constructor(status: number, message: string, detail?: ApiErrorDetail) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = detail?.code
    this.products = detail?.products
    this.details = detail?.details
    this.location = detail?.location
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const cacheable = method === 'GET' && init?.body == null

  if (cacheable) {
    const cached = getCache.get(path)
    if (cached && Date.now() - cached.at < GET_CACHE_TTL_MS) return cached.value as T
    const pending = inFlightGets.get(path)
    if (pending) return pending as Promise<T>
  }

  const generation = cacheGeneration
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method)
  const run = async (): Promise<T> => {
  const isFormData = init?.body instanceof FormData
  const isStateChanging = init?.method && !['GET', 'HEAD', 'OPTIONS'].includes(init.method)
  // Remember which session generation this request belongs to: a 401 is only
  // accepted if the session has not been re-established since it started.
  const requestEpoch = sessionEpoch()
  
  const headers: Record<string, string> = isFormData ? {} : { 'Content-Type': 'application/json' }
  
  if (isStateChanging) {
    const token = await fetchCsrfToken()
    if (token) headers['X-CSRF-Token'] = token
  }
  
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  })
  
  if (res.status === 403 && isStateChanging) {
    const retryRes = await retryWithFreshCsrfToken(path, init, headers)
    if (retryRes) {
      if (!retryRes.ok) {
        const body = (await retryRes.json().catch(() => null)) as ApiErrorDetail | null
        if (retryRes.status === 401 && !path.startsWith('/auth/')) {
          invalidateApiCache()
          notifyUnauthorized(requestEpoch)
        }
        throw new ApiError(retryRes.status, body?.message ?? body?.error ?? `API error ${retryRes.status}`, {
          code: body?.code,
          message: body?.message,
          products: body?.products,
          details: body?.details,
          location: body?.location,
        })
      }
      if (isWrite) invalidateApiCache()
      return retryRes.json() as Promise<T>
    }
  }
  
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ApiErrorDetail | null
    // Hand the loss to the auth provider. It clears the session once and the
    // router moves to /login, so a burst of failing requests does not reload
    // the page (and a stale request cannot sign out a newer session).
    if (res.status === 401 && !path.startsWith('/auth/')) {
      invalidateApiCache()
      notifyUnauthorized(requestEpoch)
    }
    throw new ApiError(res.status, body?.message ?? body?.error ?? `API error ${res.status}`, {
      code: body?.code,
      message: body?.message,
      products: body?.products,
      details: body?.details,
      location: body?.location,
    })
  }
  if (isWrite) invalidateApiCache()
  return res.json() as Promise<T>
  }

  if (!cacheable) return run()

  const promise = run()
    .then((value) => {
      if (generation === cacheGeneration) {
        if (getCache.size >= GET_CACHE_MAX_ENTRIES) {
          const oldest = getCache.keys().next().value
          if (oldest !== undefined) getCache.delete(oldest)
        }
        getCache.set(path, { at: Date.now(), value })
      }
      return value
    })
    .finally(() => {
      // An older request may settle after invalidation and a newer request for
      // this path has started. Only remove the entry this request installed.
      if (inFlightGets.get(path) === promise) inFlightGets.delete(path)
    })
  inFlightGets.set(path, promise)
  return promise
}

/**
 * Like `request`, but returns the raw response body as text. Used for
 * non-JSON payloads such as ZPL label streams.
 */
export async function requestText(path: string, init?: RequestInit): Promise<string> {
  const isStateChanging = init?.method && !['GET', 'HEAD', 'OPTIONS'].includes(init.method)
  const requestEpoch = sessionEpoch()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (isStateChanging) {
    const token = await fetchCsrfToken()
    if (token) headers['X-CSRF-Token'] = token
  }
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  })
  if (res.status === 403 && isStateChanging) {
    const retryRes = await retryWithFreshCsrfToken(path, init, headers)
    if (retryRes) {
      if (!retryRes.ok) {
        const body = (await retryRes.json().catch(() => null)) as { error?: string } | null
        if (retryRes.status === 401 && !path.startsWith('/auth/')) notifyUnauthorized(requestEpoch)
        throw new ApiError(retryRes.status, body?.error ?? `API error ${retryRes.status}`)
      }
      return retryRes.text()
    }
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (res.status === 401 && !path.startsWith('/auth/')) notifyUnauthorized(requestEpoch)
    throw new ApiError(res.status, body?.error ?? `API error ${res.status}`)
  }
  return res.text()
}

export async function list<T>(path: string, params?: Record<string, string | number>): Promise<T[]> {  const all: T[] = []
  let page = 1
  const pageSize = 200
  while (true) {
    const query = params
      ? Object.entries({ ...params, page, limit: pageSize })
          .filter(([, v]) => v != null)
          .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
          .join('&')
      : `page=${page}&limit=${pageSize}`
    const res = await request<{ data: T[]; total: number }>(`${path}${query ? `?${query}` : ''}`)
    all.push(...res.data)
    if (res.data.length < pageSize || all.length >= res.total) break
    page++
  }
  return all
}

export async function maybe<T>(path: string): Promise<T | undefined> {
  try {
    return await request<T>(path)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return undefined
    throw err
  }
}

/**
 * Human-readable message for any thrown API error.
 *
 * Stock shortfalls come back as a structured 409 with per-product detail; this
 * expands them into a line per product ("Name (SKU) — Available: X, Requested:
 * Y, Short by: Z") so the user can see the product/variant, the required
 * quantity, what is on hand and exactly how much is missing. Everything else
 * falls back to the server's own message.
 */
export function formatApiError(err: unknown, fallback = 'Something went wrong'): string {
  if (err instanceof ApiError) {
    if (err.code === 'INSUFFICIENT_STOCK' && err.products && err.products.length > 0) {
      const lines = err.products.map((p) => {
        const label = `${p.name || p.sku}${p.name && p.sku ? ` (${p.sku})` : ''}`
        // Name the store the shortfall was measured at, when the API sent it
        // (single-store booking conversion and allocation checks).
        const at = p.location ? ` @ ${p.location}` : ''
        const shortage = p.shortage ?? Math.max(0, p.requested - p.available)
        return `${label}${at} — Available: ${p.available}, Requested: ${p.requested}, Short by: ${shortage}`
      })
      return `Insufficient Stock:\n${lines.join('\n')}`
    }
    return err.message || fallback
  }
  return err instanceof Error ? err.message : fallback
}

export type SalesInvoiceRow = Omit<Invoice, 'items'>

export async function withItems(inv: SalesInvoiceRow): Promise<Invoice> {
  const items = await request<InvoiceItem[]>(`/db/invoices/${inv.id}/items`)
  return { ...inv, items }
}

export const PAGED = { limit: 200 }

export interface SearchResults {
  products: Product[]
  customers: Customer[]
  invoices: Array<Pick<Invoice, 'id' | 'number' | 'customer' | 'shopifyOrder' | 'grandTotal'>>
  suppliers: Supplier[]
  salesOrders: SalesOrder[]
  purchaseInvoices: PurchaseInvoice[]
  payments: Payment[]
}
