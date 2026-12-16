import { expect, test, type APIRequestContext } from '@playwright/test'

/**
 * Settings → Product codes (SKU auto-generation) and the Shopify-style
 * variant builder in the product dialog:
 *
 *  1. The settings tab previews codes from the configured format and saves.
 *  2. A new product is minted under those rules, gets option-driven variants
 *     with per-variant SKU/price/stock, rolls the variant stock into
 *     the parent, and round-trips through edit + the detail page.
 *
 * The product created here is deleted at the end and the settings row is
 * restored in afterEach, so repeated runs (and the installed-app suite) stay
 * deterministic.
 */

const PRODUCT_NAME = 'PW Variant Test Ring'

// Snapshot of the code settings before the test touched them — restored after.
let savedCodeSettings: Record<string, unknown> | null = null

/** Double-submit CSRF: the endpoint also sets the cookie; echo the token back. */
async function csrfHeaders(request: APIRequestContext): Promise<Record<string, string>> {
  const res = await request.get('/api/v1/csrf-token')
  if (!res.ok()) return {}
  const body = (await res.json()) as { csrfToken?: string }
  return body.csrfToken ? { 'X-CSRF-Token': body.csrfToken } : {}
}

test.beforeEach(async ({ request }) => {
  const res = await request.get('/api/v1/db/settings')
  if (res.ok()) savedCodeSettings = await res.json()
})

test.afterEach(async ({ request }) => {
  if (!savedCodeSettings) return
  const headers = await csrfHeaders(request)
  await request.put('/api/v1/db/settings', {
    headers,
    data: {
      skuPrefix: savedCodeSettings.skuPrefix ?? null,
      skuSuffix: savedCodeSettings.skuSuffix ?? null,
      skuFormat: savedCodeSettings.skuFormat ?? null,
      skuSeqLength: savedCodeSettings.skuSeqLength ?? null,
    },
  })
  savedCodeSettings = null
})

