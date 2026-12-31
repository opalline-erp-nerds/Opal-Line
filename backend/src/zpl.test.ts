import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ZPL_DOTS_PER_MM,
  type ZplOptions,
  zplDimensionError,
  zplEscape,
  zplLabel,
  renderZpl,
  zplOptionsForPreset,
} from './zpl'

const product = {
  name: 'Diamond Ring',
  sku: 'OL-RNG-001',
  price: 1234.5,
  weight: 3.2,
  category: 'Rings',
}

// 16. Print escaping / injection resistance -----------------------------------

test('zplEscape neutralises the ZPL command introducers', () => {
  assert.equal(zplEscape('Acme ^FS^XZ'), 'Acme \\5EFS\\5EXZ')
  assert.equal(zplEscape('tilde ~JR'), 'tilde \\7EJR')
  assert.equal(zplEscape('back\\slash'), 'back\\5Cslash')
})

test('zplEscape replaces non-ASCII and control characters so the byte stream stays safe', () => {
  assert.equal(zplEscape('Ring·'), 'Ring?')
  assert.equal(zplEscape('a\nb\tc'), 'a?b?c')
  assert.equal(zplEscape(null), '')
})

test('a malicious product name cannot inject a ZPL command', () => {
  const zpl = zplLabel({ ...product, name: 'Evil^FS^XZ^XA' }, { width: 50, height: 40 })
  assert.ok(zpl)
  // The only real ^XZ is the renderer's own closing marker at the very end.
  assert.equal((zpl!.match(/\^XZ/g) ?? []).length, 1)
  assert.equal((zpl!.match(/\^FS/g) ?? []).length, (zpl!.match(/\^FD/g) ?? []).length)
  assert.ok(zpl!.includes('EVIL\\5EFS\\5EXZ\\5EXA'))
})

// 17. Valid, scannable payloads ----------------------------------------------

test('the scannable symbol uses Code 128 (^BCN) and carries the barcode when present', () => {
  const zpl = zplLabel({ ...product, barcode: 'OL7F3K9M2QXAB' }, { width: 50, height: 40 })
  assert.ok(zpl)
  assert.match(zpl!, /\^BCN,\d+,Y,N,N/)
  assert.ok(zpl!.includes('^FH\\^FDOL7F3K9M2QXAB^FS'))
  assert.ok(!zpl!.includes('^BQN'))
  // The printed code line still shows the human-readable SKU.
  assert.ok(zpl!.includes('^FDCode: OL-RNG-001^FS'))
})

test('a legacy row without a barcode falls back to its SKU for the Code 128 payload', () => {
  const zpl = zplLabel(product, { width: 50, height: 40 })
  assert.ok(zpl)
  assert.match(zpl!, /\^BCN,\d+,Y,N,N/)
  assert.ok(zpl!.includes('^FH\\^FDOL-RNG-001^FS'))
})

test('the barcode payload is ONLY the identifier — never the name, price or weight', () => {
  const zpl = zplLabel(product, { width: 50, height: 40 })
  assert.ok(zpl)
  const lines = zpl!.split('\n')
  const bcn = lines.findIndex((line) => line.includes('^BCN'))
  assert.ok(bcn >= 0, 'a Code 128 symbol is emitted')
  // The line right after ^BCN is the data field: ^FH\ ^FD<payload>^FS.
  const payloadLine = lines[bcn + 1]
  assert.equal(payloadLine, '^FH\\^FDOL-RNG-001^FS')
  assert.ok(!payloadLine.includes('DIAMOND RING'))
  assert.ok(!payloadLine.includes('1234.50'))
  assert.ok(!payloadLine.includes('3.2'))
})

test('no QR symbol is emitted — thermal labels are Code 128-only', () => {
  const zpl = zplLabel(product, { width: 50, height: 40 })
  assert.ok(zpl)
  assert.ok(!zpl!.includes('^BQN'), 'QR command must not appear')
})

test('a product without a SKU or barcode prints no symbol instead of a broken one', () => {
  const zpl = zplLabel({ ...product, sku: '', barcode: '' }, { width: 50, height: 25 })
  assert.ok(zpl)
  assert.ok(!zpl!.includes('^BCN'))
})

// 13/15. Dimensions + printer integration ------------------------------------

test('label width and length commands reflect the physical size at 203 dpi', () => {
  for (const [w, h] of [
    [50, 40],
    [50, 25],
    [50, 10],
    [35, 22],
  ]) {
    const zpl = zplLabel(product, { width: w, height: h })
    assert.ok(zpl)
    assert.ok(zpl!.includes(`^PW${w * ZPL_DOTS_PER_MM}`), `${w}x${h} width`)
    assert.ok(zpl!.includes(`^LL${h * ZPL_DOTS_PER_MM}`), `${w}x${h} length`)
  }
})

