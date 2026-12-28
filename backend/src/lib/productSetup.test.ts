import assert from 'node:assert/strict'
import test from 'node:test'
import { EMPTY_PRODUCT_SETUP, normalizeProductSetup } from './productSetup'

test('an absent setup reads as the form defaults', () => {
  for (const value of [null, undefined]) {
    const result = normalizeProductSetup(value)
    assert.equal(result.ok, true)
    if (result.ok) assert.deepEqual(result.setup, EMPTY_PRODUCT_SETUP)
  }
})

test('a submitted setup is typed, trimmed and keeps the defaults it omits', () => {
  const result = normalizeProductSetup({
    localLanguage: '  தமிழ்  ',
    cess: '2',
    decimalRequired: 4,
    unitType: 'big',
    purchaseBy: 'cost',
    rateValidation: false,
    ecommEnabled: true,
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.setup.localLanguage, 'தமிழ்')
  assert.equal(result.setup.cess, 2)
  assert.equal(result.setup.decimalRequired, 4)
  assert.equal(result.setup.unitType, 'big')
  assert.equal(result.setup.purchaseBy, 'cost')
  assert.equal(result.setup.rateValidation, false)
  assert.equal(result.setup.ecommEnabled, true)
  // Untouched fields keep the shipped defaults.
  assert.equal(result.setup.pDependType, 'STANDARD')
  assert.equal(result.setup.stockStatus, 'REGULAR')
  assert.equal(result.setup.billType, 'P')
})

test('negative margins are accepted (selling below cost is valid data)', () => {
  const result = normalizeProductSetup({ salesMargin: -12.62, mrpMargin: -28.75 })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.setup.salesMargin, -12.62)
  assert.equal(result.setup.mrpMargin, -28.75)
})

test('pur base cost and average purchase cost are kept on setup', () => {
  const result = normalizeProductSetup({ purBaseCost: '1480', avgPurCost: 1524.4 })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.setup.purBaseCost, 1480)
  assert.equal(result.setup.avgPurCost, 1524.4)
})

test('unknown keys are dropped rather than stored', () => {
  const result = normalizeProductSetup({ localLanguage: 'Tamil', injected: 'nope' })
  assert.equal(result.ok, true)
  if (result.ok) assert.equal('injected' in result.setup, false)
})

test('an empty numeric input is null, not zero', () => {
  const result = normalizeProductSetup({ cess: '', mrp: null, height: ' ' })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.setup.cess, null)
  assert.equal(result.setup.mrp, null)
  assert.equal(result.setup.height, null)
})

test('bad values are refused with a message naming the field', () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ cess: 'abc' }, /^Cess % must be a number$/],
    [{ cess: 101 }, /^Cess % must be between 0 and 100$/],
    [{ conversionBig: 0 }, /^Conversion factor big must be greater than 0$/],
    [{ decimalRequired: 9 }, /Decimal req must be a whole number between 0 and 6/],
    [{ decimalRequired: 2.5 }, /Decimal req must be a whole number between 0 and 6/],
    [{ unitType: 'huge' }, /Unit type must be Small, Middle or Big/],
    [{ purchaseBy: 'free' }, /Purchase by must be MRP or Cost/],
    [{ stockStatus: 'OPEN' }, /Status must be REGULAR or INACTIVE/],
    [{ multiPrice: 'yes' }, /MultiPrice must be yes or no/],
    [{ localLanguage: 42 }, /Local language must be text/],
    [{ shortName: 'x'.repeat(61) }, /Short name must be 60 characters or fewer/],
    ['nope', /Product setup must be an object/],
    [[], /Product setup must be an object/],
  ]
  for (const [value, pattern] of cases) {
    const result = normalizeProductSetup(value)
    assert.equal(result.ok, false, `expected ${JSON.stringify(value)} to be refused`)
    if (!result.ok) assert.match(result.error, pattern)
  }
})
