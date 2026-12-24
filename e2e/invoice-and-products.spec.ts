import { expect, request, test } from '@playwright/test'
import { ensureSilverRate } from './fixtures'

/**
 * Authenticated, CSRF-carrying API client for building fixtures.
 *
 * The bare `request` fixture does not pick up the config's storageState, and
 * every state-changing route requires the double-submit CSRF header, so both
 * have to be set up by hand (same pattern as security.spec.ts).
 */
async function api() {
  const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:47195'
  const ctx = await request.newContext({ baseURL, storageState: 'e2e/.auth/state.json' })
  const { csrfToken } = (await (await ctx.get('/api/v1/csrf-token')).json()) as { csrfToken: string }
  const headers = { 'x-csrf-token': csrfToken }
  return {
    get: (path: string) => ctx.get(path),
    post: (path: string, data: unknown) => ctx.post(path, { headers, data }),
    put: (path: string, data: unknown) => ctx.put(path, { headers, data }),
    del: (path: string) => ctx.delete(path, { headers }),
    dispose: () => ctx.dispose(),
  }
}

test.describe('products default sort (newest first)', () => {
  test('first product row is the most recently added', async ({ page }) => {
    await page.goto('/inventory/products')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

    const rows = page.locator('table tbody tr')
    await expect(rows.first()).toBeVisible({ timeout: 20000 })
    const count = await rows.count()
    test.skip(count < 2, 'not enough products in this database to compare ordering')

    // Read the top product name (the name cell holds the product link; a
    // leading checkbox column may precede it, so target the link, not td#1).
    const firstName = (await rows.first().locator('a').first().innerText()).trim()
    expect(firstName.length, 'first row must show a product name').toBeGreaterThan(0)
    test.info().annotations.push({ type: 'note', description: `top product: ${firstName}` })

    // Assert newest-day-first on the rows the table ACTUALLY renders. The
    // page sorts client-side (the API returns name-order), so read the
    // rendered row hrefs for the real order, then map each product id back to
    // its createdAt. created_at is a date column (no time-of-day) and product
    // ids are random UUIDs, so products added the same day cannot be ordered
    // relative to each other — they tie and keep the API's name-ordered
    // sequence. The guarantee is: parsed days are non-increasing down the
    // rendered list.
    const { rendered, createdAtById } = await page.evaluate(async () => {
      const links = Array.from(document.querySelectorAll('table tbody tr a[href*="/inventory/products/"]'))
      const rendered = links
        .map((a) => (a.getAttribute('href') ?? '').split('/').pop() ?? '')
        .filter(Boolean)
      const res = await fetch('/api/v1/db/products?limit=200', { credentials: 'include' })
      const json = await res.json()
      const rows: Array<{ id: string; createdAt?: string }> = json.data ?? json
      const createdAtById = Object.fromEntries(rows.map((r) => [r.id, r.createdAt ?? '']))
      return { rendered, createdAtById }
    })
    test.skip(rendered.length < 2, 'not enough rendered product rows to verify ordering')
    const ordered = rendered.map((id) => createdAtById[id]).filter((c) => Number.isFinite(Date.parse(c)))
    test.skip(ordered.length < 2, 'not enough createdAt values to verify ordering')
    for (let i = 1; i < ordered.length; i++) {
      const cur = Date.parse(ordered[i])
      const prev = Date.parse(ordered[i - 1])
      expect(cur, `rendered row ${i} (${ordered[i]}) must not be newer than row ${i - 1} (${ordered[i - 1]})`).toBeLessThanOrEqual(prev)
    }
  })
})