test('zplDimensionError rejects impossible sizes', () => {
  assert.match(zplDimensionError(0, 40) ?? '', /positive/)
  assert.match(zplDimensionError(50, -1) ?? '', /positive/)
  assert.match(zplDimensionError(500, 40) ?? '', /200 mm or less/)
  assert.equal(zplDimensionError(50, 40), null)
})

test('an invalid size renders nothing rather than a broken stream', () => {
  assert.equal(zplLabel(product, { width: 0, height: 40 }), null)
  assert.equal(renderZpl([product], { width: 9999, height: 40 }), '')
})

test('copies are delegated to the printer with ^PQ', () => {
  const zpl = zplLabel(product, { width: 50, height: 40, copies: 5 })
  assert.ok(zpl)
  assert.ok(zpl!.includes('^PQ5,0,1,Y'))
})

// 9/10. Individual + bulk printing -------------------------------------------

test('renderZpl emits exactly one label block per product', () => {
  const many = Array.from({ length: 4 }, (_, i) => ({ ...product, sku: `OL-RNG-00${i + 1}` }))
  const zpl = renderZpl(many, { width: 50, height: 25 })
  assert.equal((zpl.match(/\^XA/g) ?? []).length, 4)
  assert.equal((zpl.match(/\^XZ/g) ?? []).length, 4)
})

test('renderZpl returns an empty string when there is nothing to print', () => {
  assert.equal(renderZpl([], { width: 50, height: 40 }), '')
})

test('zplOptionsForPreset resolves physical sizes and rejects unknown template keys', () => {
  assert.deepEqual(
    (({ width, height }) => ({ width, height }))(zplOptionsForPreset('label-50x10')),
    { width: 50, height: 10 },
  )
  assert.deepEqual(
    (({ width, height }) => ({ width, height }))(zplOptionsForPreset('label-35x22')),
    { width: 35, height: 22 },
  )
  assert.throws(() => zplOptionsForPreset('nope'), /Unknown label preset/)
})

test('all six reference template keys keep their brand and code layout in ZPL', () => {
  const references = [
    { key: 'label-50x40', brand: 'OPAL LINE', width: 50, height: 40 },
    { key: 'label-50x25', brand: 'OPAL LINE', width: 50, height: 25 },
    { key: 'label-35x22', brand: 'OPAL LINE', width: 35, height: 22 },
    { key: 'label-50x10', brand: 'OPAL LINE', width: 50, height: 10 },
    { key: 'label-50x10-loni', brand: 'OPAL LINE', width: 50, height: 10 },
    { key: 'label-50x10-compact', brand: 'OPAL LINE', width: 50, height: 10 },
  ]
  for (const ref of references) {
    const options = zplOptionsForPreset(ref.key, { showPrice: true })
    const zpl = zplLabel(
      { name: 'Fusion of Kempu & NA', sku: '0012535', price: 39999 },
      options,
    )
    assert.ok(zpl, ref.key)
    assert.ok(zpl!.includes(`^PW${ref.width * ZPL_DOTS_PER_MM}`), `${ref.key} width`)
    assert.ok(zpl!.includes(`^LL${ref.height * ZPL_DOTS_PER_MM}`), `${ref.key} length`)
    assert.ok(zpl!.includes(`^FD${ref.brand}^FS`), `${ref.key} brand`)
    assert.ok(zpl!.includes('^FDFUSION OF KEMPU & NA^FS'), `${ref.key} product description`)
    assert.ok(zpl!.includes('^FDRate: 39999.00/-^FS'), `${ref.key} rate`)
    assert.ok(zpl!.includes('^FH\\^FD0012535^FS'), `${ref.key} Code 128 payload is the SKU fallback`)
    if (ref.key === 'label-50x10-compact') {
      // The slim reference prints the bare, FULL identifier — never a fragment.
      assert.ok(zpl!.includes('^FD0012535^FS'), 'compact full code')
    }
  }
})

