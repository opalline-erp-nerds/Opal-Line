import { expect, request, test, type Locator, type Page } from '@playwright/test'
import { ensureSilverRate } from './fixtures'

/**
 * Sales Orders — quantity → weight calculation, persistence through save and
 * re-edit, and the Edit Customer Details modal (scenario list from the
 * Sales Orders enhancement spec).
 *
 * Grounded in the real UI/API mechanics:
 * - The product/customer pickers are SearchableSelect menus whose options are
 *   plain buttons inside a Radix `menu` — the menu's accessible name is the
 *   closed trigger's text ("Select product" / "Select customer"), and its
 *   search box filters on the option label or keyword (the product's SKU).
 * - Each order line's weight is created through the API with a known
 *   weight-per-piece so every assertion below is exact.
 * - Locally saved orders get an ERP-native `MO-…` reference (no `#` prefix),
 *   so their edit dialog offers plain "Save Changes" (no Shopify push).
 *
 * Grams round to 3 dp everywhere (mirrors roundWeight in SalesOrders.tsx and
 * the backend's milligram rounding).
 */
const g = (n: number) => String(Math.round(n * 1000) / 1000)

/** The one weight-per-piece value every fixture product carries. */
const WEIGHT_PER_PIECE = 10

/**
 * Authenticated, CSRF-carrying API client for fixtures/cleanup
 * (same pattern as invoice-and-products.spec.ts).
 */
async function api() {
  const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:47195'
  const ctx = await request.newContext({ baseURL, storageState: 'e2e/.auth/state.json' })
  const { csrfToken } = (await (await ctx.get('/api/v1/csrf-token')).json()) as { csrfToken: string }
  const headers = { 'x-csrf-token': csrfToken }
  return {
    get: (path: string) => ctx.get(path),
    post: (path: string, data: unknown) => ctx.post(path, { headers, data }),
    del: (path: string) => ctx.delete(path, { headers }),
    dispose: () => ctx.dispose(),
  }
}

type ApiClient = Awaited<ReturnType<typeof api>>

/**
 * Pin the store the order is rung up at.
 *
 * The shop-sale dialog (the redesign's new Manual Order surface) defaults to
 * whatever the locations list returns FIRST (ordered by name), while a fixture
 * product's opening stock is always counted into the DEFAULT store — on any
 * database with a second store the default deduction then lands where the
 * fixture holds nothing and the save is refused. Selecting the default store
 * explicitly keeps the save path independent of how many stores exist and what
 * they are called.
 *
 * The picker is only rendered when the account has MORE THAN ONE location, and
 * it is an unlabelled native <select> (the old dialog's `Rung up at` label is
 * gone), so it is found by the location option it carries and skipped when a
 * single-store install has nothing to choose.
 */
async function pinDefaultStore(dialog: Locator, page: Page, apiClient: ApiClient) {
  const locs = (await (await apiClient.get('/api/v1/db/inventory/locations?limit=200')).json()) as {
    data: Array<{ id: string; name: string }>
  }
  const store = locs.data.find((l) => l.id === 'LOC-DEFAULT') ?? locs.data[0]
  if (!store) return
  const selects = dialog.locator('select')
  for (let i = 0; i < (await selects.count()); i++) {
    const option = selects.nth(i).locator(`option[value="${store.id}"]`)
    // The options render once the page's location fetch lands — wait for the
    // one we want rather than racing it.
    if ((await option.count()) > 0) {
      await expect(option).toHaveCount(1, { timeout: 15000 })
      await selects.nth(i).selectOption(store.id)
      return
    }
  }
}

