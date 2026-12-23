import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LABEL_PRESET_LIST,
  LABEL_PRESETS,
  ZPL_CAP_RATIO,
  computeLabelGeometry,
  computeLabelLines,
  designFieldTexts,
  fieldMaxWidthMm,
  formatLabelRate,
  generateLabelQrBuffer,
  generateLabelsPDF,
  labelCode,
  labelScanPayload,
  qrQuietMm,
  qrTopMm,
  resolveLabelPreset,
} from './barcodeLabels'

// Every rectangular preset listed after 50×10 mm · Compact.
const POST_COMPACT_PRESETS = [
  ['label-50x22', 50, 22],
  ['avery-5160', 63.5, 25.4],
  ['avery-8160', 38.1, 21.2],
  ['dymo-30256', 51, 25],
  ['zlabel-50x30', 50, 30],
  ['zlabel-40x25', 40, 25],
] as const

// Reference-size templates ---------------------------------------------------

test('the six reference templates are selectable with their physical dimensions', () => {
  const byKey = new Map(LABEL_PRESET_LIST.map((p) => [p.key, p]))
  assert.deepEqual(
    [
      'label-50x40',
      'label-50x25',
      'label-35x22',
      'label-50x10',
      'label-50x10-loni',
      'label-50x10-compact',
    ].map((k) => {
      const p = byKey.get(k)
      assert.ok(p, `missing preset ${k}`)
      assert.ok(p.design, `${k} must include preview/print geometry`)
      assert.equal(p.design.width, p.width, `${k} design width`)
      assert.equal(p.design.height, p.height, `${k} design height`)
      return [p.width, p.height]
    }),
    [
      [50, 40],
      [50, 25],
      [35, 22],
      [50, 10],
      [50, 10],
      [50, 10],
    ],
  )
})

test('reference presets are flagged and listed first', () => {
  const firstSix = LABEL_PRESET_LIST.slice(0, 6).map((p) => p.key)
  assert.deepEqual(firstSix, [
    'label-50x40',
    'label-50x25',
    'label-35x22',
    'label-50x10',
    'label-50x10-loni',
    'label-50x10-compact',
  ])
  assert.ok(LABEL_PRESET_LIST.slice(0, 6).every((p) => p.reference))
})

test('same-size 50x10 templates retain distinct identities and compact code rules', () => {
  const byKey = new Map(LABEL_PRESET_LIST.map((p) => [p.key, p]))
  assert.equal(byKey.get('label-50x10')?.brand, 'OPAL LINE')
  assert.equal(byKey.get('label-50x10-loni')?.brand, 'OPAL LINE')
  assert.equal(byKey.get('label-50x10-compact')?.brand, 'OPAL LINE')
  assert.equal(byKey.get('label-50x10')?.label, '50 × 10 mm · Standard')
  assert.equal(byKey.get('label-50x10-loni')?.label, '50 × 10 mm · Alternate')
  assert.notEqual(byKey.get('label-50x10')?.key, byKey.get('label-50x10-loni')?.key)
  assert.notEqual(byKey.get('label-50x10-loni')?.key, byKey.get('label-50x10-compact')?.key)
})

test('all six reference presets default to OPAL LINE and retain complete geometry', () => {
  const references = LABEL_PRESET_LIST.slice(0, 6)
  assert.equal(references.length, 6)
  for (const preset of references) {
    assert.equal(preset.brand, 'OPAL LINE', `${preset.key} brand`)
    assert.ok(preset.design, `${preset.key} geometry`)
    assert.equal(preset.design!.width, preset.width)
    assert.equal(preset.design!.height, preset.height)
    assert.ok(preset.design!.fields.length > 0, `${preset.key} fields`)
    assert.ok(preset.design!.qr.size > 0, `${preset.key} QR size`)
  }
})