test('all six post-compact presets keep the reference-style layout in ZPL', () => {
  const presets = [
    { key: 'label-50x22', width: 50, height: 22 },
    { key: 'avery-5160', width: 63.5, height: 25.4 },
    { key: 'avery-8160', width: 38.1, height: 21.2 },
    { key: 'dymo-30256', width: 51, height: 25 },
    { key: 'zlabel-50x30', width: 50, height: 30 },
    { key: 'zlabel-40x25', width: 40, height: 25 },
  ]
  for (const preset of presets) {
    const zpl = zplLabel(product, zplOptionsForPreset(preset.key))
    assert.ok(zpl, preset.key)
    assert.ok(zpl!.includes(`^PW${Math.round(preset.width * ZPL_DOTS_PER_MM)}`), `${preset.key} width`)
    assert.ok(zpl!.includes(`^LL${Math.round(preset.height * ZPL_DOTS_PER_MM)}`), `${preset.key} length`)
    for (const text of [
      '^FDOPAL LINE^FS',
      '^FDDIAMOND RING^FS',
      '^FDRate: 1234.50/-^FS',
      '^FDCode: OL-RNG-001^FS',
      '^FDWt: 3.2g^FS',
      '^FH\\^FDOL-RNG-001^FS',
    ]) {
      assert.ok(zpl!.includes(text), `${preset.key} emits ${text}`)
    }
    assert.ok(zpl!.includes('^BCN'), `${preset.key} emits a Code 128 barcode`)
    assert.ok(!zpl!.includes('^BQN'), `${preset.key} has no QR symbol`)
  }
})

test('missing optional fields never produce an empty ZPL field', () => {
  const zpl = zplLabel({ name: '', sku: '', price: 0 }, { width: 50, height: 25, brand: '' })
  assert.ok(zpl)
  // An empty brand is skipped entirely rather than emitting `^FD^FS`, and the
  // name still falls back to a placeholder.
  assert.ok(!zpl!.includes('^FD^FS'))
  assert.ok(zpl!.includes('^FDPRODUCT^FS'))
})

// 17. Printed-field visibility toggles ---------------------------------------

const visibilityProduct = {
  name: 'Diamond Ring',
  sku: 'OL-RNG-001',
  price: 1234.5,
  category: 'Rings',
}

test('preset defaults keep name, SKU and category visible for older callers', () => {
  const defaults = zplOptionsForPreset('label-50x25')
  assert.equal(defaults.showName, true)
  assert.equal(defaults.showSku, true)
  assert.equal(defaults.showCategory, true)

  const hidden = zplOptionsForPreset('label-50x25', {
    showName: false,
    showSku: false,
    showCategory: false,
  })
  assert.equal(hidden.showName, false)
  assert.equal(hidden.showSku, false)
  assert.equal(hidden.showCategory, false)
})

test('design ZPL hides name, SKU text and category without moving the surviving fields', () => {
  const base = zplLabel(
    visibilityProduct,
    zplOptionsForPreset('label-50x25', { showWeight: false }),
  )
  assert.ok(base)
  for (const text of ['^FDDIAMOND RING^FS', '^FDCode: OL-RNG-001^FS', '^FDRings^FS']) {
    assert.ok(base!.includes(text), `visible by default: ${text}`)
  }

  const hidden = zplLabel(
    visibilityProduct,
    zplOptionsForPreset('label-50x25', {
      showName: false,
      showSku: false,
      showCategory: false,
      showWeight: false,
    }),
  )
  assert.ok(hidden)
  for (const text of ['^FDDIAMOND RING^FS', '^FDCode: OL-RNG-001^FS', '^FDRings^FS']) {
    assert.ok(!hidden!.includes(text), `hidden when toggled off: ${text}`)
  }
  // The QR must still carry the SKU, and the remaining text/reference blocks
  // must keep their exact saved coordinates — only field text was suppressed.
  assert.ok(hidden!.includes('^FH\\^FDOL-RNG-001^FS'))
  for (const line of base!.split('\n')) {
    if (!line.startsWith('^FT') || line.includes('^BCN')) continue
    if (line.includes('DIAMOND RING') || line.includes('Code:') || line.includes('Rings')) continue
    assert.ok(hidden!.includes(line), `surviving field keeps its geometry: ${line}`)
  }
  assert.ok(hidden!.includes('^PW400'))
  assert.ok(hidden!.includes('^LL200'))
  assert.ok(hidden!.includes('^PQ1,0,1,Y'))
})

