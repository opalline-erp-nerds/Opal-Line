import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  DEFAULT_SHOPIFY_API_VERSION,
  isValidShopifyApiVersion,
  noteShopifyVersionDrift,
  resetShopifyVersionDriftWarnings,
  shouldWarnVersionDrift,
  shopifyVersionDrift,
} from './shopifyApiVersion'

// Shopify Admin API version policy: validation of what Settings saves, and
// detection of the silent fall-forward Shopify does when the requested
// version is retired. Pure module — no config, no db, no network.

describe('SHOPIFY_API_VERSION validation', () => {
  test('the shipped default is the current stable release', () => {
    assert.equal(DEFAULT_SHOPIFY_API_VERSION, '2026-10')
    assert.equal(isValidShopifyApiVersion(DEFAULT_SHOPIFY_API_VERSION), true)
  })

  test('accepts the four annual release months', () => {
    for (const version of ['2026-01', '2026-04', '2026-07', '2026-10', '2027-10']) {
      assert.equal(isValidShopifyApiVersion(version), true, version)
    }
    assert.equal(isValidShopifyApiVersion(' 2026-10 '), true, 'surrounding whitespace is trimmed')
  })

  test('rejects anything Shopify would silently fall forward from', () => {
    for (const bad of ['2025-13', '2026-11', '2026-1', '2026/10', 'latest', '', '  ', '2026-10.1', null, undefined, 202610]) {
      assert.equal(isValidShopifyApiVersion(bad), false, String(bad))
    }
  })
})

describe('X-Shopify-API-Version drift detection', () => {
  test('a different served version is drift; the same version and silence are not', () => {
    assert.equal(shopifyVersionDrift('2026-10', '2026-01'), true, 'fall-forward to an older version')
    assert.equal(shopifyVersionDrift('2026-10', '2026-10'), false)
    assert.equal(shopifyVersionDrift('2026-10', null), false, 'no header → no claim')
    assert.equal(shopifyVersionDrift('2026-10', ''), false)
    assert.equal(shopifyVersionDrift('', '2026-01'), false, 'no configured version → nothing to compare')
    assert.equal(shopifyVersionDrift('2026-10', ' 2026-01 '), true, 'header whitespace is trimmed')
  })

  test('warnings are rate-limited to once per drift per hour', () => {
    resetShopifyVersionDriftWarnings()
    const t0 = 1_800_000_000_000
    assert.equal(shouldWarnVersionDrift('2026-10', '2026-01', t0), true, 'first sighting warns')
    assert.equal(shouldWarnVersionDrift('2026-10', '2026-01', t0 + 60_000), false, 'one minute later it is silent')
    assert.equal(shouldWarnVersionDrift('2026-10', '2026-01', t0 + 60 * 60_000), true, 'an hour later it warns again')
    assert.equal(shouldWarnVersionDrift('2026-10', '2027-01', t0 + 60_000), true, 'a DIFFERENT drift warns on its own schedule')
    resetShopifyVersionDriftWarnings()
    assert.equal(shouldWarnVersionDrift('2026-10', '2026-01', t0 + 60_000), true, 'the reset clears the schedule')
  })

  test('noteShopifyVersionDrift reports drift exactly once per window', () => {
    resetShopifyVersionDriftWarnings()
    const t0 = 1_900_000_000_000
    assert.equal(noteShopifyVersionDrift('2026-10', '2026-01', t0), true, 'drift is reported')
    assert.equal(noteShopifyVersionDrift('2026-10', '2026-01', t0 + 10), false, 'then rate-limited')
    assert.equal(noteShopifyVersionDrift('2026-10', '2026-10', t0), false, 'matching versions never report')
    assert.equal(noteShopifyVersionDrift('2026-10', null, t0), false, 'a missing header never reports')
    resetShopifyVersionDriftWarnings()
  })
})
