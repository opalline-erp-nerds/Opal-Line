/**
 * Shared windowing for the data-heavy Shopify tables.
 *
 * Every one of these tables used to render its whole result set at once: a
 * store with a few thousand products or a year of sync logs put thousands of
 * rows (plus their cells) straight into the DOM on every render. The pages
 * keep their full filtered set in memory — filtering, counts and the stat
 * cards stay honest — and only mount one window of it.
 */

/** The sizes offered in the page-size picker. */
export const PAGE_SIZE_OPTIONS = [25, 50, 100] as const

export interface PageSlice<T> {
  /** The window to render. */
  rows: T[]
  /** 1-based, always inside `[1, pageCount]`. */
  page: number
  pageCount: number
  /** Inclusive range shown in the "Showing x–y of z" line (0–0 when empty). */
  from: number
  to: number
  total: number
}

/**
 * Clamp `page` into range and cut the window out of `items`.
 *
 * The clamp is what makes the controls safe to drive from derived state:
 * changing the search term shrinks the list, and the current page simply
 * falls back to the last one that exists instead of showing an empty table.
 */
export function slicePage<T>(items: readonly T[], page: number, pageSize: number): PageSlice<T> {
  const total = items.length
  const size = Math.max(1, Math.floor(Number(pageSize) || 1))
  const pageCount = Math.max(1, Math.ceil(total / size))
  const current = Math.min(Math.max(1, Math.floor(Number(page) || 1)), pageCount)
  const start = (current - 1) * size
  return {
    rows: [...items.slice(start, start + size)],
    page: current,
    pageCount,
    from: total === 0 ? 0 : start + 1,
    to: Math.min(start + size, total),
    total,
  }
}