test.describe('sales invoice cancel & reissue', () => {
  test('row action menu offers Cancel & reissue with a confirm step', async ({ page }) => {
    await page.goto('/sales/invoices')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

    // Wait for the table body to settle, then count only rows that carry the
    // action: DataTable renders a loading row and — on an empty database — a
    // one-cell placeholder row, so a bare row count is never 0 and this guard
    // used to hang waiting for a button the placeholder never renders. The
    // union below matches both post-load states (real rows, empty message),
    // never the loading row, so it cannot skip while data is still in flight.
    const rows = page.locator('table tbody tr', { has: page.getByRole('button', { name: /More actions for/i }) })
    const emptyState = page.getByText('No invoices match your filters')
    await expect(rows.or(emptyState).first()).toBeVisible({ timeout: 20000 })
    if ((await rows.count()) === 0) {
      test.skip(true, 'no sales invoices in this database (fresh install)')
      return
    }

    // Open the first row's action menu.
    await rows.first().getByRole('button', { name: /More actions for/i }).click()

    // The reissue action must be offered alongside the existing Cancel.
    const reissueItem = page.getByRole('menuitem', { name: /Cancel & reissue/i })
    await expect(reissueItem).toBeVisible({ timeout: 5000 })

    // Clicking it must open a confirm dialog describing the stock/loyalty
    // reversal, and must NOT mutate until confirmed.
    await reissueItem.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    await expect(dialog.getByText(/Cancel and reissue/i)).toBeVisible()

    // Back out via Cancel — no destructive call should fire.
    await dialog.getByRole('button', { name: /^Cancel$/ }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 5000 })
  })
})

test.describe('purchase invoice cancel & recreate', () => {
  test('view dialog offers Cancel & Recreate with a confirm step', async ({ page }) => {
    await page.goto('/purchase/invoices')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

    // Settle the body before deciding: an empty DataTable renders a one-cell
    // placeholder row ("No purchase invoices found"), so the bare row count
    // this guard used to do was 1 — never 0 — the skip never fired and the
    // test hung on an Eye button the placeholder doesn't have. That is how it
    // failed against the installed desktop app, whose database has no purchase
    // invoices. Count rows carrying the Eye action, and wait for either
    // post-load state so a slow fetch is never mistaken for an empty table.
    const rows = page.locator('table tbody tr', { has: page.locator('button:has(svg.lucide-eye)') })
    const emptyState = page.getByText('No purchase invoices found')
    await expect(rows.or(emptyState).first()).toBeVisible({ timeout: 20000 })
    if ((await rows.count()) === 0) {
      test.skip(true, 'no purchase invoices in this database (fresh install)')
      return
    }

    // Open the first row's details (the Eye button is named by its tooltip).
    await rows.first().locator('button:has(svg.lucide-eye)').first().click()

    const view = page.getByRole('dialog')
    await expect(view).toBeVisible({ timeout: 10000 })

    const recreate = view.getByRole('button', { name: /Cancel & Recreate/i })
    await expect(recreate).toBeVisible({ timeout: 5000 })

    // Clicking opens a confirm dialog; backing out must not mutate anything.
    await recreate.click()
    const confirm = page.getByRole('dialog').last()
    await expect(confirm.getByText(/Cancel and recreate/i)).toBeVisible({ timeout: 5000 })
    await confirm.getByRole('button', { name: /^Cancel$/ }).click()
  })
})

