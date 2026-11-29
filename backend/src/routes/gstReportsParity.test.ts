import test from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'

// Report parity against a scratch database: the GST report's taxable base is
// the pre-discount subtotal, the HSN CGST/SGST columns add back to the GST they
// report (odd paisa included), and reconciliation checks GST on that same base.
// Gated on DASHBOARD_TEST_DATABASE_URL like the other dashboard report suites.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()
const pad = (n: number) => String(n).padStart(2, '0')
const localNaive = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

test(
  'GST reports use the pre-discount taxable base and reconcile odd-paisa CGST/SGST',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const express = (await import('express')).default
    const { db, schema, getRawClient } = await import('../db/client')
    const { dashboardRouter } = await import('./dashboard')
    const { inArray } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `gstreport-${Date.now()}`
    const sku = `${marker}-SKU`
    const productId = `${marker}-product`
    const discountedId = `${marker}-discounted`
    const oddPaisaId = `${marker}-odd`
    const invoiceIds = [discountedId, oddPaisaId]
    const now = new Date()
    const month = now.getMonth() + 1
    const year = now.getFullYear()
    const date = localNaive(now)

    let server: Server | null = null
    try {
      const app = express()
      app.use(dashboardRouter)
      server = app.listen(0, '127.0.0.1')
      await new Promise<void>((resolve, reject) => {
        server!.once('listening', () => resolve())
        server!.once('error', reject)
      })
      const port = Number((server.address() as { port: number }).port)
      const get = async (path: string) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`)
        const text = await res.text()
        assert.equal(res.status, 200, `${path}: ${text}`)
        return JSON.parse(text) as any
      }
      const summary = async () => {
        const gst = await get(`/reports/gst?month=${month}&year=${year}`)
        const hsn = await get(`/reports/hsn?month=${month}&year=${year}`)
        const recon = await get(`/reports/gst-reconciliation?month=${month}&year=${year}`)
        return { gst, hsn, recon }
      }
      const before = await summary()

      await db!.insert(schema.products).values({
        id: productId, name: `GST Report ${marker}`, sku, category: 'Test', status: 'active', hsn: '7113', gst: 3, stock: 0,
      })
      await db!.insert(schema.salesInvoices).values([
        {
          id: discountedId, number: `${marker}-DISC`, customer: 'Report Customer', status: 'issued', date,
          subtotal: 1000, discount: 100, gst: 3, gstAmount: 30, grandTotal: 930,
        },
        {
          id: oddPaisaId, number: `${marker}-ODD`, customer: 'Report Customer', status: 'issued', date,
          subtotal: 33.67, discount: 0, gst: 3, gstAmount: 1.01, grandTotal: 34.68,
        },
      ])
      await db!.insert(schema.salesInvoiceItems).values([
        { id: `${marker}-item1`, invoiceId: discountedId, product: `GST Report ${marker}`, sku, qty: 1, amount: 1000 },
        { id: `${marker}-item2`, invoiceId: oddPaisaId, product: `GST Report ${marker}`, sku, qty: 1, amount: 33.67 },
      ])

      const after = await summary()
      const delta = (a: unknown, b: unknown) => round2(Number(a ?? 0) - Number(b ?? 0))

      // 1000 + 33.67 taxable; the ₹100 discount only reduces the grand total.
      assert.equal(delta(after.gst.summary.taxable, before.gst.summary.taxable), 1033.67)
      assert.equal(delta(after.gst.summary.outputGst, before.gst.summary.outputGst), 31.01)
      assert.equal(delta(after.gst.summary.cgst, before.gst.summary.cgst), 15.51)
      assert.equal(delta(after.gst.summary.sgst, before.gst.summary.sgst), 15.5)
      assert.equal(
        round2(delta(after.gst.summary.cgst, before.gst.summary.cgst) + delta(after.gst.summary.sgst, before.gst.summary.sgst)),
        delta(after.gst.summary.netGst, before.gst.summary.netGst),
      )

      const hsnBefore = (before.hsn as Array<Record<string, any>>).find((r) => r.hsn === '7113')
      const hsnAfter = (after.hsn as Array<Record<string, any>>).find((r) => r.hsn === '7113')
      assert.ok(hsnAfter, 'HSN 7113 row appears once an invoiced line uses it')
      // 33.67 × 3% = 1.0101 → ₹1.01, split ₹0.51 CGST + ₹0.50 SGST.
      assert.equal(delta(hsnAfter.taxableValue, hsnBefore?.taxableValue), 1033.67)
      assert.equal(delta(hsnAfter.cgst, hsnBefore?.cgst), 15.51)
      assert.equal(delta(hsnAfter.sgst, hsnBefore?.sgst), 15.5)
      assert.equal(round2(delta(hsnAfter.cgst, hsnBefore?.cgst) + delta(hsnAfter.sgst, hsnBefore?.sgst)), 31.01)
      assert.equal(delta(hsnAfter.totalTax, hsnBefore?.totalTax), 31.01)

      // Reconciliation's expected GST is ₹30 on a ₹1000 subtotal with ₹100 discount.
      const reconTaxable = (payload: any) => round2(Number(payload?.b2bTaxable ?? 0) + Number(payload?.b2cTaxable ?? 0))
      assert.equal(round2(reconTaxable(after.recon) - reconTaxable(before.recon)), 1033.67)
      assert.deepEqual(
        (after.recon.mismatches ?? []).filter((m: any) => String(m.invoiceNumber).startsWith(marker)),
        [],
        'an invoice with a discount must not be flagged as a GST mismatch',
      )
    } finally {
      await db!.delete(schema.salesInvoiceItems).where(inArray(schema.salesInvoiceItems.invoiceId, invoiceIds))
      await db!.delete(schema.salesInvoices).where(inArray(schema.salesInvoices.id, invoiceIds))
      await db!.delete(schema.products).where(inArray(schema.products.id, [productId]))
      server?.close()
      await getRawClient()?.end({ timeout: 5 })
    }
  },
)