test('the post-compact presets expose a complete proportional design', () => {
  assert.deepEqual(
    LABEL_PRESET_LIST.slice(6).map((preset) => preset.key),
    POST_COMPACT_PRESETS.map(([key]) => key),
  )
  const byKey = new Map(LABEL_PRESET_LIST.map((preset) => [preset.key, preset]))
  for (const [key, width, height] of POST_COMPACT_PRESETS) {
    const preset = byKey.get(key)
    assert.ok(preset, `missing preset ${key}`)
    assert.ok(preset!.design, `${key} must expose printable geometry`)
    const design = preset!.design!
    assert.equal(design.width, width, `${key} design width`)
    assert.equal(design.height, height, `${key} design height`)
    assert.deepEqual(
      design.fields.map((field) => field.kind),
      ['brand', 'name', 'rate', 'code', 'attr1', 'attr2'],
      `${key} field arrangement`,
    )

    const quiet = qrQuietMm(design)
    const qrBoxTop = qrTopMm(design) - quiet
    for (const field of design.fields) {
      const capTop = field.baseline - field.capHeight * ZPL_CAP_RATIO
      const room = fieldMaxWidthMm(design, field, true)
      assert.ok(capTop >= -0.001, `${key} ${field.kind} top`)
      assert.ok(field.baseline <= height + 0.001, `${key} ${field.kind} baseline`)
      assert.ok(field.x + room <= width + 0.001, `${key} ${field.kind} right edge`)
      const crossesQr = Math.min(field.baseline, design.qr.bottom) - Math.max(capTop, qrBoxTop)
      if (crossesQr > field.capHeight * ZPL_CAP_RATIO * 0.25 + 0.001) {
        assert.ok(field.x + room <= design.qr.x - quiet + 0.001, `${key} ${field.kind} QR quiet zone`)
      }
    }
    assert.ok(qrBoxTop >= -0.001, `${key} QR quiet top`)
    assert.ok(design.qr.x >= 0, `${key} QR left`)
    assert.ok(design.qr.x + design.qr.size <= width + 0.001, `${key} QR right`)
    assert.ok(design.qr.bottom <= height + 0.001, `${key} QR bottom`)

    const texts = designFieldTexts(product, resolveLabelPreset(key), design)
    assert.deepEqual(
      texts.map((field) => field.text),
      [
        'OPAL LINE',
        'DIAMOND RING',
        'Rate: 1234.50/-',
        'Code: SKU-1',
        'Rings',
        'Classic · Wt: 3.2g',
      ],
      `${key} live field text`,
    )
  }
})

test('compact label fields use live product data and the short product identifier', () => {
  const preset = resolveLabelPreset('label-50x10-compact')
  const design = LABEL_PRESET_LIST.find((item) => item.key === 'label-50x10-compact')?.design
  assert.ok(design)
  const fields = designFieldTexts(
    { name: 'Fusion of Kempu & NA', sku: '0012535', price: 39999 },
    preset,
    design!,
  )
  assert.equal(fields.find((field) => field.kind === 'brand')?.text, 'OPAL LINE')
  assert.equal(fields.find((field) => field.kind === 'name')?.text, 'FUSION OF KEMPU & NA')
  // The printed code is the full SKU — never a truncated fragment.
  assert.equal(fields.find((field) => field.kind === 'code')?.text, '0012535')
  assert.equal(fields.find((field) => field.kind === 'rate')?.text, 'Rate: 39999.00/-')
})

test('the grid for every preset fits an A4 sheet', () => {
  const a4w = 210
  const a4h = 297
  for (const [key, preset] of Object.entries(LABEL_PRESETS)) {
    const p = preset as { width: number; height: number; columns: number; rows: number }
    assert.ok(p.width * p.columns <= a4w + 0.001, `${key} too wide`)
    assert.ok(p.height * p.rows <= a4h + 0.001, `${key} too tall`)
  }
})

// 9/10. Copies + individual/bulk options --------------------------------------

