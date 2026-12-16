import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeReportDate } from './reportDate'

test('valid report dates pass through unchanged', () => {
  assert.equal(normalizeReportDate('2026-11-01'), '2026-11-01')
  assert.equal(normalizeReportDate('2026-11-30'), '2026-11-30')
  assert.equal(normalizeReportDate('2024-02-29'), '2024-02-29')
})

test('a day past month end clamps to the real last day', () => {
  // Postgres rejects both of these with 22008; before the fix the bank-balance
  // month query sent "-31" and the page fell back to ₹0 / no accounts.
  assert.equal(normalizeReportDate('2026-11-31'), '2026-11-30')
  assert.equal(normalizeReportDate('2026-04-31'), '2026-04-30')
  assert.equal(normalizeReportDate('2026-02-31'), '2026-02-28')
  assert.equal(normalizeReportDate('2024-02-31'), '2024-02-29')
})

test('non-date values are ignored instead of reaching SQL', () => {
  assert.equal(normalizeReportDate(undefined), undefined)
  assert.equal(normalizeReportDate(null), undefined)
  assert.equal(normalizeReportDate(''), undefined)
  assert.equal(normalizeReportDate('2026-13-01'), undefined)
  assert.equal(normalizeReportDate('2026-00-10'), undefined)
  assert.equal(normalizeReportDate('2026-11-00'), undefined)
  assert.equal(normalizeReportDate('yesterday'), undefined)
})
