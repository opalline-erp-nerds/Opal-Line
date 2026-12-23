import { test, expect } from '@playwright/test'
import { csrfApi } from './fixtures'

/**
 * Automatic Code 128 barcode workflow on the full-page Add/Edit Product screen.
 *
 *  1. /products/new displays a backend-generated barcode number and a scannable
 *     Code 128 preview.
 *  2. Regenerate asks the backend for a different valid barcode.
 *  3. Creating a product with the previewed barcode claims it permanently; the
 *     edit page shows the same barcode and offers no Regenerate button.
 *  4. Scanning the saved barcode resolves the product with its real details,
 *     and product search finds it by barcode.
 *
 * Self-contained: the product created here is removed in finally/afterEach.
 */
const BARCODE_RE = /OL[0-9A-HJKMNP-TV-Z]{10}/

let cleanupId: string | null = null

test.afterEach(async ({ request }) => {
  if (!cleanupId) return
  const api = await csrfApi(request)
  await api.del(`/api/v1/db/products/${cleanupId}`)
  cleanupId = null
})

test('add page previews and regenerates a backend barcode that is claimed on save and preserved on edit', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1400, height: 1000 })
  await page.goto('/products/new')
  await expect(page.getByRole('heading', { name: 'Add product' })).toBeVisible({ timeout: 20000 })

  // Backend-generated barcode number appears in the existing Barcode no box.
  const boxText = page.locator('div', { hasText: /^BarcodeNo: OL/ }).last()
  await expect.poll(async () => (await boxText.textContent()) ?? '', { timeout: 15000 }).toMatch(BARCODE_RE)
  const firstBarcode = ((await boxText.textContent()) ?? '').match(BARCODE_RE)![0]

  // Scannable Code 128 preview renders below the number.
  const preview = page.getByTestId('barcode-preview')
  await expect(preview).toBeVisible()
  await expect(preview.locator('svg')).toHaveCount(1)
  await expect(preview.locator('rect, path')).not.toHaveCount(0)

  // Regenerate proposes a new code before saving.
  await page.getByRole('button', { name: 'Regenerate barcode' }).click()
  await expect
    .poll(async () => ((await boxText.textContent()) ?? '').match(BARCODE_RE)?.[0] ?? '', { timeout: 15000 })
    .not.toBe(firstBarcode)
  const previewed = ((await boxText.textContent()) ?? '').match(BARCODE_RE)![0]
  await expect(preview.locator('svg')).toHaveCount(1)

  // Save the previewed barcode through the real create route.
  const api = await csrfApi(request)
  const name = `E2E Barcode Ring ${Date.now()}`
  const created = await api.post('/api/v1/db/products', {
    name,
    category: 'Rings',
    collection: 'Silver Jewels',
    sellingPrice: 1234,
    netWeight: 5,
    makingCharge: 20,
    gst: 3,
    silverRate: 92.8,
    stock: 4,
    barcode: previewed,
  })
  expect(created.status(), await created.text()).toBe(201)
  const row = (await created.json()) as { id: string; barcode: string }
  cleanupId = row.id
  expect(row.barcode).toBe(previewed)

  // A second product cannot claim the same barcode.
  const duplicate = await api.post('/api/v1/db/products', {
    name: `${name} duplicate`,
    category: 'Rings',
    sellingPrice: 100,
    barcode: previewed,
  })
  expect(duplicate.status()).toBe(409)

  // Scan resolves the product with its actual details.
  const scan = await request.get(`/api/v1/db/products/scan?code=${encodeURIComponent(previewed)}`)
  expect(scan.status()).toBe(200)
  const scanned = (await scan.json()) as { data: { id: string; name: string; barcode: string; sellingPrice: number } }
  expect(scanned.data.id).toBe(row.id)
  expect(scanned.data.name).toBe(name)
  expect(scanned.data.barcode).toBe(previewed)
  expect(Number(scanned.data.sellingPrice)).toBe(1234)

  // Search finds it by barcode.
  const search = await request.get(`/api/v1/db/products/search?q=${encodeURIComponent(previewed)}`)
  expect(search.status()).toBe(200)
  const searchBody = (await search.json()) as { data?: Array<{ id: string }> } | Array<{ id: string }>
  const found = Array.isArray(searchBody) ? searchBody : (searchBody.data ?? [])
  expect(found.some((p) => p.id === row.id)).toBe(true)

  // Edit shows the permanent barcode and offers no Regenerate button.
  await page.goto(`/products/${row.id}/edit`)
  await expect(page.getByRole('heading', { name: 'Edit product' })).toBeVisible({ timeout: 20000 })
  await expect.poll(async () => (await boxText.textContent()) ?? '', { timeout: 15000 }).toContain(previewed)
  await expect(page.getByRole('button', { name: 'Regenerate barcode' })).toHaveCount(0)
  await expect(page.getByTestId('barcode-preview').locator('svg')).toHaveCount(1)
})
