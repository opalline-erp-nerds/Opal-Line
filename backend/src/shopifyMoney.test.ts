import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { convertCurrencyAmount, normalizeCurrencyCode, resolveShopCurrency } from './shopifyMoney'

// Refund money normalisation: every figure compared against `sales_orders.value`
// or posted into the GL must be in the ORDER's shop currency.
//
// The database is never touched here: the rate table is passed in, so the
// decision order (shop_money → same currency → conversion → unconverted) is
// pinned without a store or a server. `./shopifyMoney` only pulls the logger
// in at module load; its rate lookup is a lazy import no test below reaches.

delete process.env.DATABASE_URL

const INR_RATES = new Map([
  ['INR', 1],
  ['USD', 83],
  ['CAD', 61],
  ['EUR', 90],
])


describe('convertCurrencyAmount (INR-relative rates)', () => {
  test('converts through the INR value of each currency', () => {
    // 100 USD at 83 INR/USD → 8,300 INR; 8,300 INR → 100 USD.
    assert.equal(convertCurrencyAmount(100, 'USD', 'INR', INR_RATES), 8300)
    assert.equal(convertCurrencyAmount(8300, 'INR', 'USD', INR_RATES), 100)
    // USD → CAD goes through INR on both sides: 100 × 83 / 61.
    assert.equal(convertCurrencyAmount(100, 'USD', 'CAD', INR_RATES), 136.07)
  })

  test('same currency is a no-op rounding to cents', () => {
    assert.equal(convertCurrencyAmount(10.005, 'INR', 'INR', INR_RATES), 10.01)
    assert.equal(convertCurrencyAmount(10, 'usd', 'USD', INR_RATES), 10, 'codes are normalised')
  })

  test('a missing rate is reported as unconvertible, never as a raw passthrough', () => {
    assert.equal(convertCurrencyAmount(100, 'JPY', 'INR', INR_RATES), null, 'unknown source')
    assert.equal(convertCurrencyAmount(100, 'USD', 'JPY', INR_RATES), null, 'unknown target')
    assert.equal(convertCurrencyAmount(100, 'USD', 'INR', new Map()), null, 'empty table')
    assert.equal(convertCurrencyAmount(NaN, 'USD', 'INR', INR_RATES), null, 'garbage amount')
    assert.equal(convertCurrencyAmount(100, null, 'INR', INR_RATES), null, 'missing source currency')
  })
})

describe('resolveShopCurrency (refund → order shop currency)', () => {
  test('an explicit shop_money figure wins over the presentment amount', () => {
    const result = resolveShopCurrency(
      { amount: 9354, currency: 'CAD', orderCurrency: 'USD', shopMoneyAmount: 83, shopMoneyCurrency: 'USD' },
      INR_RATES,
    )
    assert.deepEqual(result, { amount: 83, source: 'shop-money', converted: true })
  })

  test('shop_money in a currency that is not the order currency is ignored', () => {
    const result = resolveShopCurrency(
      { amount: 100, currency: 'USD', orderCurrency: 'INR', shopMoneyAmount: 100, shopMoneyCurrency: 'USD' },
      INR_RATES,
    )
    assert.equal(result.source, 'converted', 'the presentment figure is converted instead')
    assert.equal(result.amount, 8300)
  })

  test('a same-currency refund passes through untouched (and is safe to compare)', () => {
    const result = resolveShopCurrency({ amount: 500, currency: 'INR', orderCurrency: 'INR' }, INR_RATES)
    assert.deepEqual(result, { amount: 500, source: 'same-currency', converted: true })
  })

  test('a legacy refund with no currency is read as the order currency', () => {
    const result = resolveShopCurrency({ amount: 500, currency: null, orderCurrency: 'INR' }, INR_RATES)
    assert.deepEqual(result, { amount: 500, source: 'same-currency', converted: true })
  })

  test('a foreign presentment amount is converted to the shop currency', () => {
    const result = resolveShopCurrency({ amount: 100, currency: 'USD', orderCurrency: 'INR' }, INR_RATES)
    assert.deepEqual(result, { amount: 8300, source: 'converted', converted: true })
  })

  test('an unconvertible refund is flagged, never compared raw', () => {
    const result = resolveShopCurrency({ amount: 100, currency: 'JPY', orderCurrency: 'INR' }, INR_RATES)
    assert.equal(result.source, 'unconverted')
    assert.equal(result.converted, false, 'callers must exclude this figure')
    assert.equal(result.amount, 100, 'the raw amount is only carried for diagnostics')
  })

  test('without an order currency the ledger base (INR) is assumed', () => {
    const result = resolveShopCurrency({ amount: 100, currency: 'USD', orderCurrency: null }, INR_RATES)
    assert.equal(result.converted, true)
    assert.equal(result.amount, 8300)
  })
})

describe('normalizeCurrencyCode', () => {
  test('accepts three-letter codes in any case and rejects everything else', () => {
    assert.equal(normalizeCurrencyCode('usd'), 'USD')
    assert.equal(normalizeCurrencyCode(' INR '), 'INR')
    assert.equal(normalizeCurrencyCode('rupees'), null)
    assert.equal(normalizeCurrencyCode('IN'), null)
    assert.equal(normalizeCurrencyCode(undefined), null)
  })
})