test('each design visibility flag hides only its own field', () => {
  const cases: Array<{ flag: keyof Pick<ZplOptions, 'showName' | 'showSku' | 'showCategory'>; off: Partial<ZplOptions>; hidden: string; kept: string[] }> = [
    { flag: 'showName', off: { showName: false }, hidden: '^FDDIAMOND RING^FS', kept: ['^FDCode: OL-RNG-001^FS', '^FDRings^FS'] },
    { flag: 'showSku', off: { showSku: false }, hidden: '^FDCode: OL-RNG-001^FS', kept: ['^FDDIAMOND RING^FS', '^FDRings^FS'] },
    { flag: 'showCategory', off: { showCategory: false }, hidden: '^FDRings^FS', kept: ['^FDDIAMOND RING^FS', '^FDCode: OL-RNG-001^FS'] },
  ]
  for (const { flag, off, hidden, kept } of cases) {
    const zpl = zplLabel(
      visibilityProduct,
      zplOptionsForPreset('label-50x25', { ...off, showWeight: false }),
    )
    assert.ok(zpl)
    assert.ok(!zpl!.includes(hidden), `${flag}=false hides ${hidden}`)
    for (const text of kept) assert.ok(zpl!.includes(text), `${flag}=false keeps ${text}`)
    assert.ok(zpl!.includes('^FH\\^FDOL-RNG-001^FS'), `${flag}=false keeps barcode payload`)
  }
})

test('fallback ZPL hides name, SKU text and category without moving the QR', () => {
  const baseOptions = { width: 45, height: 18, brand: 'Opal Line', showWeight: false }
  const base = zplLabel(visibilityProduct, baseOptions)
  assert.ok(base)
  for (const text of ['^FDDiamond Ring^FS', '^FDCode: OL-RNG-001^FS', '^FDRings^FS']) {
    assert.ok(base!.includes(text), `visible by default: ${text}`)
  }

  const hidden = zplLabel(visibilityProduct, {
    ...baseOptions,
    showName: false,
    showSku: false,
    showCategory: false,
  })
  assert.ok(hidden)
  for (const text of ['^FDDiamond Ring^FS', '^FDCode: OL-RNG-001^FS', '^FDRings^FS']) {
    assert.ok(!hidden!.includes(text), `hidden when toggled off: ${text}`)
  }
  // The y cursor still advances for hidden fields, so later lines (and the
  // independently anchored QR) stay exactly where they were in the baseline.
  for (const line of base!.split('\n')) {
    if (!line.startsWith('^FT') || line.includes('^BCN')) continue
    if (line.includes('Diamond Ring') || line.includes('Code:') || line.includes('Rings')) continue
    assert.ok(hidden!.includes(line), `surviving field keeps its geometry: ${line}`)
  }
  assert.match(hidden!, /\^FT225,135\^BCN,\d+,Y,N,N/)
  assert.ok(hidden!.includes('^FH\\^FDOL-RNG-001^FS'))
  assert.ok(hidden!.includes('^PW360'))
  assert.ok(hidden!.includes('^LL144'))
})

test('each fallback visibility flag hides only its own field', () => {
  const baseOptions = { width: 45, height: 18, brand: 'Opal Line', showWeight: false }
  const cases: Array<{ flag: keyof Pick<ZplOptions, 'showName' | 'showSku' | 'showCategory'>; off: Partial<ZplOptions>; hidden: string; kept: string[] }> = [
    { flag: 'showName', off: { showName: false }, hidden: '^FDDiamond Ring^FS', kept: ['^FDCode: OL-RNG-001^FS', '^FDRings^FS'] },
    { flag: 'showSku', off: { showSku: false }, hidden: '^FDCode: OL-RNG-001^FS', kept: ['^FDDiamond Ring^FS', '^FDRings^FS'] },
    { flag: 'showCategory', off: { showCategory: false }, hidden: '^FDRings^FS', kept: ['^FDDiamond Ring^FS', '^FDCode: OL-RNG-001^FS'] },
  ]
  for (const { flag, off, hidden, kept } of cases) {
    const zpl = zplLabel(visibilityProduct, { ...baseOptions, ...off })
    assert.ok(zpl)
    assert.ok(!zpl!.includes(hidden), `${flag}=false hides ${hidden}`)
    for (const text of kept) assert.ok(zpl!.includes(text), `${flag}=false keeps ${text}`)
    assert.ok(zpl!.includes('^FH\\^FDOL-RNG-001^FS'), `${flag}=false keeps barcode payload`)
  }
})

test('ZPL text height follows the text size setting', () => {
  const heightOf = (zpl: string | null) => {
    const match = zpl?.match(/\^A0N,(\d+),/)
    return match ? Number(match[1]) : 0
  }
  const base = zplLabel(product, zplOptionsForPreset('label-50x40'))
  const smaller = zplLabel(product, zplOptionsForPreset('label-50x40', { fontScale: 0.7 }))
  const larger = zplLabel(product, zplOptionsForPreset('label-50x40', { fontScale: 1.5 }))
  assert.ok(heightOf(smaller) < heightOf(base), 'smaller text size lowers ZPL cap height')
  assert.ok(heightOf(larger) > heightOf(base), 'larger text size raises ZPL cap height')
})