/** Create a catalogue product with a configured weight and plenty of stock. */
async function createWeightedProduct(apiClient: ApiClient, stamp: number) {
  const sku = `E2E-WT-${stamp}`
  const resp = await apiClient.post('/api/v1/db/products', {
    name: `E2E Weighted Ring ${stamp}`,
    sku,
    category: 'Rings',
    status: 'active',
    netWeight: WEIGHT_PER_PIECE,
    makingCharge: 20,
    sellingPrice: 1000,
    stock: 100, // → an 'opening' ledger movement rolls the parent stock up to 100
  })
  expect(resp.status(), `product fixture: ${await resp.text()}`).toBe(201)
  const row = (await resp.json()) as { id: string; sku: string }
  return { id: row.id, sku: row.sku, netWeight: WEIGHT_PER_PIECE }
}

/** Open a SearchableSelect and choose the option the query filters down to. */
async function pickOption(dialog: Locator, page: Page, triggerName: string, query: string) {
  await dialog.getByRole('button', { name: triggerName }).click()
  // A DropdownMenuContent is role="menu"; its options are plain buttons and
  // the search box is its single textbox.
  const menu = page.getByRole('menu', { name: triggerName })
  await menu.getByRole('textbox').fill(query)
  // fill() resolves in the few-millisecond window before React re-renders the
  // filtered list — awaiting the matching option first makes the pick race-free.
  const option = menu.getByRole('button').filter({ hasText: query })
  await expect(option).toHaveCount(1)
  await option.click()
}

/**
 * Open the Manual Order surface and prove it is the redesign's shop-sale
 * dialog, fully rendered.
 *
 * The redesign replaced the old "Customer Details / Product Details / Weight
 * & Pricing" section headings with a titled dialog whose body is a customer
 * block (CUSTOMER) plus a line-items table whose column headers carry the same
 * information: Product | Qty | Wt/pc | Total g | Making/g | HUID | Amount.
 * Asserting those headers keeps the original check — the dialog opened AND its
 * three areas are on screen — against the new markup.
 */
async function openManualOrder(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Manual Order' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: /create manual order/i })).toBeVisible({ timeout: 10000 })
  // Two labels read "Customer" (the section heading and the field label).
  await expect(dialog.getByText('Customer', { exact: true }).first()).toBeVisible()
  for (const header of ['Product', 'Qty', 'Wt/pc', 'Total g']) {
    await expect(dialog.getByRole('columnheader', { name: header, exact: true })).toBeVisible()
  }
  return dialog
}

/** The single line-item row: Qty | Wt/pc | Total g | Making/g as spinbuttons. */
function lineRow(dialog: Locator, index = 0) {
  return dialog.locator('table tbody tr').nth(index)
}

function lineFields(dialog: Locator, index = 0) {
  const spins = lineRow(dialog, index).getByRole('spinbutton')
  return {
    /** Quantity — column 1. */
    qty: spins.nth(0),
    /** Weight per piece (g) — column 2. */
    wpp: spins.nth(1),
    /** Total weight (g) — column 3. */
    total: spins.nth(2),
    /** Making charge per gram — column 4. */
    making: spins.nth(3),
  }
}