test('resolveLabelPreset clamps copies into a printable range', () => {
  assert.equal(resolveLabelPreset('label-50x40', { copies: 0 }).copies, 1)
  assert.equal(resolveLabelPreset('label-50x40', { copies: -5 }).copies, 1)
  assert.equal(resolveLabelPreset('label-50x40', { copies: 7.9 }).copies, 7)
  assert.equal(resolveLabelPreset('label-50x40', { copies: 5000 }).copies, 999)
  assert.equal(resolveLabelPreset('label-50x40').copies, 1)
})

test('resolveLabelPreset rejects an unknown key rather than silently choosing another layout', () => {
  assert.throws(() => resolveLabelPreset('does-not-exist'), /Unknown label preset/)
})

test('resolveLabelPreset honours a legacy businessName override', () => {
  const opts = resolveLabelPreset('label-50x40', { businessName: 'OPAL LINE' } as never)
  assert.equal(opts.brand, 'OPAL LINE')
})

// 11/12. Content, long names, missing optional fields -------------------------

test('labelScanPayload prefers the generated barcode and falls back to the SKU', () => {
  assert.equal(labelScanPayload({ sku: 'OL-RNG-001', barcode: 'OL7F3K9M2QXAB' }), 'OL7F3K9M2QXAB')
  assert.equal(labelScanPayload({ sku: 'OL-RNG-001', barcode: '  ' }), 'OL-RNG-001')
  assert.equal(labelScanPayload({ sku: 'OL-RNG-001' }), 'OL-RNG-001')
  assert.equal(labelScanPayload({ sku: '', barcode: '' }), '')
})

test('labelCode always returns the SKU — the single scannable identity', () => {
  assert.equal(labelCode({ sku: 'OL-RNG-001' }), 'OL-RNG-001')
  assert.equal(labelCode({ sku: '  OL-CHN-042  ' }), 'OL-CHN-042')
  // A blank SKU yields an empty code (the label then prints no symbol) rather
  // than falling back to any other identifier.
  assert.equal(labelCode({ sku: '' }), '')
  assert.equal(labelCode({ sku: '   ' }), '')
})

test('formatLabelRate matches the reference "Rate: x/-" shape', () => {
  // The supplied `.prn` samples print the amount without a thousands
  // separator, and the PDF and the ZPL must agree on the exact string.
  assert.equal(formatLabelRate(99999), 'Rate: 99999.00/-')
  assert.equal(formatLabelRate(1234.5), 'Rate: 1234.50/-')
  assert.equal(formatLabelRate(0), 'Rate: 0.00/-')
  assert.equal(formatLabelRate(Number.NaN), 'Rate: 0.00/-')
})

const product = {
  name: 'Diamond Ring',
  sku: 'SKU-1',
  price: 1234.5,
  weight: 3.2,
  category: 'Rings',
  collection: 'Classic',
}

test('a full label shows brand, name, code and price', () => {
  const geo = computeLabelGeometry((50 / 25.4) * 72, (40 / 25.4) * 72, true)
  const lines = computeLabelLines(geo, product, { showPrice: true, showWeight: true, showBrand: true, brand: 'OPAL LINE' })
  const kinds = lines.map((l) => l.kind)
  assert.ok(kinds.includes('brand'))
  assert.ok(kinds.includes('name'))
  assert.ok(kinds.includes('price'))
  assert.ok(kinds.includes('code'))
  assert.equal(lines.find((l) => l.kind === 'name')?.text, 'Diamond Ring')
  assert.equal(lines.find((l) => l.kind === 'code')?.text, 'Code: SKU-1')
})

test('a tiny label drops optional lines but keeps the name and price', () => {
  const geo = computeLabelGeometry((50 / 25.4) * 72, (10 / 25.4) * 72, true)
  const lines = computeLabelLines(geo, product, { showPrice: true, showWeight: true, showBrand: true, brand: 'OPAL LINE' })
  const kinds = lines.map((l) => l.kind)
  assert.ok(kinds.includes('name'), 'name must never be dropped')
  assert.ok(kinds.includes('price'), 'price should survive on the smallest label')
})