test.describe('product codes & variants', () => {
  test('settings drive SKU generation and variants save like Shopify', async ({ page }) => {
    test.setTimeout(150_000)

    // ── 1. Settings → Product codes ──────────────────────────────────────
    await page.goto('/system/settings')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })
    await page.getByRole('tab', { name: /Product Codes/i }).click()

    // Prefix + sequence length flow straight into the live preview.
    await page.getByLabel('SKU prefix').fill('TST')
    await page.getByLabel('SKU sequence digits').fill('4')
    await expect(page.getByTestId('sku-preview')).toHaveText('TST-RNG-0042')

    await page.getByRole('button', { name: /Save Changes/i }).click()
    await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 10000 })

    // ── 2. New product honours the configured format ─────────────────────
    await page.goto('/inventory/products')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })
    await page.getByRole('button', { name: 'Add', exact: true }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 10000 })
    await dialog.getByLabel('Product title').fill(PRODUCT_NAME)

    // No collection yet → no SKU: the field stays empty until the grouping
    // that determines the prefix is selected.
    await expect(dialog.getByLabel('Product SKU')).toHaveValue('')
    await dialog.getByLabel('Category').selectOption('Silver Jewels')
    await expect(dialog.getByLabel('Product SKU')).toHaveValue('')
    await dialog.getByRole('button', { name: 'Select a collection…' }).click()
    await page.getByRole('button', { name: 'Silver jewels', exact: true }).click()

    // SKU minted under the saved format (collection "Silver jewels" → SIL).
    await expect(dialog.getByLabel('Product SKU')).toHaveValue(/^TST-SIL-\d{4}$/)

    // Switching the collection BEFORE saving re-proposes the SKU for that
    // grouping's prefix, and switching back restores the original proposal.
    await dialog.getByRole('button', { name: 'Silver jewels', exact: true }).click()
    await page.getByRole('button', { name: 'Rings', exact: true }).click()
    await expect(dialog.getByLabel('Product SKU')).toHaveValue(/^TST-RNG-\d{4}$/)
    await dialog.getByRole('button', { name: 'Rings', exact: true }).click()
    await page.getByRole('button', { name: 'Silver jewels', exact: true }).click()
    await expect(dialog.getByLabel('Product SKU')).toHaveValue(/^TST-SIL-\d{4}$/)

    // Pricing inputs drive the auto price: (105 + 20) × 10g × 1.03 = 1287.5,
    // which locks the selling price field.
    await dialog.getByLabel('Silver rate').fill('105')
    await dialog.getByLabel('Net weight').fill('10')
    await expect(dialog.getByLabel('Selling price')).toHaveValue('1287.5')

    // ── 3. Shopify-style options → variants ──────────────────────────────
    await dialog.getByRole('button', { name: 'Add option' }).click()
    await dialog.getByLabel('Option 1 name').fill('Size')
    const values = dialog.getByLabel('Values for Size')
    await values.fill('S')
    await values.press('Enter')
    await values.fill('M')
    await values.press('Enter')

    // Two combinations, each with its own minted SKU (parent + value code).
    await expect(dialog.getByText('2 variants')).toBeVisible()
    const parentSku = await dialog.getByLabel('Product SKU').inputValue()
    await expect(dialog.getByLabel(`SKU for S`)).toHaveValue(new RegExp(`^${parentSku}-S$`))
    await expect(dialog.getByLabel(`SKU for M`)).toHaveValue(new RegExp(`^${parentSku}-M$`))

    // Each variant price is an ADD-ON over the product's selling price — the
    // dialog says so verbatim ("0 sends the base price, 200 sends base + ₹200")
    // and the field is labelled "Additional price for …". A freshly minted
    // combination starts at 0: the base price, no add-on. Configure S = ₹200
    // and M = ₹400 here so persistence can be proved after the round-trip.
    await expect(dialog.getByLabel('Additional price for S')).toHaveValue('0')
    await expect(dialog.getByLabel('Additional price for M')).toHaveValue('0')
    await dialog.getByLabel('Additional price for S').fill('200')
    await dialog.getByLabel('Additional price for M').fill('400')

    // Recomputing the base ((105 + 30) × 10g × 1.03) changes the PARENT's
    // selling price but must never be copied into the add-ons — each row keeps
    // whatever the user configured (mirroring would double every variant).
    await dialog.getByLabel('Making charge').fill('30')
    await expect(dialog.getByLabel('Selling price')).toHaveValue('1390.5')
    await expect(dialog.getByLabel('Additional price for S')).toHaveValue('200')
    await expect(dialog.getByLabel('Additional price for M')).toHaveValue('400')

    await dialog.getByLabel('Stock for S').fill('3')
    await dialog.getByLabel('Stock for M').fill('5')

    // No Shopify push from the test (the dev store may be unreachable).
    await dialog.getByRole('switch').last().click()
    await dialog.getByRole('button', { name: 'Create Product' }).click()
    await expect(dialog).toHaveCount(0, { timeout: 20000 })

    // ── 4. List + detail show the variants and the rolled-up stock ───────
    const row = page.locator('table tbody tr', { hasText: PRODUCT_NAME }).first()
    await expect(row).toBeVisible({ timeout: 10000 })
    // The products list opens newest-first: the just-created product is the
    // top row.
    await expect(page.locator('table tbody tr').first()).toContainText(PRODUCT_NAME)
    await expect(row.getByText('2 variants')).toBeVisible()

    await row.getByRole('link', { name: PRODUCT_NAME }).first().click()
    await expect(page.getByRole('heading', { level: 1 }).first()).toContainText(PRODUCT_NAME, { timeout: 20000 })

    await expect(page.getByText('Variants', { exact: true })).toBeVisible()
    const variantsTable = page.getByRole('table').filter({ hasText: `${parentSku}-S` })
    await expect(variantsTable.getByRole('cell', { name: 'S', exact: true })).toBeVisible()
    await expect(variantsTable.getByRole('cell', { name: 'M', exact: true })).toBeVisible()
    // Parent stock is the sum of the variant stocks (3 + 5).
    await expect(page.getByText('8 pcs', { exact: true }).first()).toBeVisible()
    // The detail table shows each variant's EFFECTIVE GST-inclusive price
    // (base + add-on × 1.03): ₹1,390.50 + ₹200 × 1.03 = ₹1,596.50 for S,
    // + ₹400 × 1.03 = ₹1,802.50 for M.
    // Filter by the row's SKU text: a nested `has:` locator rooted at the table
    // does not compose into a row-relative locator and matches no cells.
    const sRow = variantsTable.getByRole('row').filter({ hasText: `${parentSku}-S` })
    const mRow = variantsTable.getByRole('row').filter({ hasText: `${parentSku}-M` })
    await expect(sRow.getByRole('cell').nth(2)).toHaveText('₹1,596.5')
    await expect(mRow.getByRole('cell').nth(2)).toHaveText('₹1,802.5')

    // Stored shape: the durable EX-GST delta is on `priceAdjustment`,
    // `sellingPrice` is the effective GST-inclusive mirror, and the PARENT's
    // base price absorbed neither.
    const savedList = (await (await page.request.get('/api/v1/db/products?limit=200')).json()) as {
      data?: Array<{ id: string; name: string; sellingPrice: number }>
    }
    const savedProduct = (savedList.data ?? []).find((p) => p.name === PRODUCT_NAME)
    expect(savedProduct, 'the product must exist in the API').toBeTruthy()
    expect(Number(savedProduct!.sellingPrice)).toBe(1390.5, 'the base price must not absorb the add-ons')
    const storedVariants = (await (
      await page.request.get(`/api/v1/db/products/${savedProduct!.id}/variants`)
    ).json()) as { variants?: Array<{ title: string; sellingPrice: number; priceAdjustment: number }> }
    const storedS = (storedVariants.variants ?? []).find((v) => v.title === 'S')
    const storedM = (storedVariants.variants ?? []).find((v) => v.title === 'M')
    expect(Number(storedS?.priceAdjustment)).toBe(200)
    expect(Number(storedM?.priceAdjustment)).toBe(400)
    expect(Number(storedS?.sellingPrice)).toBe(1596.5)
    expect(Number(storedM?.sellingPrice)).toBe(1802.5)

    // ── 5. Edit round-trip keeps options, values and variant codes ───────
    await page.getByRole('button', { name: /Edit Product/i }).click()
    const editDialog = page.getByRole('dialog')
    await expect(editDialog.getByLabel('Option 1 name')).toHaveValue('Size')
    await expect(editDialog.getByLabel('Values for Size')).toBeVisible()
    await expect(editDialog.getByText('2 variants')).toBeVisible({ timeout: 10000 })
    await expect(editDialog.getByLabel(`SKU for S`)).toHaveValue(new RegExp(`^${parentSku}-S$`))
    // Add-ons reopen as the ADD-ON values (not the effective mirror), and the
    // parent's selling price is still the untouched base.
    await expect(editDialog.getByLabel('Selling price')).toHaveValue('1390.5')
    await expect(editDialog.getByLabel('Additional price for S')).toHaveValue('200')
    await expect(editDialog.getByLabel('Additional price for M')).toHaveValue('400')
    // A saved product's SKU is read-only: an edit never rewrites it.
    await expect(editDialog.getByLabel('Product SKU')).toHaveValue(parentSku)
    await expect(editDialog.getByLabel('Product SKU')).toHaveAttribute('readonly', '')
    await editDialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 5000 })

    // ── 6. Cleanup: remove the test product (variants cascade) ───────────
    const list = await page.request.get('/api/v1/db/products?limit=200')
    const body = (await list.json()) as { data?: Array<{ id: string; name: string }> }
    const all = Array.isArray(body.data) ? body.data : []
    const targets = all.filter((p) => p.name === PRODUCT_NAME)
    if (targets.length > 0) {
      const headers = await csrfHeaders(page.request)
      for (const target of targets) {
        const del = await page.request.delete(`/api/v1/db/products/${target.id}`, { headers })
        expect(del.ok()).toBeTruthy()
      }
    }
  })
})