// These three exercise the full mutation path against the live backend. Each
// builds its own fixture over the authenticated API so the test owns every row
// it touches and can clean up after itself — no dependence on seed data and no
// risk of re-running against the same primary key.
test.describe('invoice mutations round-trip', () => {
  test.describe.configure({ mode: 'default' })
  test.setTimeout(90_000)

  test('purchase invoice is recreated with a new number and the same lines', async ({ page }) => {
    // The invoice number's ONLY digits must be the run number (`…-001`) so the
    // recreate's bump regex latches onto it and produces `…-002`. A timestamp
    // inside the number would donate the trailing digits instead, forcing the
    // backend onto its date-suffix fallback. Uniqueness comes from the sku.
    const uniq = Date.now()
    const number = `E2E-PI-REC-${uniq.toString(36)}-001`
    const line = { product: 'E2E Recreate Ring', sku: `E2E-PI-REC-${uniq}`, qty: 2, weight: 3.5, rate: 90, tax: 0 }

    const apiClient = await api()
    const created = await apiClient.post('/api/v1/db/purchase-invoices', {
      number, supplier: 'E2E Supplier', items: [line], status: 'pending',
    })
    expect(created.status(), `create fixture: ${await created.text()}`).toBe(201)
    const original = await created.json()
    try {
      await page.goto('/purchase/invoices')
      const row = page.locator('table tbody tr', { hasText: number })
      await expect(row).toHaveCount(1, { timeout: 20000 })
      await row.first().locator('button:has(svg.lucide-eye)').first().click()
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10000 })

      await page.getByRole('dialog').getByRole('button', { name: /Cancel & Recreate/i }).click()
      await page.getByRole('dialog').last().getByRole('button', { name: /Cancel & recreate/i }).click()

      // The old number leaves the table and a successor carrying the same lines
      // appears: the run number is bumped, so the new invoice is never the old
      // one relabelled.
      await expect(page.locator('table tbody tr', { hasText: number })).toHaveCount(0, { timeout: 20000 })
      const successor = number.replace(/\d+$/, (d) => String(Number(d) + 1).padStart(d.length, '0'))
      await expect(page.locator('table tbody tr', { hasText: successor })).toHaveCount(1, { timeout: 20000 })

      const items = await apiClient.get(`/api/v1/db/purchase-invoices/${original.id}/with-items`)
      expect(items.status(), 'recreated invoice must be queryable').toBe(404)
      const list = await (await apiClient.get('/api/v1/db/purchase-invoices?limit=200')).json()
      const survivor = (list.data as Array<{ number: string; id: string }>).find((r) => r.number === successor)
      expect(survivor, 'successor invoice must exist in the API').toBeTruthy()
      const recreated = await (await apiClient.get(`/api/v1/db/purchase-invoices/${survivor!.id}/with-items`)).json()
      const recreatedLines = (recreated.items ?? recreated.lines ?? []) as Array<{ sku: string; qty: number }>
      expect(recreatedLines.map((l) => l.sku)).toEqual([line.sku])
      expect(recreatedLines[0].qty).toBe(line.qty)
    } finally {
      const list = await (await apiClient.get('/api/v1/db/purchase-invoices?limit=200')).json()
      const doomed = (list.data as Array<{ number: string; id: string }>).filter((r) => r.number.startsWith('E2E-PI-REC-'))
      for (const r of doomed) await apiClient.del(`/api/v1/db/purchase-invoices/${r.id}`)
      await apiClient.dispose()
    }
  })

  test('product created through the dialog appears and deletes cleanly', async ({ page }) => {
    const stamp = Date.now()
    const name = `E2E Product ${stamp}`
    // The form mints the SKU itself (there is no manual SKU input any more),
    // so it is captured from the read-only SKU chip once a category is chosen.
    let sku = ''

    const apiClient = await api()
    try {
      await page.goto('/inventory/products')
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

      // Add → the create dialog opens; fill the two required fields only.
      await page.getByRole('button', { name: /^Add$/ }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 10000 })
      await dialog.getByPlaceholder('e.g. Silver Classic Ring').fill(name)
      // The category picks the pricing group AND the product grouping that
      // determines the auto-generated SKU prefix. The redesign replaced the old
      // Category + "Select a collection…" pair with one Category select whose
      // options are the catalogue categories (value is the stable category id).
      // There is no manual SKU field any more — the form mints the SKU as soon
      // as a category is chosen, so the test reads it back from the read-only
      // SKU chip instead of typing one.
      await dialog.getByLabel('Category', { exact: true }).selectOption('CAT-RNG')
      // Wait for a REAL SKU: the chip shows `—` before a category is chosen and
      // `…` while `getNextSku` is in flight, so only an other token counts.
      const skuChip = dialog.getByText(/^SKU: /)
      await expect(skuChip).not.toHaveText(/^SKU: (?:—|\.\.\.|…)$/, { timeout: 10000 })
      const sku = (await skuChip.innerText()).replace(/^SKU:\s*/, '').trim()
      expect(sku, 'the form must mint a SKU once a grouping is chosen').not.toBe('—')
      // Net weight drives the auto-computed selling price (a valid silver rate
      // is mandatory). Both fields carry an aria-label in the redesign, so they
      // no longer need the structural wrapper-div workaround.
      await dialog.getByLabel('Net weight').fill('5')
      await dialog.getByLabel('Silver rate').fill('90')
      await dialog.getByRole('button', { name: 'Save' }).click()

      // The new product must land in the table (dialog closes on save).
      const row = page.locator('table tbody tr', { hasText: sku })
      await expect(row).toHaveCount(1, { timeout: 20000 })

      // And it must be a real row the API knows about.
      const list = await (await apiClient.get('/api/v1/db/products?limit=200')).json()
      const saved = (list.data as Array<{ id: string; sku: string; name: string }>).find((r) => r.sku === sku)
      expect(saved, 'created product must exist in the API').toBeTruthy()
      expect(saved!.name).toBe(name)

      // Delete it for good, then prove it left both the API and the table.
      const deleted = await apiClient.del(`/api/v1/db/products/${saved!.id}`)
      expect(deleted.status(), `delete product: ${await deleted.text()}`).toBe(200)
      const after = await (await apiClient.get('/api/v1/db/products?limit=200')).json()
      expect(
        (after.data as Array<{ sku: string }>).some((r) => r.sku === sku),
        'deleted product must be gone from the API',
      ).toBe(false)
      await page.reload()
      await expect(page.locator('table tbody tr', { hasText: sku })).toHaveCount(0, { timeout: 20000 })
    } finally {
      // Belt and braces: if the assertion above failed mid-flight, still remove
      // the fixture. The SKU is minted by the form, so key the sweep on the
      // fixture's product NAME (its prefix is fixed by this test).
      const list = await (await apiClient.get('/api/v1/db/products?limit=200')).json()
      const doomed = (list.data as Array<{ id: string; name: string }>).filter(
        (r) => typeof r.name === 'string' && r.name.startsWith('E2E Product'),
      )
      for (const r of doomed) await apiClient.del(`/api/v1/db/products/${r.id}`)
      await apiClient.dispose()
    }
  })

  test('sales invoice cancel & reissue raises a fresh invoice for the order', async ({ page }) => {
    const stamp = Date.now()
    const apiClient = await api()
    // Raising an invoice needs a managed silver rate (see ensureSilverRate).
    await ensureSilverRate(apiClient)
    const orderResp = await apiClient.post('/api/v1/db/sales-orders', {
      shopifyId: `#E2E-REINV-${stamp}`,
      customer: 'E2E Reissue Customer',
      value: 200,
      payment: 'pending',
      status: 'unfulfilled',
      date: new Date().toISOString(),
      items: 1,
      lineItems: [{ title: 'E2E Reissue Ring', sku: `E2E-REINV-${stamp}`, quantity: 1, price: 200 }],
    })
    expect(orderResp.status(), `create order fixture: ${await orderResp.text()}`).toBe(201)
    const order = await orderResp.json()
    try {
      const invoiced = await apiClient.post(`/api/v1/db/sales-orders/${order.id}/create-invoice`, {})
      expect(invoiced.status(), `raise invoice: ${await invoiced.text()}`).toBe(200)
      const first = (await invoiced.json()).invoiceNumber as string
      expect(first, 'order must be linked to an invoice').toBeTruthy()

      await page.goto('/sales/invoices')
      const row = page.locator('table tbody tr', { hasText: first })
      await expect(row).toHaveCount(1, { timeout: 20000 })
      await row.first().getByRole('button', { name: /More actions for/i }).click()
      await page.getByRole('menuitem', { name: /Cancel & reissue/i }).click()
      await page.getByRole('dialog').last().getByRole('button', { name: /Cancel & reissue/i }).click()

      // The linked invoice number must change, and the old one must be gone
      // while the replacement is present — a cancel-and-reissue, not a void.
      await expect(page.locator('table tbody tr', { hasText: first })).toHaveCount(0, { timeout: 20000 })
      const orderAfter = await (await apiClient.get(`/api/v1/db/sales-orders/${order.id}`)).json()
      expect(orderAfter.invoice, 'order must point at the reissued invoice').toBeTruthy()
      expect(orderAfter.invoice).not.toBe(first)
      await expect(page.locator('table tbody tr', { hasText: orderAfter.invoice })).toHaveCount(1, { timeout: 20000 })
      // The list endpoint keys on the row id, so resolve the number we hold to
      // its id before reading it back.
      const invList = await (await apiClient.get('/api/v1/db/invoices?limit=200')).json()
      const replacementRow = (invList.data as Array<{ id: string; number: string }>).find(
        (r) => r.number === orderAfter.invoice,
      )
      expect(replacementRow, 'reissued invoice must exist in the API').toBeTruthy()
      const replacement = await apiClient.get(`/api/v1/db/invoices/${replacementRow!.id}`)
      expect(replacement.status(), 'reissued invoice must be queryable').toBe(200)
    } finally {
      await apiClient.del(`/api/v1/db/sales-orders/${order.id}`)
      await apiClient.dispose()
    }
  })

  test('sales invoice delete removes it for good', async ({ page }) => {
    const stamp = Date.now()
    const apiClient = await api()
    // Raising the invoice that gets deleted needs a managed silver rate.
    await ensureSilverRate(apiClient)
    const orderResp = await apiClient.post('/api/v1/db/sales-orders', {
      shopifyId: `#E2E-DEL-${stamp}`,
      customer: 'E2E Delete Customer',
      value: 150,
      payment: 'pending',
      status: 'unfulfilled',
      date: new Date().toISOString(),
      items: 1,
      lineItems: [{ title: 'E2E Delete Ring', sku: `E2E-DEL-${stamp}`, quantity: 1, price: 150 }],
    })
    expect(orderResp.status(), `create order fixture: ${await orderResp.text()}`).toBe(201)
    const order = await orderResp.json()
    try {
      const invoiced = await apiClient.post(`/api/v1/db/sales-orders/${order.id}/create-invoice`, {})
      expect(invoiced.status(), `raise invoice: ${await invoiced.text()}`).toBe(200)
      const number = (await invoiced.json()).invoiceNumber as string
      expect(number).toBeTruthy()

      await page.goto('/sales/invoices')
      const row = page.locator('table tbody tr', { hasText: number })
      await expect(row).toHaveCount(1, { timeout: 20000 })
      await row.first().getByRole('button', { name: /More actions for/i }).click()
      await page.getByRole('menuitem', { name: /Delete invoice/i }).click()
      await page.getByRole('dialog').last().getByRole('button', { name: /^Delete$/ }).click()

      await expect(page.locator('table tbody tr', { hasText: number })).toHaveCount(0, { timeout: 20000 })
      const goneList = await (await apiClient.get('/api/v1/db/invoices?limit=200')).json()
      expect(
        (goneList.data as Array<{ number: string }>).some((r) => r.number === number),
        'deleted invoice must be gone from the API',
      ).toBe(false)
    } finally {
      await apiClient.del(`/api/v1/db/sales-orders/${order.id}`)
      await apiClient.dispose()
    }
  })

  test('New Invoice opens a dialog on the page (no redirect) and saves a manual invoice', async ({ page }) => {
    const stamp = Date.now()
    const customer = `E2E Manual Cust ${stamp}`
    const itemName = `E2E Manual Ring ${stamp}`
    const variantProductName = `E2E Manual Variant ${stamp}`
    const variantSku = `E2E-MIV-${stamp}`
    const redSku = `${variantSku}-RED`

    const apiClient = await api()
    // The dialog refuses to bill without a managed silver rate — seed one so
    // the flow is exercised on a fresh install too.
    await ensureSilverRate(apiClient)
    // A Piece Rate product (₹2,000/pc) with a durable ₹200 add-on on its red
    // variant. NEW fixtures send priceAdjustment; sellingPrice is effective.
    const variantCreated = await apiClient.post('/api/v1/db/products', {
      name: variantProductName,
      sku: variantSku,
      category: 'Silver Jewels',
      status: 'active',
      shopifyStatus: 'not-listed',
      pieceRateProduct: true,
      fixedPieceRate: 2000,
      sellingPrice: 2000,
      netWeight: 200,
      makingCharge: 20,
      gst: 3,
      hsn: '71131130',
      purity: 92.5,
      grossWeight: 0,
      stoneWeight: 0,
      supplier: '',
      silverRate: 0,
      stock: 0,
      createdAt: new Date().toISOString(),
    })
    expect(variantCreated.status(), `variant fixture: ${await variantCreated.text()}`).toBe(201)
    const variantProduct = (await variantCreated.json()) as { id: string }
    const variantRows = await apiClient.put(`/api/v1/db/products/${variantProduct.id}/variants`, {
      options: [{ name: 'color', values: ['red', 'white'] }],
      variants: [
        { title: 'red', optionValues: ['red'], sku: redSku, sellingPrice: 2206, priceAdjustment: 200, stock: 4 },
        { title: 'white', optionValues: ['white'], sku: `${variantSku}-WHI`, sellingPrice: 2000, priceAdjustment: 0, stock: 2 },
      ],
    })
    expect(variantRows.status(), `variant fixture rows: ${await variantRows.text()}`).toBe(200)
    try {
      await page.goto('/sales/invoices')
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

      // The requirement: New Invoice must open a dialog IN PLACE. It used to
      // bounce the user to the sales-order page to raise one from an order.
      await page.getByRole('button', { name: /New Invoice/ }).click()
      await expect(page).toHaveURL(/\/sales\/invoices/, { timeout: 5000 })

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 10000 })
      await expect(dialog.getByText('New Sales Invoice')).toBeVisible()

      // The customer field sits inside a <label>, and a wrapping label
      // overrides a button's accessible name — so address the picker trigger
      // through the label, then type the walk-in name (every keystroke also
      // writes it into the form) and close the menu with Escape.
      await dialog.locator('label', { hasText: 'Customer *' }).getByRole('button').click()
      // Radix portals the picker's menu to <body>, so its search box lives
      // OUTSIDE the dialog element — address it from the page scope.
      await page.getByRole('textbox', { name: 'Search customers' }).fill(customer)
      await page.keyboard.press('Escape')

      // First line, typed by hand (no SKU): stock is left alone without one.
      // Columns: Product / SKU · HUID · Qty · Discount · Stock · Net wt / pc ·
      // Rate / gm (locked to the managed silver rate, no input) · Making / gm ·
      // Amount · actions. The amount line = weight × (rate + making), so
      // driving making/gram alone guarantees a positive total whatever the
      // environment's silver rate.
      //
      // Address the two inputs by their aria-labels, never by td position:
      // PR #208 inserted HUID/Discount/Stock ahead of Net wt / pc and made
      // td.nth(4) the input-less Stock cell. `getByLabel` pins the real
      // column whatever is added next.
      const line = dialog.locator('table tbody tr').first()
      await line.getByPlaceholder('Search name or SKU…').fill(itemName)
      await line.getByLabel(/^Net weight per piece for line/).fill('10') // net wt / pc (gm)
      await line.getByLabel(/^Making charge for line/).fill('90') // making / gm (₹)

      // Variant line: the picker must carry the durable ₹200 ex-GST add-on
      // into the preview. Fixed ₹2,000 stays GST-inclusive (backed out at 3%)
      // and the add-on is added directly, so the taxable line amount is
      // ₹2,141.75 and the header's 3% GST is charged on top.
      await dialog.getByRole('button', { name: 'Add line' }).click()
      const variantLine = dialog.locator('table tbody tr').nth(1)
      await variantLine.getByPlaceholder('Search name or SKU…').fill(redSku)
      const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // The picker's result list is rendered inside the ACTIVE row's cell, and
      // the shared query also renders it under the first line — scope the hit
      // to this row so the parent-product button cannot collide with it.
      const variantHit = variantLine.getByRole('button', {
        name: new RegExp(`${escapeRegExp(variantProductName)} - red \\(${escapeRegExp(redSku)}\\)`),
      })
      await expect(variantHit, 'the variant must be its own selectable row').toBeVisible({ timeout: 10000 })
      await variantHit.click()
      await expect(variantLine.getByText('+₹200 ex-GST add-on')).toBeVisible()
      await expect(variantLine.locator('td[title*="fixed piece rate"]')).toHaveAttribute(
        'title',
        '1 × (₹2000 ÷ 1.03 + ₹200 add-on) (fixed piece rate)',
      )
      await expect(variantLine.locator('td[title*="fixed piece rate"]')).toHaveText('₹2,141.75')

      // Capture the POST body so the add-on can be checked in the payload as
      // well as in the stored sales_invoice_items row.
      const postedItems: Array<Record<string, unknown>> = []
      page.on('request', (req) => {
        if (req.method() !== 'POST' || !req.url().includes('/api/v1/db/invoices')) return
        try {
          const body = req.postDataJSON() as { items?: Array<Record<string, unknown>> }
          if (Array.isArray(body.items)) postedItems.push(...body.items)
        } catch { /* non-JSON request — ignore */ }
      })

      await dialog.getByRole('button', { name: /Create invoice/ }).click()

      // The create dialog closes rather than navigating away.
      await expect(page.getByText('New Sales Invoice')).toHaveCount(0, { timeout: 20000 })
      await expect(page).toHaveURL(/\/sales\/invoices/)

      // A read-only preview of the new invoice opens on top; dismiss it.
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 5000 })

      // It persisted: the API knows the number minted for this customer…
      const list = await (await apiClient.get('/api/v1/db/invoices?limit=200')).json()
      const saved = (list.data as Array<{ id: string; number: string; customer: string; grandTotal: number }>).find(
        (r) => r.customer === customer,
      )
      expect(saved, 'manually created invoice must exist in the API').toBeTruthy()
      expect(saved!.grandTotal, 'totals are computed from the line').toBeGreaterThan(0)

      // The variant's add-on reaches the POST body and the stored line.
      const postedVariant = postedItems.find((it) => it.sku === redSku)
      expect(postedVariant, 'the picked variant line must be in the POST body').toBeTruthy()
      expect(Number(postedVariant!.priceAdjustment)).toBe(200)
      const withItems = (await (await apiClient.get('/api/v1/db/invoices/with-items?limit=200')).json()) as {
        data: Array<{ id: string; customer: string; items?: Array<Record<string, unknown>> }>
      }
      const stored = withItems.data.find((r) => r.customer === customer)
      expect(stored, 'invoice with items must exist in the API').toBeTruthy()
      const storedVariant = (stored!.items ?? []).find((it) => it.sku === redSku) as
        | { priceAdjustment?: number; amount?: number }
        | undefined
      expect(Number(storedVariant?.priceAdjustment)).toBe(200, 'sales_invoice_items.price_adjustment must persist')
      expect(Number(storedVariant?.amount)).toBe(2141.75, '₹2,000 ÷ 1.03 + ₹200 ex-GST')
      // Comparing against the hand-typed line's stored amount proves the grand
      // total carries the add-on exactly once (hand line + ₹2,141.75, then 3%).
      const storedHand = (stored!.items ?? []).find((it) => it.product === itemName) as
        | { amount?: number }
        | undefined
      const round2 = (v: number) => Math.round(v * 100) / 100
      const expectedGrand = round2(round2(Number(storedHand?.amount) + 2141.75) * 1.03)
      expect(Number(saved!.grandTotal)).toBe(expectedGrand, 'the add-on is billed exactly once')

      // …and the table renders it.
      await expect(page.locator('table tbody tr', { hasText: saved!.number })).toHaveCount(1, { timeout: 20000 })
    } finally {
      // Cleanup must never mask the real assertion: skip quietly if the list
      // call itself failed (e.g. the session died mid-test).
      try {
        const list = await (await apiClient.get('/api/v1/db/invoices?limit=200')).json()
        const doomed = ((list.data ?? []) as Array<{ id: string; customer: string }>).filter(
          (r) => r.customer === customer,
        )
        for (const r of doomed) await apiClient.del(`/api/v1/db/invoices/${r.id}`)
      } catch { /* nothing to clean up */ }
      try {
        await apiClient.del(`/api/v1/db/products/${variantProduct.id}`)
      } catch { /* nothing to clean up */ }
      await apiClient.dispose()
    }
  })

  test('Sales Orders no longer offers manual invoicing from the header or row menu', async ({ page }) => {
    const stamp = Date.now()
    const customer = `E2E Order Cust ${stamp}`

    const apiClient = await api()
    // Fixture: one order, so the row menu can be opened and inspected.
    const orderResp = await apiClient.post('/api/v1/db/sales-orders', {
      shopifyId: `#E2E-MANINV-${stamp}`,
      customer,
      value: 100,
      payment: 'pending',
      status: 'unfulfilled',
      date: new Date().toISOString(),
      items: 1,
      lineItems: [{ title: 'E2E Manual Source', sku: `E2E-MANINV-${stamp}`, quantity: 1, price: 100 }],
    })
    expect(orderResp.status(), `create order fixture: ${await orderResp.text()}`).toBe(201)
    const order = (await orderResp.json()) as { id: string }

    try {
      await page.goto('/sales/orders')
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

      // The manual-invoice entry points were removed from this page: no
      // header "New Invoice" button…
      await expect(page.getByRole('button', { name: 'New Invoice' })).toHaveCount(0)
      // …and the order workflow itself is otherwise intact — Manual Order
      // still creates orders, and invoicing an order (row action / view
      // dialog) plus manual invoicing on Sales Invoices still exist.
      await expect(page.getByRole('button', { name: 'Manual Order' })).toBeVisible({ timeout: 10000 })

      const row = page.locator('table tbody tr', { hasText: customer })
      await expect(row).toHaveCount(1, { timeout: 20000 })
      // The trigger is a bare icon button with no accessible name.
      await row.first().locator('button:has(svg.lucide-more-horizontal)').click()
      // No "New invoice for this customer" menu item either.
      await expect(page.getByRole('menuitem', { name: /New invoice for this customer/ })).toHaveCount(0)
      await page.keyboard.press('Escape')
    } finally {
      try {
        const list = await (await apiClient.get('/api/v1/db/invoices?limit=200')).json()
        const doomed = ((list.data ?? []) as Array<{ id: string; customer: string }>).filter(
          (r) => r.customer === customer,
        )
        for (const r of doomed) await apiClient.del(`/api/v1/db/invoices/${r.id}`)
        await apiClient.del(`/api/v1/db/sales-orders/${order.id}`)
      } catch { /* nothing to clean up */ }
      await apiClient.dispose()
    }
  })
})