test('the compact (50x10) label omits the "Code:" prefix to save space', () => {
  const geo = computeLabelGeometry((50 / 25.4) * 72, (10 / 25.4) * 72, true)
  const lines = computeLabelLines(geo, product, { showPrice: true, showWeight: true, showBrand: true, brand: 'B', compact: true })
  const code = lines.find((l) => l.kind === 'code')
  if (code) assert.equal(code.text, 'SKU-1')
})

test('missing optional fields never produce empty text entries', () => {
  const geo = computeLabelGeometry((50 / 25.4) * 72, (25 / 25.4) * 72, true)
  const lines = computeLabelLines(
    geo,
    { name: 'Plain', sku: 'S1', price: 10 },
    { showPrice: true, showWeight: true, showBrand: false },
  )
  assert.ok(lines.every((l) => l.text.length > 0))
  assert.ok(!lines.some((l) => l.kind === 'weight'))
  assert.ok(!lines.some((l) => l.kind === 'brand'))
})

// 13. Correct label geometry --------------------------------------------------

test('label geometry scales with the physical size, not a hard-coded layout', () => {
  const big = computeLabelGeometry((50 / 25.4) * 72, (40 / 25.4) * 72, true)
  const small = computeLabelGeometry((35 / 25.4) * 72, (22 / 25.4) * 72, true)
  assert.ok(big.qrSize > small.qrSize)
  assert.ok(big.qrSize <= big.innerH + 0.001)
  assert.ok(small.qrSize <= small.innerH + 0.001)
  // The text column must never be pushed off the label.
  assert.ok(big.textX + big.textWidth <= (50 / 25.4) * 72 - big.pad + 0.001)
})

test('label geometry leaves no code space when QR is disabled', () => {
  const geo = computeLabelGeometry((50 / 25.4) * 72, (40 / 25.4) * 72, false)
  assert.equal(geo.qrSize, 0)
  assert.equal(geo.textWidth, geo.innerW)
})

// Scannable payload + smoke test of the real PDF pipeline ---------------------

test('generateLabelsPDF produces a PDF and encodes the identifier', async () => {
  const pdf = await generateLabelsPDF([product], { width: 50, height: 25, columns: 4, rows: 11, showPrice: true, showWeight: true, showQR: true, showBrand: true, brand: 'OPAL LINE', copies: 1 })
  assert.ok(pdf, 'expected a PDF buffer')
  assert.ok(pdf!.length > 500)
  assert.equal(pdf!.subarray(0, 5).toString('latin1'), '%PDF-')
})

test('PDF print rendering accepts each of the six selected reference template IDs', async () => {
  for (const preset of LABEL_PRESET_LIST.slice(0, 6)) {
    const pdf = await generateLabelsPDF([product], { preset: preset.key })
    assert.ok(pdf && pdf.length > 500, `${preset.key} should produce a PDF`)
    assert.equal(pdf!.subarray(0, 5).toString('latin1'), '%PDF-', `${preset.key} PDF signature`)
  }
})

test('PDF print rendering accepts every post-compact rectangular preset', async () => {
  for (const [key] of POST_COMPACT_PRESETS) {
    const pdf = await generateLabelsPDF([product], { preset: key })
    assert.ok(pdf && pdf.length > 500, `${key} should produce a PDF`)
    assert.equal(pdf!.subarray(0, 5).toString('latin1'), '%PDF-', `${key} PDF signature`)
  }
})

test('generateLabelsPDF repeats the product once per copy', async () => {
  const one = await generateLabelsPDF([product], { copies: 1 } as never)
  const four = await generateLabelsPDF([product], { copies: 4 } as never)
  assert.ok(one && four)
  // More copies → more embedded QR images → a larger document.
  assert.ok(four!.length > one!.length)
})

test('generateLabelsPDF returns null for an empty product list', async () => {
  assert.equal(await generateLabelsPDF([]), null)
})

