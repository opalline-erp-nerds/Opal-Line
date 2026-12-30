import { expect, request, test, type Locator, type Page } from '@playwright/test'
import { ensureSilverRate } from './fixtures'

/**
 * Sales session on the current shop-sale Manual Order dialog:
 * new customer Gopikumar, a flat product and a variant, price checks,
 * invoice view/PDF, duplicate invoice, scan bill, and customer history.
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

type ApiClient = Awaited<ReturnType<typeof api>>

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

function jewelleryUnitPrice(rate: number, netWeight: number, makingCharge: number): number {
  const silver = round2(rate * netWeight)
  const making = round2(makingCharge * netWeight)
  const subtotal = round2(silver + making)
  return round2(subtotal + round2(subtotal * 0.03))
}

function shopTotals(taxable: number) {
  const gst = round2(taxable * 0.03)
  const raw = round2(taxable + gst)
  return { gst, grandTotal: Math.round(raw) }
}

function inr(value: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}

async function pickOption(scope: Locator, page: Page, triggerName: string, query: string) {
  await scope.getByRole('button', { name: triggerName }).click()
  const menu = page.getByRole('menu', { name: triggerName })
  await menu.getByRole('textbox').fill(query)
  const option = menu.getByRole('button').filter({ hasText: query })
  await expect(option.first()).toBeVisible({ timeout: 10000 })
  await option.first().click()
}

async function currentSilverRate(apiClient: ApiClient): Promise<number> {
  const res = await apiClient.get('/api/v1/silver/rate')
  expect(res.status(), await res.text()).toBe(200)
  const rate = Number(((await res.json()) as { rate?: number }).rate)
  expect(rate, 'a managed silver rate is required to price the bill').toBeGreaterThan(0)
  return rate
}

test.describe('sales session for Gopikumar', () => {
  test('manual order, invoice, scan bill, and customer history', async ({ page }) => {
    test.setTimeout(240_000)
    const stamp = Date.now()
    const customerName = `Gopikumar ${stamp}`
    const email = `gopikumar.${stamp}@example.com`
    const phone = '9876543210'
    const apiClient = await api()
    await ensureSilverRate(apiClient)
    const silverRate = await currentSilverRate(apiClient)

    const flatSku = `E2E-GK-FLAT-${stamp}`
    const flatName = `Gopi Flat Ring ${stamp}`
    const flatWeight = 8
    const flatMaking = 15
    const flatCreated = await apiClient.post('/api/v1/db/products', {
      name: flatName,
      sku: flatSku,
      category: 'Rings',
      status: 'active',
      shopifyStatus: 'not-listed',
      netWeight: flatWeight,
      makingCharge: flatMaking,
      sellingPrice: 1000,
      gst: 3,
      hsn: '71131130',
      purity: 92.5,
      stock: 20,
      createdAt: new Date().toISOString(),
    })
    expect(flatCreated.status(), `flat product: ${await flatCreated.text()}`).toBe(201)
    const flat = (await flatCreated.json()) as { id: string }

    const variantSku = `E2E-GK-VAR-${stamp}`
    const variantName = `Gopi Variant Chain ${stamp}`
    const variantWeight = 10
    const variantMaking = 20
    const variantAddOn = 100
    const variantCreated = await apiClient.post('/api/v1/db/products', {
      name: variantName,
      sku: variantSku,
      category: 'Chains',
      status: 'active',
      shopifyStatus: 'not-listed',
      netWeight: variantWeight,
      makingCharge: variantMaking,
      sellingPrice: 1000,
      gst: 3,
      hsn: '71131130',
      purity: 92.5,
      stock: 0,
      createdAt: new Date().toISOString(),
    })
    expect(variantCreated.status(), `variant product: ${await variantCreated.text()}`).toBe(201)
    const variantProduct = (await variantCreated.json()) as { id: string }
    const redSku = `${variantSku}-RED`
    const variants = await apiClient.put(`/api/v1/db/products/${variantProduct.id}/variants`, {
      options: [{ name: 'color', values: ['red', 'white'] }],
      variants: [
        { title: 'red', optionValues: ['red'], sku: redSku, priceAdjustment: variantAddOn, stock: 8 },
        { title: 'white', optionValues: ['white'], sku: `${variantSku}-WHI`, priceAdjustment: 0, stock: 4 },
      ],
    })
    expect(variants.status(), `variants: ${await variants.text()}`).toBe(200)

    const flatUnit = jewelleryUnitPrice(silverRate, flatWeight, flatMaking)
    const variantUnit = round2(jewelleryUnitPrice(silverRate, variantWeight, variantMaking) + round2(variantAddOn * 1.03))
    const flatTaxable = round2(flatUnit / 1.03)
    const variantTaxable = round2(variantUnit / 1.03)
    const taxable = round2(flatTaxable + variantTaxable)
    const expected = shopTotals(taxable)

    try {
      await page.goto('/sales/orders')
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })
      await page.getByRole('button', { name: 'Manual Order' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { name: 'Create manual order' })).toBeVisible({ timeout: 10000 })

      await dialog.getByRole('button', { name: 'Add new customer' }).click()
      await dialog.getByPlaceholder('Customer name').fill(customerName)
      await dialog.getByPlaceholder('name@example.com').fill(email)
      await dialog.getByPlaceholder('+91 …').fill(phone)
      await dialog.getByPlaceholder('Street address').fill('12 Temple Street')
      await dialog.getByPlaceholder('City').fill('Dharmapuri')
      await dialog.getByPlaceholder('State').fill('Tamil Nadu')
      await dialog.getByPlaceholder('PIN').fill('636701')
      await dialog.getByPlaceholder('Country').fill('India')

      await pickOption(dialog, page, 'Product', flatSku)
      await expect(dialog.getByText(flatName)).toBeVisible()
      const scan = dialog.getByPlaceholder('Scan QR / barcode / SKU, press Enter (re-scan adds qty)')
      await scan.fill(redSku)
      await scan.press('Enter')
      await expect(dialog.getByText(/Added /)).toBeVisible()
      await expect(dialog.getByText(`${variantName} — red`)).toBeVisible()

      await expect(dialog.locator('table tbody tr').nth(0)).toContainText(inr(flatTaxable))
      await expect(dialog.locator('table tbody tr').nth(1)).toContainText(inr(variantTaxable))
      await expect(dialog.getByText('Subtotal').locator('..')).toContainText(inr(taxable))
      await expect(dialog.getByText('CGST 1.5%').locator('..')).toContainText(inr(round2(expected.gst / 2)))
      await expect(dialog.getByText('SGST 1.5%').locator('..')).toContainText(inr(round2(expected.gst - round2(expected.gst / 2))))
      await expect(dialog.getByText('Grand total').locator('..')).toContainText(inr(expected.grandTotal))

      const sync = dialog.locator('label', { hasText: 'Sync to Shopify' }).getByRole('switch')
      if ((await sync.getAttribute('aria-checked')) === 'true') await sync.click()
      await expect(sync).toHaveAttribute('aria-checked', 'false')

      await dialog.getByRole('button', { name: 'Create & view invoice' }).click()
      await expect(dialog.getByText(`Billed to: ${customerName}`)).toBeVisible({ timeout: 30000 })
      await expect(dialog.getByText(flatName)).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Download PDF' })).toBeVisible()

      const popupPromise = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null)
      await dialog.getByRole('button', { name: 'Download PDF' }).click()
      const popup = await popupPromise
      if (popup) {
        await expect(popup.locator('body')).toContainText(customerName, { timeout: 10000 })
        await popup.close()
      } else {
        await expect(page.getByText(/Could not download the PDF|popup/i)).toHaveCount(0)
      }
      await page.keyboard.press('Escape')

      const orders = ((await (await apiClient.get('/api/v1/db/sales-orders?limit=200')).json()) as {
        data: Array<{ id: string; customer: string; invoice?: string | null; value: number; customerEmail?: string; customerPhone?: string }>
      }).data
      const order = orders.find((row) => row.customer === customerName)
      expect(order, 'the manual order must be saved').toBeTruthy()
      expect(order!.invoice, 'shop sale creates the invoice with the order').toBeTruthy()
      expect(order!.customerEmail).toBe(email)
      expect(order!.customerPhone).toBe(phone)

      const invoices = ((await (await apiClient.get('/api/v1/db/invoices/with-items?limit=200')).json()) as {
        data: Array<{ id: string; number: string; customer: string; grandTotal: number; gstAmount: number; items?: Array<{ sku?: string }> }>
      }).data.filter((row) => row.customer === customerName)
      expect(invoices).toHaveLength(1)
      const firstInvoice = invoices[0]
      expect(firstInvoice.number).toBe(order!.invoice)
      expect(Math.abs(Number(firstInvoice.gstAmount) - expected.gst)).toBeLessThanOrEqual(0.05)
      expect(Number(firstInvoice.grandTotal)).toBe(expected.grandTotal)
      expect(firstInvoice.items?.map((item) => item.sku).sort()).toEqual([flatSku, redSku].sort())

      const again = await apiClient.post(`/api/v1/db/sales-orders/${order!.id}/create-invoice`, {})
      const againBody = await again.text()
      const againJson = JSON.parse(againBody) as { invoiceNumber?: string | null; created?: boolean; error?: string }
      expect(
        again.status() >= 400 || againJson.created === false || againJson.invoiceNumber === firstInvoice.number,
        `a second invoice for the same order must be refused or reuse the existing bill: ${again.status()} ${againBody}`,
      ).toBeTruthy()

      await page.goto('/sales/orders')
      await page.getByPlaceholder('Search order ID, customer...').fill(customerName)
      const orderRow = page.locator('table tbody tr', { hasText: customerName })
      await expect(orderRow).toHaveCount(1, { timeout: 20000 })
      const createInvoiceBtn = orderRow.getByRole('button').filter({ has: page.locator('svg.lucide-file-text') })
      await expect(createInvoiceBtn).toBeDisabled()
      await createInvoiceBtn.hover({ force: true })
      await expect(page.getByText('Invoice raised')).toBeVisible({ timeout: 5000 })

      await page.goto('/sales/invoices')
      await page.getByPlaceholder('Search invoice, order, customer...').fill(customerName)
      const invoiceRow = page.locator('table tbody tr', { hasText: customerName }).first()
      await expect(invoiceRow).toBeVisible({ timeout: 20000 })
      await invoiceRow.getByRole('button').filter({ has: page.locator('svg.lucide-eye') }).click()
      const viewDialog = page.getByRole('dialog')
      await expect(viewDialog.getByText(customerName).first()).toBeVisible({ timeout: 10000 })
      await expect(viewDialog.getByText(firstInvoice.number).first()).toBeVisible()
      await page.keyboard.press('Escape')

      await page.goto('/sales/invoices')
      await page.getByRole('button', { name: /New Invoice/ }).click()
      const invoiceDialog = page.getByRole('dialog')
      await expect(invoiceDialog.getByText('New Sales Invoice')).toBeVisible({ timeout: 10000 })
      await invoiceDialog.locator('label', { hasText: 'Customer *' }).getByRole('button').click()
      await page.getByRole('textbox', { name: 'Search customers' }).fill(customerName)
      const customerHit = page.getByRole('button').filter({ hasText: customerName }).first()
      await expect(customerHit).toBeVisible({ timeout: 10000 })
      await customerHit.click()

      const invoiceScan = invoiceDialog.getByLabel('Scan SKU')
      await invoiceScan.fill(flatSku)
      await invoiceScan.press('Enter')
      await expect(invoiceDialog.getByText(`Added ${flatSku}`)).toBeVisible({ timeout: 10000 })
      await invoiceScan.fill(redSku)
      await invoiceScan.press('Enter')
      await expect(invoiceDialog.getByText(`Added ${redSku}`)).toBeVisible({ timeout: 10000 })
      await invoiceDialog.getByRole('button', { name: /Create invoice/ }).click()
      await expect(page.getByText('New Sales Invoice')).toHaveCount(0, { timeout: 20000 })
      await page.keyboard.press('Escape')

      const invoicesAfterScan = ((await (await apiClient.get('/api/v1/db/invoices/with-items?limit=200')).json()) as {
        data: Array<{ customer: string }>
      }).data.filter((row) => row.customer === customerName)
      expect(invoicesAfterScan.length, 'the scanned bill is a second invoice for the same customer').toBe(2)

      await page.goto('/sales/customers')
      await page.getByPlaceholder('Search name, email, phone...').fill(customerName)
      const customerRow = page.locator('table tbody tr', { hasText: customerName })
      await expect(customerRow).toHaveCount(1, { timeout: 20000 })
      await customerRow.getByRole('button', { name: `Customer 360 for ${customerName}` }).click()
      await expect(page).toHaveURL(/\/sales\/customers\//, { timeout: 15000 })
      await expect(page.getByText(customerName).first()).toBeVisible()
      await expect(page.getByText(firstInvoice.number).first()).toBeVisible({ timeout: 15000 })
      await page.getByRole('link', { name: firstInvoice.number }).click()
      await expect(page).toHaveURL(new RegExp(`/sales/invoices/${firstInvoice.id}`), { timeout: 15000 })
      await expect(page.getByText(customerName).first()).toBeVisible()
    } finally {
      try {
        const leftoverInvoices = ((await (await apiClient.get('/api/v1/db/invoices/with-items?limit=200')).json()) as {
          data: Array<{ id: string; customer: string }>
        }).data
        for (const inv of leftoverInvoices.filter((row) => row.customer === customerName)) {
          await apiClient.del(`/api/v1/db/invoices/${inv.id}`)
        }
        const leftoverOrders = ((await (await apiClient.get('/api/v1/db/sales-orders?limit=200')).json()) as {
          data: Array<{ id: string; customer: string }>
        }).data
        for (const row of leftoverOrders.filter((item) => item.customer === customerName)) {
          await apiClient.del(`/api/v1/db/sales-orders/${row.id}`)
        }
        const customers = ((await (await apiClient.get('/api/v1/db/customers?limit=200')).json()) as {
          data: Array<{ id: string; name: string }>
        }).data
        for (const row of customers.filter((item) => item.name === customerName)) {
          await apiClient.del(`/api/v1/db/customers/${row.id}`)
        }
      } catch {
        /* cleanup must not hide the assertion failure */
      }
      await apiClient.del(`/api/v1/db/products/${flat.id}`)
      await apiClient.del(`/api/v1/db/products/${variantProduct.id}`)
      await apiClient.dispose()
    }
  })
})
