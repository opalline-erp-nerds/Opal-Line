import { expect, test } from '@playwright/test'
import { csrfApi } from './fixtures'

test.describe('bulk fulfilment printing and pipeline moves', () => {

test('bulk print packing slips renders one document per selected order with thumbnails', async ({ page, request }) => {
  test.setTimeout(90_000)

  const client = await csrfApi(request)
  const stamp = Date.now()
  const sku = `E2E-BULK-${stamp}`
  const productName = `E2E Bulk Print Product ${stamp}`
  const customerPrefix = `E2E Bulk Print ${stamp}`

  let productId = ''
  const orderIds: string[] = []

  try {
    const productResponse = await client.post('/api/v1/db/products', {
      name: productName,
      sku,
      category: 'Rings',
      status: 'active',
      shopifyStatus: 'not-listed',
      netWeight: 10,
      makingCharge: 20,
      sellingPrice: 1000,
      silverRate: 92.8,
      gst: 3,
      hsn: '71131130',
      purity: 92.5,
      stock: 0,
      image: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1" height="1"%3E%3C/svg%3E',
      createdAt: new Date().toISOString(),
    })

    expect(productResponse.status(), `create product fixture: ${await productResponse.text()}`).toBe(201)
    const product = await productResponse.json() as { id: string }
    productId = product.id

    for (let i = 1; i <= 2; i++) {
      const orderResponse = await client.post('/api/v1/db/sales-orders', {
        shopifyId: `#E2E-BULK-${stamp}-${i}`,
        customer: `${customerPrefix} ${i}`,
        value: 1000,
        payment: 'pending',
        fulfillment: 'unfulfilled',
        status: 'unfulfilled',
        date: new Date().toISOString(),
        items: 1,
        tags: 'e2e-bulk-fulfilment',
        lineItems: [{
          title: productName,
          sku,
          productId,
          quantity: 1,
          price: 1000,
        }],
      })

      expect(orderResponse.status(), `create order ${i}: ${await orderResponse.text()}`).toBe(201)
      const order = await orderResponse.json() as { id: string }
      orderIds.push(order.id)
    }

    await page.addInitScript(() => {
      const realOpen = window.open.bind(window)
      ;(window as unknown as {
        open: (url?: string | URL, target?: string, features?: string) => Window | null
      }).open = (() => {
        const fake = {
          closed: false,
          opener: null,
          document: {
            open: () => fake.document,
            write: (html: string) => {
              const win = window as unknown as { __printedDocs?: string[] }
              win.__printedDocs = win.__printedDocs ?? []
              win.__printedDocs.push(html)
            },
            close: () => {},
          },
          focus: () => {},
          print: () => {},
          close: () => {},
        }
        return fake as unknown as Window
      }) as typeof window.open
      void realOpen
    })

    page.on('console', (msg) => {
      if (msg.type() === 'warning' || msg.type() === 'error') {
        console.log('[BROWSER]', msg.type(), msg.text())
      }
    })

    page.on('pageerror', (error) => {
      console.log('[PAGE ERROR]', error.message)
      console.log('[PAGE ERROR STACK]', error.stack)
    })

    await page.goto('/sales/orders')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 20000 })

    const fixtureRows = page
      .locator('table tbody tr')
      .filter({ hasText: customerPrefix })

    await expect(fixtureRows).toHaveCount(2, { timeout: 20000 })

    await fixtureRows.nth(0).locator('input[type="checkbox"]').check()
    await fixtureRows.nth(1).locator('input[type="checkbox"]').check()

    await expect(page.getByText('2 selected')).toBeVisible()

    await page.getByRole('button', { name: /Print Packing Slips/i }).click()
    await page.waitForTimeout(1500)

    const printed = await page.evaluate(
      () => (window as unknown as { __printedDocs?: string[] }).__printedDocs ?? [],
    )

    expect(printed.length, 'one packing slip per selected order').toBe(2)

    for (const html of printed) {
      expect(html).toContain('PACKING SLIP')
      expect(html).toContain('Deliver To')
      expect(html).toContain('Packed By')
      expect(html).toContain(sku)
    }

    // Scope imagery to the selected orders' own line-item rows in each
    // generated slip — a logo/QR image elsewhere in the document, or an
    // unrelated imaged product in the catalogue, must not satisfy this.
    const thumbnailsBySlip = await page.evaluate(
      ({ docs, fixtureSku }) => {
        const parser = new DOMParser()
        return docs.map((html) => {
          const slip = parser.parseFromString(html, 'text/html')
          const rows = Array.from(slip.querySelectorAll('tr')).filter((tr) =>
            (tr.textContent ?? '').includes(fixtureSku),
          )
          return (
            rows.length > 0 &&
            rows.every((tr) => tr.querySelector('img[src^="data:image/svg+xml"]') !== null)
          )
        })
      },
      { docs: printed, fixtureSku: sku },
    )
    expect(thumbnailsBySlip, 'each selected order renders its product thumbnail in its own slip').toEqual([true, true])
  } finally {
    for (const id of orderIds) {
      try {
        await client.del(`/api/v1/db/sales-orders/${id}`)
      } catch {
        // Best-effort cleanup.
      }
    }

    if (productId) {
      try {
        await client.del(`/api/v1/db/products/${productId}`)
      } catch {
        // Best-effort cleanup.
      }
    }
  }
})

  test('order pipeline supports checkbox selection and bulk move toolbar', async ({ page }) => {
    test.setTimeout(90_000)
    await page.goto('/sales/pipeline')
    await expect(page.getByRole('heading', { name: 'Order Pipeline' })).toBeVisible({ timeout: 20000 })

    // The pipeline renders one card per order — nothing to select on a
    // freshly bootstrapped database (installed desktop app, CI).
    if ((await page.locator('input[type="checkbox"]').count()) === 0) {
      test.skip(true, 'no orders in the pipeline (fresh install)')
      return
    }

    const card = page.locator('input[type="checkbox"]').first()
    await card.check({ timeout: 20000 })

    // Bulk toolbar appears with a move button per stage (exact names — the
    // column headers also render "Select all <stage> orders" buttons).
    await expect(page.getByText('1 selected')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Confirmed', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Processing', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Fulfilled', exact: true })).toBeVisible()

    // Clearing keeps everything intact without moving anything.
    await page.getByRole('button', { name: 'Clear' }).click()
    await expect(page.getByText('1 selected')).toHaveCount(0)
  })
})