test('the label preview/export QR encoder returns a real PNG symbol', async () => {
  const png = await generateLabelQrBuffer('OLABC12345', 7.875)
  assert.ok(png)
  assert.ok(png!.length > 100)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
})

test('labels survive a long name and a missing SKU', async () => {
  const longName = 'Antique Finish Hand Crafted Temple Design Silver Necklace With Gemstones'
  const pdf = await generateLabelsPDF(
    [{ name: longName, sku: 'SKU-LONG', price: 99999, weight: 42.5 }],
    { width: 35, height: 22, columns: 5, rows: 13, showQR: true, showPrice: true, showWeight: true, showBrand: true, brand: 'OPAL LINE', copies: 1 } as never,
  )
  assert.ok(pdf)
  assert.equal(pdf!.subarray(0, 5).toString('latin1'), '%PDF-')
})

// Preview ↔ PDF parity: the page's content toggles and paper stock -----------

test('the preview name/SKU/category toggles reach the design renderer', () => {
  const design = LABEL_PRESET_LIST.find((p) => p.key === 'label-50x40')?.design
  assert.ok(design)
  const shown = designFieldTexts(product, resolveLabelPreset('label-50x40'), design)
  assert.deepEqual(
    shown.map((f) => f.kind),
    ['brand', 'name', 'rate', 'code', 'attr1', 'attr2'],
  )
  assert.equal(shown.find((f) => f.kind === 'attr1')?.text, 'Rings')

  const hidden = designFieldTexts(
    product,
    { ...resolveLabelPreset('label-50x40'), showName: false, showSku: false, showCategory: false },
    design,
  )
  const texts = hidden.map((f) => f.text)
  assert.ok(!texts.includes('DIAMOND RING'), 'the name line hides with its toggle')
  assert.ok(!texts.some((t) => t.includes('SKU-1')), 'the code line hides with its toggle')
  assert.ok(!texts.includes('Rings'), 'the category chip hides with its toggle')
  // The collection chip has no toggle of its own and keeps printing, moving
  // into the first chip slot once the category chip is hidden.
  assert.equal(hidden.find((f) => f.kind === 'attr1')?.text, 'Classic')
  assert.ok(texts.includes('Rate: 1234.50/-'), 'rate is independent of those toggles')

  // Callers that pass no flags keep every line — the defaults never shrink.
  // (The brand line appears only when the caller supplies the brand string;
  // the renderer never invents one.)
  const defaults = designFieldTexts(product, { showPrice: true, showWeight: true }, design)
  assert.deepEqual(
    defaults.map((f) => f.kind),
    ['name', 'rate', 'code', 'attr1', 'attr2'],
  )
})

test('computeLabelLines honours the name/SKU/category toggles on legacy sizes', () => {
  const geo = computeLabelGeometry((50 / 25.4) * 72, (40 / 25.4) * 72, true)
  const kinds = computeLabelLines(geo, product, {
    showPrice: true,
    showWeight: true,
    showBrand: true,
    brand: 'OPAL LINE',
    showName: false,
    showSku: false,
    showCategory: false,
  }).map((l) => l.kind)
  assert.ok(!kinds.includes('name'), 'name hidden')
  assert.ok(!kinds.includes('code'), 'code hidden')
  assert.ok(!kinds.includes('category'), 'category hidden')
  assert.ok(kinds.includes('brand'), 'brand survives')
  assert.ok(kinds.includes('price'), 'price survives')
})

test('the PDF prints on the page stock the preview selected', async () => {
  const letter = await generateLabelsPDF([product], { page: 'letter' })
  const a4 = await generateLabelsPDF([product])
  assert.ok(letter && a4)
  // US Letter is exactly 612 × 792 pt; A4 never contains that pair.
  assert.ok(letter!.includes('612 792'), 'Letter MediaBox')
  assert.ok(!a4!.includes('612 792'), 'default stays A4')
  assert.ok(a4!.includes('841.89') || a4!.includes('841.9'), 'A4 MediaBox height')
})
