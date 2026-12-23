import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BARCODE_PREFIX,
  barcodeFormatError,
  duplicateBarcodeMessage,
  isCode128Text,
  isValidBarcode,
  makeBarcode,
  newBarcode,
  newBarcodeSeed,
  normalizeBarcode,
} from './barcode'

test('makeBarcode is deterministic for a seed and distinct across seeds', () => {
  assert.equal(makeBarcode('seed-1'), makeBarcode('seed-1'))
  const seen = new Set<string>()
  for (let i = 0; i < 500; i++) seen.add(makeBarcode(`seed-${i}`))
  assert.equal(seen.size, 500)
})

test('newBarcode yields valid, Code 128-safe codes with the store prefix', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 200; i++) {
    const code = newBarcode()
    assert.ok(code.startsWith(BARCODE_PREFIX), code)
    assert.equal(barcodeFormatError(code), null, code)
    assert.ok(isValidBarcode(code))
    assert.ok(isCode128Text(code))
    seen.add(code)
  }
  assert.equal(seen.size, 200)
})

test('newBarcodeSeed returns a fresh value each call', () => {
  assert.notEqual(newBarcodeSeed(), newBarcodeSeed())
})

test('normalizeBarcode trims while preserving case and legacy values', () => {
  assert.equal(normalizeBarcode('  OLABC123 '), 'OLABC123')
  assert.equal(normalizeBarcode('8901234567210'), '8901234567210')
  assert.equal(normalizeBarcode(null), '')
  assert.equal(normalizeBarcode(undefined), '')
})

test('barcodeFormatError rejects empty, short, long and unsafe values', () => {
  assert.match(barcodeFormatError('') ?? '', /empty/i)
  assert.match(barcodeFormatError('ab') ?? '', /at least/i)
  assert.match(barcodeFormatError('a'.repeat(65)) ?? '', /at most/i)
  assert.match(barcodeFormatError('bad code') ?? '', /only contain/i)
  assert.match(barcodeFormatError('-leading') ?? '', /only contain/i)
  assert.equal(barcodeFormatError('OL7F3K9M2QXAB'), null)
})

test('isCode128Text accepts printable ASCII only', () => {
  assert.equal(isCode128Text('OL7F3K9M2QXAB'), true)
  assert.equal(isCode128Text('8901234567210'), true)
  assert.equal(isCode128Text('OL-123_x'), true)
  assert.equal(isCode128Text('OL 123'), true)
  assert.equal(isCode128Text('OL-é'), false)
  assert.equal(isCode128Text(''), false)
})

test('duplicateBarcodeMessage names the conflicting barcode', () => {
  assert.match(duplicateBarcodeMessage('OLABC'), /OLABC/)
})
