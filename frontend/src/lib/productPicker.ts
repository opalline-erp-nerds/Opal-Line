/**
 * The one rule behind the New Sales Invoice product picker.
 *
 * The search box and its results used to live in a single shared state that
 * every line row rendered, so typing in line #3 opened the suggestion list
 * under lines #1, #2 AND #3 at once. Two things have to hold for a row to
 * show its dropdown:
 *
 *   1. that row is the one being edited (`activeRow === rowIndex`), and
 *   2. the query belongs to it — the shared query is cleared whenever focus
 *      moves to a different row, so a row never lists another row's results.
 *
 * Kept as a pure predicate so the "only one row at a time" guarantee can be
 * pinned directly instead of inferred from JSX.
 */
export interface ProductDropdownState {
  /** The row whose input currently owns the search (`null` = none). */
  activeRow: number | null
  /** The row being rendered. */
  rowIndex: number
  /** The query currently typed into the active row's input. */
  query: string
  /** Whether that query produced any suggestions. */
  hasHits: boolean
  /** Whether those suggestions are still being fetched. */
  searching: boolean
}

export function productDropdownVisible(state: ProductDropdownState): boolean {
  if (state.activeRow !== state.rowIndex) return false
  if (state.query.trim() === '') return false
  return state.hasHits || state.searching
}
