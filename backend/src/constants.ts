export const CONSTANTS = {
  DEFAULT_MAKING_CHARGE: 20 as number,
  DEFAULT_GST_RATE: 3 as number,
  DEFAULT_PURITY: 92.5 as number,
  DEFAULT_CURRENCY: 'INR' as string,
  DEFAULT_SILVER_RATE: 92.8 as number,
  TITLE_MATCH_THRESHOLD: 0.45 as number,
  STOP_WORDS: new Set([
    'silver', 'classic', 'premium', 'modern', 'traditional', 'sterling',
    'plain', 'delicate', 'with', 'the', 'set', 'in', 'pure', 'handmade', '925'
  ]),
  CATEGORY_WORDS: new Set([
    'ring', 'band', 'bangle', 'bracelet', 'chain', 'necklace', 'pendant',
    'earring', 'anklet', 'payal', 'mangalsutra', 'toering', 'toe', 'nosing',
    'nose', 'cufflink', 'mala', 'jhumka', 'locket', 'giftcard', 'gift'
  ]),
  SHOPIFY_API_LIMIT: 250 as number,
  /**
   * Default page ceiling for a Shopify cursor walk (250 records/page →
   * 100 pages = 25,000 records). Read through `shopifyMaxPages()` so
   * `SHOPIFY_MAX_PAGES` can raise or lower it per install; the old value of
   * 5 silently dropped everything past 1,250 records.
   */
  SHOPIFY_MAX_PAGES: 100 as number,
  /** Hard ceiling regardless of env: a cursor loop can never walk forever. */
  SHOPIFY_MAX_PAGES_HARD_CAP: 1000 as number,
  // A product can belong to many collections, so collects outnumber products;
  // the default 5-page cap silently dropped memberships for the tail of a
  // large catalogue — allow many more pages for membership reads.
  SHOPIFY_COLLECTION_MAX_PAGES: 20 as number,
  SHOPIFY_MAX_RETRIES: 3 as number,
  SHOPIFY_BASE_RETRY_DELAY_MS: 1000 as number,
  // Sliding inactivity window: any authenticated request in the last 24h
  // moves the expiry forward. Previously this was a fixed 24h from login, so
  // an actively used dashboard was signed out exactly one day after signing
  // in. The absolute cap below still forces a fresh login eventually.
  SESSION_TTL_MS: 24 * 60 * 60 * 1000 as number,
  SESSION_ABSOLUTE_TTL_MS: 7 * 24 * 60 * 60 * 1000 as number,
  // Only rewrite the session row once half the idle window is gone. This
  // keeps a busy dashboard from issuing a DB write on every request while
  // still refreshing the cookie well before the browser drops it.
  SESSION_REFRESH_THRESHOLD_MS: 12 * 60 * 60 * 1000 as number,
  SESSION_COOKIE_NAME: 'opal.session' as string,
  PAGINATION_DEFAULT_LIMIT: 50 as number,
  PAGINATION_MAX_LIMIT: 200 as number,
  // 30 attempts / 15 minutes / IP: enough headroom for the Playwright suite's
  // back-to-back global-setup logins (20 tripped HTTP 429 mid-QA), while the
  // per-account lockout in login_attempts stays the real brute-force guard.
  RATE_LIMIT_AUTH_MAX: 30 as number,
  RATE_LIMIT_AUTH_WINDOW_MS: 15 * 60 * 1000 as number,
  REQUEST_SIZE_LIMIT: '1mb' as string,
  LOG_MAX_ENTRIES: 50 as number,
  USER_CACHE_MAX_SIZE: 500 as number,
  GSTIN_DEFAULT: '27AAACO1234F1Z5' as string,
  BUSINESS_NAME_DEFAULT: 'Opal Line Jewels LLP' as string,
  // Recovery password for Admin / Super Admin accounts: typed into the normal
  // Password box on the sign-in screen when the owner has forgotten their
  // login password. Fixed by product decision so it is identical on every
  // install; Settings → Team can rotate it to a private value. Only the
  // argon2id hash is kept here — the built-in plaintext exists solely in
  // docs/recovery-password.md. The underlying value must always satisfy the
  // strongPassword validation policy.
  SUPERADMIN_RECOVERY_PASSWORD_HASH:
    '$argon2id$v=19$m=65536,p=4,t=3$wgiOH+EwI9eI34KIwIb+Qw$DJYhXvzAGtlI12wdOedP9PA5blXWTN+y16yxsF93p5k' as string,
} as const

export type Constants = typeof CONSTANTS

/**
 * Page ceiling for a Shopify cursor walk, from `SHOPIFY_MAX_PAGES`.
 *
 * - unset / invalid / < 1 → `CONSTANTS.SHOPIFY_MAX_PAGES` (100 pages = 25,000 records)
 * - above `SHOPIFY_MAX_PAGES_HARD_CAP` → clamped (a broken cursor must not
 *   walk the API forever)
 */
export function shopifyMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SHOPIFY_MAX_PAGES ?? '')
  if (!Number.isFinite(raw) || raw < 1) return CONSTANTS.SHOPIFY_MAX_PAGES
  return Math.min(Math.floor(raw), CONSTANTS.SHOPIFY_MAX_PAGES_HARD_CAP)
}