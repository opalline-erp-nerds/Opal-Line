import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'

// `voided` must mean the same thing everywhere: the authorization never
// settled, so NO money moved and the order can never read as `refunded`
// (which reports cash the store never collected). The import path and the
// webhook pipeline are pinned against each other here.
//
// No database and no network: both modules are imported for their pure
// mapping helpers only. An empty DATABASE_URL keeps db/client from building
// a client at all (dotenv never overwrites a key that is already set).
process.env.DATABASE_URL = ''

let mapImportedPayment: (status: string | null | undefined) => string
let erpPaymentFor: (financial: string | null | undefined) => string | null

before(async () => {
  ;({ mapImportedPayment } = await import('./shopify'))
  ;({ erpPaymentFor } = await import('./shopifyOrderPipeline'))
})

describe('mapImportedPayment (order import path)', () => {
  test('voided and expired map to failed — never refunded', () => {
    assert.equal(mapImportedPayment('voided'), 'failed')
    assert.equal(mapImportedPayment('VOIDED'), 'failed', 'the enum is case-insensitive')
    assert.equal(mapImportedPayment('expired'), 'failed')
  })

  test('the rest of the financial-status table is unchanged', () => {
    assert.equal(mapImportedPayment('paid'), 'paid')
    assert.equal(mapImportedPayment('partially_refunded'), 'paid', 'money was collected, some given back')
    assert.equal(mapImportedPayment('partially_paid'), 'partial')
    assert.equal(mapImportedPayment('refunded'), 'refunded')
    assert.equal(mapImportedPayment('pending'), 'pending')
    assert.equal(mapImportedPayment(null), 'pending')
    assert.equal(mapImportedPayment(undefined), 'pending')
    assert.equal(mapImportedPayment(''), 'pending')
  })
})

describe('erpPaymentFor (webhook pipeline path)', () => {
  test('the pipeline agrees with the import path on every status', () => {
    const cases: Array<[string, string | null]> = [
      ['paid', 'paid'],
      ['partially_refunded', 'paid'],
      ['partially_paid', 'partial'],
      ['refunded', 'refunded'],
      ['voided', 'failed'],
      ['expired', 'failed'],
      ['pending', 'pending'],
      ['AUTHORIZED', 'pending'],
      ['PARTIALLY_PAID', 'partial'],
    ]
    for (const [shopify, expected] of cases) {
      assert.equal(erpPaymentFor(shopify), expected, `pipeline: ${shopify}`)
      assert.equal(mapImportedPayment(shopify), expected, `import: ${shopify}`)
    }
  })
})