test.describe('sales order weight & customer editing', () => {
  test('quantity changes recalculate total weight; manual weight holds until qty/weight per piece changes', async ({ page }) => {
    test.setTimeout(90_000)
    const stamp = Date.now()
    const apiClient = await api()
    const product = await createWeightedProduct(apiClient, stamp)

    try {
      await page.goto('/sales/orders')
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

      const dialog = await openManualOrder(page)

      // Weight per piece must come from the product record, never a constant.
      // The redesign moved product picking into the line row itself: the row's
      // own "Product" trigger replaces the old dialog's "Select product" button.
      await pickOption(dialog, page, 'Product', product.sku)

      const { qty, wpp, total } = lineFields(dialog)
      await expect(qty).toHaveValue('1')
      // 1 × 10 g = 10 g — the spec's example table:
      await expect(wpp).toHaveValue(g(product.netWeight))
      await expect(total).toHaveValue(g(product.netWeight))

      // Quantity up → total weight up (5 × 10 = 50 g).
      await qty.fill('5')
      await expect(total).toHaveValue(g(product.netWeight * 5))
      // Quantity down → total weight down (2 × 10 = 20 g).
      await qty.fill('2')
      await expect(total).toHaveValue(g(product.netWeight * 2))

      // Manual total-weight edit is kept…
      await total.fill('77.7')
      await expect(total).toHaveValue('77.7')
      // …until the weight per piece changes (the documented rule re-applies
      // Total = Qty × Weight Per Piece).
      await wpp.fill('25')
      await expect(total).toHaveValue('50')
      // …and a quantity change recalculates too (5 × 25 = 125 g).
      await qty.fill('5')
      await expect(total).toHaveValue('125')

      // The dialog prices the line and shows a running total before saving.
      // The old "Total weight: 125 g" section footer is gone in the redesign;
      // the surviving pre-save totals panel is what proves the calculated
      // amount is on screen, and the row's own Amount cell proves this line
      // priced out from the 125 g just entered.
      await expect(dialog.getByText('Grand total')).toBeVisible()
      const amountCell = lineRow(dialog).getByRole('cell').nth(6)
      await expect(amountCell).not.toHaveText('₹0.00')

      // Cancel closes the dialog directly — the "Discard changes?" prompt is
      // reserved for Esc, × and click-outside (see AppDialog.shouldConfirmDiscard).
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 10000 })
    } finally {
      await apiClient.del(`/api/v1/db/products/${product.id}`)
      await apiClient.dispose()
    }
  })

  test('edited customer details and weight persist through save and re-edit', async ({ page }) => {
    test.setTimeout(180_000)
    const stamp = Date.now()
    const custName = `E2E Wt Cust ${stamp}`
    const editedEmail = `edited.${stamp}@example.com`
    const editedPhone = '+91 98765 43210'
    const apiClient = await api()
    // Saving an order needs a managed silver rate (see ensureSilverRate).
    await ensureSilverRate(apiClient)

    // Fixture: a customer to edit (must be updated in place — no duplicates).
    const custResp = await apiClient.post('/api/v1/db/customers', {
      name: custName,
      email: `wt.${stamp}@example.com`,
      phone: '9000000000',
      city: 'Pune',
      province: 'MH',
      status: 'active',
      joined: '2026-01-01',
    })
    expect(custResp.status(), `customer fixture: ${await custResp.text()}`).toBe(201)
    const customer = (await custResp.json()) as { id: string }
    const product = await createWeightedProduct(apiClient, stamp)

    try {
      await page.goto('/sales/orders')
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })
      const dialog = await openManualOrder(page)

      // The fixture's stock sits in the DEFAULT store — see pinDefaultStore.
      await pinDefaultStore(dialog, page, apiClient)

      // Pick the fixture customer. The redesign edits their details INLINE in
      // this dialog — the old "Edit Customer Details" modal now lives on the
      // ORDER EDIT dialog (exercised further down) — so the details load
      // straight into the form here.
      await pickOption(dialog, page, 'Select customer', custName)
      await expect(dialog.getByPlaceholder('name@example.com')).toHaveValue(`wt.${stamp}@example.com`)
      await expect(dialog.getByPlaceholder('+91 …')).toHaveValue('9000000000')

      // The address is what this sale edits; the identity (email + phone) is
      // deliberately left as the customer's own so the save still MATCHES this
      // customer instead of inserting a second row for the same name.
      await dialog.getByPlaceholder('Street address').fill('101 Marine Drive')
      await dialog.getByPlaceholder('City').fill('Mumbai')
      await dialog.getByPlaceholder('PIN').fill('400001')

      // Product + quantity: total weight = qty × the product's weight per piece.
      await pickOption(dialog, page, 'Product', product.sku)

      const { qty, wpp, total } = lineFields(dialog)
      await expect(wpp).toHaveValue(g(product.netWeight))
      await qty.fill('2')
      await expect(total).toHaveValue(g(2 * product.netWeight))

      // Save locally — no Shopify store is configured in e2e. The dialog has
      // two switches (this one and "Ship to same address"), so address the
      // "Sync to Shopify" one by its label; it starts off.
      const syncSwitch = dialog.locator('label', { hasText: 'Sync to Shopify' }).getByRole('switch')
      await expect(syncSwitch).toHaveCount(1)
      await expect(syncSwitch).toHaveAttribute('aria-checked', 'false')
      await dialog.getByRole('button', { name: 'Create order' }).click()
      // Success closes the dialog outright (the old "Order created
      // successfully" + "Done" screen is gone — the shop-sale flow returns to
      // the order list with the new row in it).
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 30000 })

      // Persisted: weight snapshot + the address entered on the order.
      const findOrder = async () => {
        const orders = ((await (await apiClient.get('/api/v1/db/sales-orders?limit=200')).json()) as {
          data: Array<Record<string, any>>
        }).data
        return orders.find((o) => o.customer === custName && !o.isBooking)
      }
      const created = await findOrder()
      expect(created, 'the manual order must exist in the API').toBeTruthy()
      expect(created!.lineItems[0].netWeight).toBe(product.netWeight)
      expect(created!.lineItems[0].weight).toBe(Number(g(2 * product.netWeight)))
      // Identity untouched → the save matched the EXISTING customer (the
      // backend keys shop sales on email/phone, never on the name), and the
      // address edits landed on the order.
      expect(created!.customerEmail).toBe(`wt.${stamp}@example.com`)
      expect(created!.customerPhone).toBe('9000000000')
      expect(created!.billingAddress?.address1).toBe('101 Marine Drive')
      expect(created!.billingAddress?.city).toBe('Mumbai')
      expect(created!.billingAddress?.zip).toBe('400001')

      // The existing customer record was updated in place — no duplicate.
      const custs = ((await (await apiClient.get('/api/v1/db/customers?limit=200')).json()) as {
        data: Array<{ id: string; name: string; email: string; phone: string; city: string }>
      }).data
      const sameName = custs.filter((c) => c.name === custName)
      expect(sameName, 'creating the order must not duplicate the customer').toHaveLength(1)
      expect(sameName[0].id).toBe(customer.id)

      // Re-edit: quantity 5 → total weight 5 × weight per piece, then persist.
      // The order list's row action opens the ORDER EDIT dialog, which still
      // carries the labelled fields the create dialog no longer has.
      const row = page.locator('table tbody tr', { hasText: custName })
      await expect(row).toHaveCount(1, { timeout: 20000 })
      await row.first().getByRole('button', { name: /Edit order/ }).click()
      const editDialog = page.getByRole('dialog')
      await expect(editDialog.getByText(/Edit Order/)).toBeVisible({ timeout: 10000 })
      await expect(editDialog.getByLabel('Qty for line 1')).toHaveValue('2')
      await expect(editDialog.getByLabel(/Total weight for line 1/)).toHaveValue(g(2 * product.netWeight))

      await editDialog.getByLabel('Qty for line 1').fill('5')
      await expect(editDialog.getByLabel(/Total weight for line 1/)).toHaveValue(g(5 * product.netWeight))

      // ── Customer edit persistence ───────────────────────────────────────
      // The editor modal lives on this dialog (the create dialog dropped it).
      await editDialog.getByRole('button', { name: /Edit Customer Details/ }).click()
      const modal = page.getByRole('dialog').last()
      await expect(modal.getByText('Edit Customer Details')).toBeVisible({ timeout: 10000 })

      // Validation: a malformed email is rejected before anything saves.
      await modal.getByLabel('Email').fill('not-an-email')
      await modal.getByRole('button', { name: 'Save Changes' }).click()
      await expect(modal.getByText('Enter a valid email address')).toBeVisible()

      await modal.getByLabel('Email').fill(editedEmail)
      await modal.getByLabel('Phone').fill(editedPhone)
      await modal.getByPlaceholder('City').fill('Mumbai')

      // Wait on the actual save response, not on the dialog count: the customer
      // editor is a portalled sibling dialog, so a click inside it can dismiss
      // the parent order dialog while this PATCH is still in flight.
      const customerPatch = page.waitForResponse(
        (r) => r.url().endsWith(`/api/v1/db/customers/${customer.id}`) && r.request().method() === 'PATCH',
      )
      await modal.getByRole('button', { name: 'Save Changes' }).click()
      const patchResponse = await customerPatch
      const patchBody = await patchResponse.text()
      expect(patchResponse.status(), `customer save: ${patchBody}`).toBe(200)
      const savedCustomer = JSON.parse(patchBody) as { phone: string; email: string; city: string }
      expect(savedCustomer.phone).toBe(editedPhone)
      expect(savedCustomer.email).toBe(editedEmail)
      expect(savedCustomer.city).toBe('Mumbai')
      await expect(page.getByRole('dialog')).toHaveCount(1, { timeout: 10000 }) // modal closed
      await expect(page.getByRole('dialog').first().getByText('Customer Details', { exact: true })).toBeVisible()

      // The existing customer record was updated — no duplicate created.
      const custs2 = ((await (await apiClient.get('/api/v1/db/customers?limit=200')).json()) as {
        data: Array<{ id: string; name: string; email: string; phone: string; city: string }>
      }).data
      const sameName2 = custs2.filter((c) => c.name === custName)
      expect(sameName2, 'editing must not create a duplicate customer').toHaveLength(1)
      expect(sameName2[0].id).toBe(customer.id)
      expect(sameName2[0].phone).toBe(editedPhone)
      expect(sameName2[0].email).toBe(editedEmail)
      expect(sameName2[0].city).toBe('Mumbai')

      // The editor wrote its result back into the order form (its state is
      // seeded from, and then written back to, the form's own email/phone/
      // address fields — see saveCustomerDetails). The form itself only shows
      // an email input for a NEW customer, so the confirmation toast is the
      // visible proof here; the values themselves are asserted on the saved
      // order below.
      await expect(page.getByText('Customer details updated')).toBeVisible({ timeout: 10000 })

      await editDialog.getByRole('button', { name: 'Save Changes' }).click()
      await expect(page.getByText('Order updated successfully')).toBeVisible({ timeout: 30000 })
      await editDialog.getByRole('button', { name: 'Done' }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 10000 })

      const updated = await findOrder()
      expect(updated!.lineItems[0].weight).toBe(Number(g(5 * product.netWeight)))
      expect(updated!.lineItems[0].netWeight).toBe(product.netWeight)
      // The customer editor's values reached the ORDER, not just the customer
      // row — this is the persistence the test is named for.
      expect(updated!.customerEmail).toBe(editedEmail)
      expect(updated!.customerPhone).toBe(editedPhone)
      expect(updated!.billingAddress?.city).toBe('Mumbai')
      expect(Number(updated!.value)).toBeGreaterThan(0)
    } finally {
      // Cleanup must never mask the real assertion.
      try {
        // The shop-sale flow raises an invoice WITH every order, so retire the
        // invoices first (deleting them restores the stock they took), then the
        // orders, then the customer row.
        const invoices = ((await (await apiClient.get('/api/v1/db/invoices?limit=200')).json()) as {
          data: Array<{ id: string; customer: string }>
        }).data
        for (const inv of invoices.filter((x) => x.customer === custName)) {
          await apiClient.del(`/api/v1/db/invoices/${inv.id}`)
        }
        const orders = ((await (await apiClient.get('/api/v1/db/sales-orders?limit=200')).json()) as {
          data: Array<{ id: string; customer: string }>
        }).data
        for (const o of orders.filter((x) => x.customer === custName)) {
          await apiClient.del(`/api/v1/db/sales-orders/${o.id}`)
        }
        await apiClient.del(`/api/v1/db/customers/${customer.id}`)
      } catch { /* nothing to clean up */ }
      // The fixture product goes last (deleting it also retires its stock), so
      // no stock adjustment is needed after the sale.
      await apiClient.del(`/api/v1/db/products/${product.id}`)
      await apiClient.dispose()
    }
  })
})
