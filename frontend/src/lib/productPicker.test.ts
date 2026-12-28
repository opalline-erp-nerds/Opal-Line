import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { productDropdownVisible } from './productPicker'

// The New Sales Invoice picker used to render its suggestion list from ONE
// shared query in EVERY line row, so typing in line #3 dropped the list under
// lines #1, #2 and #3 at once. These pins hold the "one row at a time" rule
// at the decision function, and then confirm the dialog actually uses it.

const typing = { query: 'ring', hasHits: true, searching: false } as const

test('typing in line #3 opens line #3 only — rows 1 and 2 stay closed', () => {
  const activeRow = 2 // zero-based index of line #3

  assert.equal(
    productDropdownVisible({ ...typing, activeRow, rowIndex: 0 }),
    false,
    'line #1 must not open',
  )
  assert.equal(
    productDropdownVisible({ ...typing, activeRow, rowIndex: 1 }),
    false,
    'line #2 must not open',
  )
  assert.equal(
    productDropdownVisible({ ...typing, activeRow, rowIndex: 2 }),
    true,
    'the row being edited opens',
  )
})

test('each row is judged against the row that owns the search', () => {
  // The same query, but the FIRST row is the one being edited.
  assert.equal(productDropdownVisible({ ...typing, activeRow: 0, rowIndex: 0 }), true)
  assert.equal(productDropdownVisible({ ...typing, activeRow: 0, rowIndex: 1 }), false)
  assert.equal(productDropdownVisible({ ...typing, activeRow: 0, rowIndex: 2 }), false)
})

test('nothing opens without an active row, a query, or something to show', () => {
  assert.equal(
    productDropdownVisible({ ...typing, activeRow: null, rowIndex: 2 }),
    false,
    'blurred input closes its list',
  )
  assert.equal(
    productDropdownVisible({ ...typing, activeRow: 2, rowIndex: 2, query: '   ' }),
    false,
    'a blank query closes it (Escape / selection clear the query)',
  )
  assert.equal(
    productDropdownVisible({ ...typing, activeRow: 2, rowIndex: 2, hasHits: false, searching: false }),
    false,
    'no results and nothing pending means no list',
  )
  assert.equal(
    productDropdownVisible({ ...typing, activeRow: 2, rowIndex: 2, hasHits: false, searching: true }),
    true,
    'an in-flight search still shows the spinner',
  )
})

test('the dialog gates its list on that predicate and renders it under the active row', () => {
  const source = readFileSync(
    new URL('../components/manual-invoice-dialog.tsx', import.meta.url),
    'utf8',
  ).replace(/\r\n/g, '\n')

  // One row owns the search…
  assert.ok(source.includes('const [activeProductRow, setActiveProductRow] = useState'), 'the active row is tracked')
  assert.ok(source.includes('setActiveProductRow(index)'), 'typing/focusing claims the row')
  assert.ok(
    source.includes('productDropdownVisible({'),
    'the list is rendered through the shared predicate, not a bare query check',
  )
  assert.ok(
    source.includes('activeRow: activeProductRow'),
    'and is handed the row that owns it',
  )

  // …closes cleanly…
  assert.ok(source.includes("setActiveProductRow(null)"), 'selection and blur close it')
  assert.ok(source.includes("e.key !== 'Escape'"), 'Escape closes it')
  assert.ok(
    source.includes('onMouseDown={(e) => e.preventDefault()}'),
    'a click on a suggestion does not blur the input first',
  )

  // …and renders in flow so nothing can clip it: the line-items table sits in
  // an `overflow-x-auto` wrapper (which computes `overflow-y: auto`), and an
  // absolutely positioned list inside it was scroll-clipped out of sight.
  assert.ok(
    source.includes('relative z-10 mt-1 max-h-32 w-full overflow-auto'),
    'the list renders in flow under the active row’s input',
  )
  assert.ok(!source.includes('absolute inset-x-0 top-full'), 'no clipped absolute overlay any more')
  assert.ok(source.includes('max-h-32'), 'with a bounded height')
  assert.ok(source.includes('overflow-auto'), 'and its own scrollbar')
})
