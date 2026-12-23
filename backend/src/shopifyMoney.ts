import { logger } from './logger'

/**
 * Money helpers for Shopify refunds.
 *
 * A refund can arrive in three shapes:
 *   1. Shopify's `shopMoney` side of a MoneyBag — already in the currency the
 *      order value and the GL are denominated in (the shop currency);
 *   2. only the presentment (customer) currency, e.g. a CAD refund on a USD
 *      order, carried by the REST webhook's transaction `currency`;
 *   3. no currency at all (legacy rows) — which has always been read as the
 *      order's own currency.
 *
 * Reconciliation (`reconcileOrderPaymentAfterRefund`) compares refunds against
 * `sales_orders.value` and the journals post into an INR ledger, so BOTH must
 * normalise to the shop currency before any number is compared or posted.
 * Nothing here ever converts in the wrong direction: `currencies.exchange_rate`
 * stores "INR per 1 unit of currency" (USD = 83), so `amount × from / to`.
 */

/** The ledger's base currency. */
export const BASE_CURRENCY = 'INR'

export function normalizeCurrencyCode(value: unknown): string | null {
  const text = String(value ?? '').trim().toUpperCase()
  return /^[A-Z]{3}$/.test(text) ? text : null
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

type RateTable = ReadonlyMap<string, number> | Readonly<Record<string, number>>

function rateOf(rates: RateTable, code: string): number {
  const value = rates instanceof Map ? rates.get(code) : (rates as Readonly<Record<string, number>>)[code]
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : NaN
}

/**
 * Convert `amount` from one currency to another through INR-relative rates.
 * Returns null when either side has no usable rate — callers must treat that
 * as "cannot convert" and never fall back to comparing the raw number.
 */
export function convertCurrencyAmount(amount: unknown, from: unknown, to: unknown, rates: RateTable): number | null {
  const source = normalizeCurrencyCode(from)
  const target = normalizeCurrencyCode(to)
  const value = Number(amount)
  if (!Number.isFinite(value) || !source || !target) return null
  if (source === target) return round2(value)
  const fromRate = rateOf(rates, source)
  const toRate = rateOf(rates, target)
  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate)) return null
  return round2((value * fromRate) / toRate)
}

/** Rates for every currency row, cached for a minute (the table is tiny). */
const RATE_CACHE_TTL_MS = 60_000
let rateCache: { at: number; rates: Map<string, number> } | null = null

/** Test hook — drops the cached rate table. */
export function resetCurrencyRateCache(): void {
  rateCache = null
}

export async function loadCurrencyRates(now = Date.now()): Promise<Map<string, number>> {
  if (rateCache && now - rateCache.at < RATE_CACHE_TTL_MS) return rateCache.rates
  const rates = new Map<string, number>()
  try {
    const { db, schema } = await import('./db/client')
    if (db) {
      const rows = await db
        .select({ code: schema.currencies.code, rate: schema.currencies.exchangeRate })
        .from(schema.currencies)
      for (const row of rows) {
        const code = normalizeCurrencyCode(row.code)
        const rate = Number(row.rate)
        if (code && Number.isFinite(rate) && rate > 0) rates.set(code, rate)
      }
    }
  } catch (err) {
    logger.warn({ err }, 'currency rate lookup failed — refund amounts stay unconverted')
  }
  rateCache = { at: now, rates }
  return rates
}

/** Where the returned figure came from — logged when it is `unconverted`. */
export type ShopCurrencySource = 'shop-money' | 'same-currency' | 'converted' | 'unconverted'

export interface ShopCurrencyResult {
  /** The amount expressed in the order's shop currency (or the raw amount when unconverted). */
  amount: number
  source: ShopCurrencySource
  /**
   * True when the figure IS the shop-currency figure: safe to compare against
   * `sales_orders.value` and to post into the ledger. Only `unconverted` is
   * false — callers must exclude those.
   */
  converted: boolean
}

export interface ShopCurrencyInput {
  amount: unknown
  /** Currency of `amount` (the refund's transaction/presentment currency). */
  currency?: string | null
  /** Shop currency of the order the money belongs to. */
  orderCurrency?: string | null
  /** Shopify's shop-currency figure, when the payload carried one. */
  shopMoneyAmount?: number | null
  shopMoneyCurrency?: string | null
}

/**
 * Express a refund amount in the order's shop currency.
 *
 * Preference order: an explicit `shop_money` figure (already shop currency) →
 * no conversion needed (same/absent currency) → `rates` conversion →
 * `unconverted`, which callers must NOT compare or post as-is.
 *
 * `converted` means "the returned figure IS the shop-currency figure and is
 * safe to compare against `sales_orders.value` / post into the ledger" — true
 * for every source except `unconverted`.
 *
 * Pure: the rate table is a parameter so the decision logic can be tested
 * without a database. Use `toShopCurrencyAmount` at runtime.
 */
export function resolveShopCurrency(input: ShopCurrencyInput, rates: ReadonlyMap<string, number>): ShopCurrencyResult {
  const target = normalizeCurrencyCode(input.orderCurrency) ?? BASE_CURRENCY
  const raw = Number(input.amount)
  const amount = Number.isFinite(raw) ? round2(raw) : 0

  const shopMoney = Number(input.shopMoneyAmount)
  if (
    input.shopMoneyAmount != null &&
    Number.isFinite(shopMoney) &&
    shopMoney >= 0 &&
    normalizeCurrencyCode(input.shopMoneyCurrency) === target
  ) {
    return { amount: round2(shopMoney), source: 'shop-money', converted: true }
  }

  const source = normalizeCurrencyCode(input.currency)
  // Same currency (or a legacy row with no currency at all, which has always
  // been read as the order's own currency): already the shop-currency figure.
  if (!source || source === target) return { amount, source: 'same-currency', converted: true }

  const converted = convertCurrencyAmount(amount, source, target, rates)
  if (converted == null) return { amount, source: 'unconverted', converted: false }
  return { amount: converted, source: 'converted', converted: true }
}

/** Runtime wrapper: loads the `currencies` table (cached) and resolves. */
export async function toShopCurrencyAmount(input: ShopCurrencyInput, now = Date.now()): Promise<ShopCurrencyResult> {
  const target = normalizeCurrencyCode(input.orderCurrency) ?? BASE_CURRENCY
  const source = normalizeCurrencyCode(input.currency)
  // Same/absent currency never needs a rate lookup — keep the common path off
  // the database entirely.
  if (!source || source === target) return resolveShopCurrency(input, new Map())
  return resolveShopCurrency(input, await loadCurrencyRates(now))
}
