/**
 * Order auto-sync formatting for the Shopify dashboard.
 *
 * Kept out of `pages/ShopifyDashboard.tsx` on purpose: a page module may only
 * export components (the `only-export-components` lint rule guards fast-refresh),
 * so non-component helpers live here.
 */

/** 90 → "90s", 900 → "15m", 7200 → "2h", 0/negative → "off". */
export function formatIntervalSeconds(seconds: number): string {
  if (seconds <= 0) return 'off'
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  if (seconds % 60 === 0) return `${seconds / 60}m`
  return `${seconds}s`
}
