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
    await dialog.getByLabel('Product name').fill(PRODUCT_NAME)

    // The SKU is displayed, never typed: the redesign dropped the manual
    // "Product SKU" input in favour of a read-only chip that the backend
    // proposes once a grouping is known.
    const skuChip = dialog.getByText(/^SKU: /)
    // The read-only SKU chip: `—` with no grouping, `…` while the proposal is
    // in flight, and `PREFIX-GROUP-SEQ` once it lands.
    const readSku = async () => (await skuChip.innerText()).replace(/^SKU:\s*/, '').trim()
    await expect(skuChip).toHaveText('SKU: —')

    // The Category select replaced the old Category + "Select a collection…"
    // pair: the chosen category's collection IS the grouping that decides the
    // SKU prefix, so switching it re-proposes the SKU.
    await dialog.getByLabel('Category', { exact: true }).selectOption('CAT-SIL')
    await expect(skuChip).toHaveText(/^SKU: TST-SIL-\d{4}$/, { timeout: 10000 })

    // Switching the grouping BEFORE saving re-proposes the SKU for that
    // grouping's prefix, and switching back restores the original proposal.
    await dialog.getByLabel('Category', { exact: true }).selectOption('CAT-RNG')
    await expect.poll(readSku, { timeout: 10000 }).toMatch(/^TST-RNG-\d{4}$/)
    await dialog.getByLabel('Category', { exact: true }).selectOption('CAT-SIL')
    await expect.poll(readSku, { timeout: 10000 }).toMatch(/^TST-SIL-\d{4}$/)

    // Pricing inputs drive the auto price: (105 + 20) × 10g × 1.03 = 1287.5,
    // which locks the selling price field.
    await dialog.getByLabel('Silver rate').fill('105')
    await dialog.getByLabel('Net weight').fill('10')
    await dialog.getByLabel('Making charge').fill('20')
    await expect(dialog.getByLabel('Selling price')).toHaveValue('1287.50')

    // ── 3. Shopify-style options → variants ──────────────────────────────
    await dialog.getByRole('button', { name: 'Add option' }).click()
    await dialog.getByLabel('Option 1 name').fill('Size')
    // The redesign replaced the chip/token editor with a comma-separated
    // text field (its placeholder documents the format).
    const values = dialog.getByPlaceholder('Values, comma separated (e.g. S, M)')
    await values.fill('S, M')

    // Two combinations, each with its own minted SKU (parent + value code).
    await expect(dialog.getByText('2 variants')).toBeVisible()
    const parentSku = await readSku()
    await expect(dialog.getByLabel('SKU for Size S')).toHaveValue(new RegExp(`^${parentSku}-S$`))
    await expect(dialog.getByLabel('SKU for Size M')).toHaveValue(new RegExp(`^${parentSku}-M$`))

    // Each variant prices ITSELF from its own weight + making charge against
    // the silver rate and GST: (rate + making) × weight × (1 + GST). The
    // field the old dialog called "Additional price for …" is now the
    // read-only "Total price for …", and the parent's base price must absorb
    // none of it. A freshly minted combination starts with no weight, so its
    // total is still "—": the base price, no add-on. Configure S = 10 g /
    // ₹20 and M = 15 g / ₹20 here so persistence can be proved after the
    // round-trip.
    await expect(dialog.getByLabel('Total price for Size S')).toHaveValue('—')
    await expect(dialog.getByLabel('Total price for Size M')).toHaveValue('—')
    await dialog.getByLabel('Weight for Size S').fill('10')
    await dialog.getByLabel('Making charge for Size S').fill('20')
    await dialog.getByLabel('Weight for Size M').fill('15')
    await dialog.getByLabel('Making charge for Size M').fill('20')
    // (105 + 20) × 10g × 1.03 = 1287.50 for S, × 15g = 1931.25 for M.
    await expect(dialog.getByLabel('Total price for Size S')).toHaveValue('1287.50')
    await expect(dialog.getByLabel('Total price for Size M')).toHaveValue('1931.25')

    // Recomputing the parent's price (its own net weight) changes the PARENT's
    // selling price but must never be copied into the variant rows — each row
    // keeps whatever the user configured (mirroring would double every variant).
    await dialog.getByLabel('Net weight').fill('12')
    await expect(dialog.getByLabel('Selling price')).toHaveValue('1545.00')
    await expect(dialog.getByLabel('Total price for Size S')).toHaveValue('1287.50')
    await expect(dialog.getByLabel('Total price for Size M')).toHaveValue('1931.25')
    await dialog.getByLabel('Net weight').fill('10')
    await expect(dialog.getByLabel('Selling price')).toHaveValue('1287.50')

    await dialog.getByLabel('Stock for Size S').fill('3')
    await dialog.getByLabel('Stock for Size M').fill('5')

    // No Shopify push from the test (the dev store may be unreachable). The
    // switch moved out of last position — address it by its own label.
    const pushSwitch = dialog.locator('label', { hasText: 'Push to Shopify' }).getByRole('switch')
    await expect(pushSwitch).toHaveAttribute('aria-checked', 'true')
    await pushSwitch.click()
    await expect(pushSwitch).toHaveAttribute('aria-checked', 'false')
    await dialog.getByRole('button', { name: 'Save' }).click()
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

    // The heading above the table spells out the option set: "Variants · Size
    // · 2 combinations" (the standalone "Variants" label is gone).
    await expect(page.getByText(/Variants .*2 combinations/)).toBeVisible()
    const variantsTable = page.getByRole('table').filter({ hasText: `${parentSku}-S` })
    await expect(variantsTable.getByRole('cell', { name: 'Size S', exact: true })).toBeVisible()
    await expect(variantsTable.getByRole('cell', { name: 'Size M', exact: true })).toBeVisible()
    // Parent stock is the sum of the variant stocks (3 + 5).
    await expect(page.getByText('8 pcs', { exact: true }).first()).toBeVisible()
    // The detail table shows each variant's EFFECTIVE GST-inclusive price,
    // which the form now derives from the variant's OWN weight + making
    // charge: (105 + 20) × 10g × 1.03 = ₹1,287.50 for S and × 15g =
    // ₹1,931.25 for M. The redesigned table puts Price in the 5th column
    // (Variant | SKU | Barcode | Net Wt | Price | Available).
    // Filter by the row's SKU text: a nested `has:` locator rooted at the table
    // does not compose into a row-relative locator and matches no cells.
    const sRow = variantsTable.getByRole('row').filter({ hasText: `${parentSku}-S` })
    const mRow = variantsTable.getByRole('row').filter({ hasText: `${parentSku}-M` })
    await expect(sRow.getByRole('cell').nth(4)).toHaveText('₹1,287.50')
    await expect(mRow.getByRole('cell').nth(4)).toHaveText('₹1,931.25')

    // Stored shape: each variant's own price is the GST-inclusive total, the
    // delta over the parent's base rides on `priceAdjustment`, and the PARENT's
    // base price absorbed neither.
    const savedList = (await (await page.request.get('/api/v1/db/products?limit=200')).json()) as {
      data?: Array<{ id: string; name: string; sellingPrice: number }>
    }
    const savedProduct = (savedList.data ?? []).find((p) => p.name === PRODUCT_NAME)
    expect(savedProduct, 'the product must exist in the API').toBeTruthy()
    expect(Number(savedProduct!.sellingPrice)).toBe(1287.5, 'the base price must not absorb the variant prices')
    const storedVariants = (await (
      await page.request.get(`/api/v1/db/products/${savedProduct!.id}/variants`)
    ).json()) as { variants?: Array<{ title: string; sellingPrice: number; priceAdjustment: number }> }
    // The redesign names the rows after the OPTION + value ("Size S"), not the
    // bare value.
    const storedS = (storedVariants.variants ?? []).find((v) => v.title === 'Size S')
    const storedM = (storedVariants.variants ?? []).find((v) => v.title === 'Size M')
    // S is priced exactly like the base → no delta; M's GST-inclusive delta of
    // 643.75 is stored EX-GST (643.75 ÷ 1.03 = 625), which is what every
    // consumer multiplies back by 1.03.
    expect(Number(storedS?.priceAdjustment)).toBe(0)
    expect(Number(storedM?.priceAdjustment)).toBe(625)
    expect(Number(storedS?.sellingPrice)).toBe(1287.5)
    expect(Number(storedM?.sellingPrice)).toBe(1931.25)

    // ── 5. Edit round-trip keeps options, values and variant codes ───────
    // The detail page renamed "Edit Product" to a plain "Edit", and it opens
    // the classic product editor (its own dialog), not the new popup form.
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editDialog = page.getByRole('dialog')
    await expect(editDialog.getByLabel('Option 1 name')).toHaveValue('Size')
    // The editor renders the option values as chips (S × / M ×), so its
    // "Values for …" input is empty on re-open — the two combinations below
    // are what prove the values survived.
    await expect(editDialog.getByLabel('Values for Size')).toBeVisible()
    await expect(editDialog.getByText('2 variants')).toBeVisible({ timeout: 10000 })
    await expect(editDialog.getByLabel(`SKU for Size S`)).toHaveValue(new RegExp(`^${parentSku}-S$`))
    // Each variant re-opens with the price its own weight + making charge
    // produced (the editor shows that effective price in its per-row price
    // field), and the parent's selling price is still the untouched base.
    await expect(editDialog.getByLabel('Selling price')).toHaveValue('1287.5')
    await expect(editDialog.getByLabel('Additional price for Size S')).toHaveValue('1287.5')
    await expect(editDialog.getByLabel('Additional price for Size M')).toHaveValue('1931.25')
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
