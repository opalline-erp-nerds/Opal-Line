import test from 'node:test'
import assert from 'node:assert/strict'

// End-to-end return semantics against the real schema: partial returns, repeat
// partial returns, full returns, over-return rejection, idempotent duplicate
// submissions and the inventory rollup. Like the dashboard scratch tests, it
// only runs when INVOICE_RETURN_TEST_DATABASE_URL points at a scratch database
// with the schema applied — never the app database. Every row carries a unique
// marker and is deleted again in a finally block.
const testUrl = process.env.INVOICE_RETURN_TEST_DATABASE_URL?.trim()

test(
  'invoice returns: quantity-aware partial/multiple/full returns, inventory and statuses',
  { skip: testUrl ? false : 'INVOICE_RETURN_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('../db/client')
    const invoiceReturn = await import('../invoiceReturn')
    const { applyStockMovement } = await import('../stock')
    const { eq, inArray } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `ret-${Date.now()}`
    const skuA = `${marker}-A`
    const skuB = `${marker}-B`
    const invoiceId = `${marker}-inv`

    // ApplyInvoiceReturn exactly the way the route does: caller locks the
    // invoice row inside the same transaction first.
    const runReturn = async (
      items: Array<{ sku: string; qty: number }> | null,
      opts: { restock?: boolean; idempotencyKey?: string } = {},
    ) => {
      return db!.transaction(async (tx) => {
        await tx.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1).for('update')
        return invoiceReturn.applyInvoiceReturn(tx, invoiceId, { items, ...opts })
      })
    }
    const productStock = async (sku: string): Promise<number> => {
      const [p] = await db!.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.sku, sku))
      return Number(p?.stock ?? 0)
    }

    try {
      await db!.insert(schema.products).values([
        { id: `${marker}-pa`, name: 'Product A', sku: skuA, category: 'Test', stock: 0 },
        { id: `${marker}-pb`, name: 'Product B', sku: skuB, category: 'Test', stock: 0 },
      ])
      // The sale itself deducted stock for 5 pieces before the sale: A×3, B×2.
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: `${marker}-INV`, customer: 'Test Customer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(), subtotal: 500, gst: 3, gstAmount: 15, grandTotal: 515,
      })
      await db!.insert(schema.salesInvoiceItems).values([
        { id: `${marker}-ia`, invoiceId, product: 'Product A', sku: skuA, qty: 3, amount: 300 },
        { id: `${marker}-ib`, invoiceId, product: 'Product B', sku: skuB, qty: 2, amount: 200 },
      ])

      // 1. Partial return: one piece of Product A only. Inventory grows by
      //    exactly 1 for A, and the invoice becomes Partially Returned.
      const first = await runReturn([{ sku: skuA, qty: 1 }])
      assert.ok(first.ok, JSON.stringify(first.ok ? {} : (first as { error?: string }).error))
      const r1 = first.ok ? first.result : null
      // A credit note reverses the customer's payable value: the ₹100 ex-GST
      // line plus its ₹3 GST — not just the old ex-GST-only amount.
      assert.equal(r1!.amount, 103)
      assert.equal(r1!.status, 'partially_returned')
      assert.deepEqual(r1!.lines.map((l) => [l.sku, l.returned, l.remaining]), [
        [skuA, 1, 2], [skuB, 0, 2],
      ])
      assert.equal(await productStock(skuA), 1)
      assert.equal(await productStock(skuB), 0)

      // 2. Over-return is rejected while quantity remains — the response
      //    carries the remaining quantity, and nothing hits inventory again.
      const over = await runReturn([{ sku: skuA, qty: 3 }])
      assert.equal(over.ok, false)
      if (!over.ok) assert.match(over.error, /sold 3, 1 already returned, 2 remaining/)
      assert.equal(await productStock(skuA), 1)

      // 3. Duplicate submissions through separate partial returns are fine
      //    only while eligible quantity remains: another single piece of A.
      const second = await runReturn([{ sku: skuA, qty: 1 }])
      assert.ok(second.ok)
      if (second.ok) {
        assert.equal(second.result.status, 'partially_returned')
        assert.deepEqual(second.result.lines.map((l) => [l.sku, l.returned, l.remaining]), [
          [skuA, 2, 1], [skuB, 0, 2],
        ])
      }
      assert.equal(await productStock(skuA), 2)

      // 4. A truly duplicate submission (same intent sent twice — save,
      //    refresh, double click) replays its original credit note via the
      //    idempotency key and never adds inventory a second time.
      const key = `${marker}-b-return`
      const bFirst = await runReturn([{ sku: skuB, qty: 2 }], { idempotencyKey: key })
      assert.ok(bFirst.ok)
      assert.equal(bFirst.ok && bFirst.result.replayed, false)
      assert.equal(await productStock(skuB), 2)
      const bRepeat = await runReturn([{ sku: skuB, qty: 2 }], { idempotencyKey: key })
      assert.ok(bRepeat.ok)
      if (bRepeat.ok) {
        assert.equal(bRepeat.result.replayed, true)
        assert.equal(bRepeat.result.creditNoteNumber, bFirst.ok ? bFirst.result.creditNoteNumber : '')
      }
      assert.equal(await productStock(skuB), 2, 'replay must not restock twice')

      // 5. Now everything returnable is gone: one more piece of A finishes
      //    the invoice (Fully Returned), and further returns are rejected.
      const last = await runReturn([{ sku: skuA, qty: 1 }])
      assert.ok(last.ok)
      if (last.ok) {
        assert.equal(last.result.status, 'fully_returned')
        assert.deepEqual(last.result.lines.map((l) => [l.sku, l.returned, l.remaining]), [
          [skuA, 3, 0], [skuB, 2, 0],
        ])
      }
      const [invAfter] = await db!.select({ status: schema.salesInvoices.status }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
      assert.equal(invAfter?.status, 'fully_returned')

      const exhausted = await runReturn([{ sku: skuA, qty: 1 }])
      assert.equal(exhausted.ok, false)
      if (!exhausted.ok) assert.match(exhausted.error, /already been returned/)
      assert.equal(await productStock(skuA), 3, 'no excess restock past the exhausted quantity')

      // 6. A later sale of Product A deducts inventory normally — it must
      //    never be conflated with the previous returns.
      await db!.transaction(async (tx) => {
        await applyStockMovement({ sku: skuA, qty: -1, type: 'sale_out', refType: 'test', tx })
      })
      assert.equal(await productStock(skuA), 2)
    } finally {
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId))
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.invoiceId, invoiceId))
      await db!.delete(schema.payments).where(eq(schema.payments.ref, `${marker}-INV`))
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.sku, skuA))
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.sku, skuB))
      await db!.delete(schema.stockLevels).where(inArray(schema.stockLevels.productId, [`${marker}-pa`, `${marker}-pb`]))
      await db!.delete(schema.products).where(inArray(schema.products.sku, [skuA, skuB]))
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
    }
  },
)

test(
  'a credit note restocks the stored variant even when its SKU was renamed or blank',
  { skip: testUrl ? false : 'INVOICE_RETURN_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    process.env.OPAL_DISABLE_SHOPIFY_PUSH = '1'

    const { db, schema } = await import('../db/client')
    const { applyInvoiceReturn } = await import('../invoiceReturn')
    const { applyStockMovement, ensureDefaultLocation, levelAt } = await import('../stock')
    const { and, eq } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultLocation()

    const marker = `invvar-${Date.now()}`
    const parentSku = `${marker}-PARENT`
    const productId = `${marker}-prod`
    const redId = `${marker}-red`
    const whiteId = `${marker}-white`
    const invoiceId = `${marker}-inv`
    const invoiceNumber = `${marker}-INV`

    try {
      await db!.insert(schema.products).values({
        id: productId, name: 'Variant Return Ring', sku: parentSku, category: 'Test', stock: 0,
      })
      await db!.insert(schema.productVariants).values([
        { id: redId, productId, title: 'Red', optionValues: ['Red'], sku: `${marker}-RED`, stock: 0 },
        { id: whiteId, productId, title: 'White', optionValues: ['White'], sku: `${marker}-WHITE`, stock: 0 },
      ])
      // Seed only the SIBLING. Returning red must not be able to land there.
      await applyStockMovement({ sku: parentSku, variantId: whiteId, qty: 4, type: 'opening' })
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: invoiceNumber, customer: 'Variant Buyer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(), subtotal: 300, gst: 3, gstAmount: 9, grandTotal: 309,
      })
      await db!.insert(schema.salesInvoiceItems).values([
        { id: `${marker}-red-line`, invoiceId, product: 'Variant Return Ring', sku: `${marker}-OLD-RED`, variantId: redId, qty: 2, amount: 200 },
        { id: `${marker}-white-line`, invoiceId, product: 'Variant Return Ring', sku: `${marker}-WHITE`, variantId: whiteId, qty: 1, amount: 100 },
      ])
      // The document still spells the old SKU; the catalogue no longer does.
      await db!.update(schema.productVariants).set({ sku: `${marker}-NEW-RED` }).where(eq(schema.productVariants.id, redId))

      const outcome = await db!.transaction(async (tx) => {
        await tx.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1).for('update')
        return applyInvoiceReturn(tx, invoiceId, { items: [{ sku: '', variantId: redId, qty: 1 }] })
      })
      assert.ok(outcome.ok, outcome.ok ? '' : String(outcome.error))
      if (!outcome.ok) return

      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT', redId), 1, 'the returned unit lands on the billed variant')
      assert.equal(await levelAt(db!, productId, 'LOC-DEFAULT', whiteId), 4, 'the sibling variant is untouched')
      const [product] = await db!.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.id, productId))
      assert.equal(Number(product?.stock), 5, 'the parent rollup grows by exactly one')

      const [movement] = await db!.select().from(schema.stockMovements)
        .where(and(
          eq(schema.stockMovements.refType, 'invoice'),
          eq(schema.stockMovements.refId, invoiceId),
          eq(schema.stockMovements.type, 'sale_return_in'),
        ))
      assert.ok(movement, 'the restock is a ledger movement')
      assert.equal(movement.variantId, redId, 'it names the returned variant, not the sibling')
      assert.equal(movement.sku, parentSku, 'a renamed/blank line SKU uses the variant parent SKU')
      assert.equal(Number(movement.qty), 1)

      // The credit note stores the canonical LINE ARRAY (sku/qty/variantId +
      // restockPlan) — never the `restock` boolean.
      const [credit] = await db!.select({ returnItems: schema.salesReturns.returnItems })
        .from(schema.salesReturns)
        .where(eq(schema.salesReturns.invoiceId, invoiceId))
        .limit(1)
      const stored = Array.isArray(credit?.returnItems) ? credit.returnItems as Array<Record<string, unknown>> : []
      assert.equal(stored.length, 1, 'return_items is the array of returned lines')
      assert.equal(stored[0]?.variantId, redId, 'the credit note remembers which variant was restocked')
      assert.equal(stored[0]?.sku, `${marker}-OLD-RED`, 'and the SKU the document billed')
      const plan = stored[0]?.restockPlan as Array<{ qty: number; locationId?: string | null }> | undefined
      assert.ok(Array.isArray(plan), 'the executed restock plan is persisted with the line')
      assert.equal(plan.reduce((a, l) => a + Number(l.qty), 0), 1, 'the plan covers exactly the returned qty')
    } finally {
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId)).catch(() => undefined)
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.invoiceId, invoiceId)).catch(() => undefined)
      await db!.delete(schema.payments).where(eq(schema.payments.invoice, invoiceNumber)).catch(() => undefined)
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.productId, productId)).catch(() => undefined)
      await db!.delete(schema.stockLevels).where(eq(schema.stockLevels.productId, productId)).catch(() => undefined)
      await db!.delete(schema.productVariants).where(eq(schema.productVariants.productId, productId)).catch(() => undefined)
      await db!.delete(schema.products).where(eq(schema.products.id, productId)).catch(() => undefined)
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).catch(() => undefined)
    }
  },
)

test(
  'a second partial return reads the persisted return_items and never double-restocks',
  { skip: testUrl ? false : 'INVOICE_RETURN_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    process.env.OPAL_DISABLE_SHOPIFY_PUSH = '1'

    const { db, schema } = await import('../db/client')
    const invoiceReturn = await import('../invoiceReturn')
    const { ensureDefaultLocation, levelAt } = await import('../stock')
    const { eq } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultLocation()

    const marker = `retsteps-${Date.now()}`
    const sku = `${marker}-A`
    const productId = `${marker}-prod`
    const invoiceId = `${marker}-inv`
    const invoiceNumber = `${marker}-INV`
    const secondLocationId = `${marker}-loc`

    // ONE sku fulfilled from TWO stores, one piece each. planReturnRestock
    // orders buckets by location id, so mirror that ordering here instead of
    // assuming which id sorts first: the first return empties the first
    // store's capacity and the second MUST continue into the second store.
    const [firstBucket, secondBucket] = ['LOC-DEFAULT', secondLocationId].sort((a, b) => a.localeCompare(b))

    const runReturn = async (qty: number) =>
      db!.transaction(async (tx) => {
        await tx.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1).for('update')
        return invoiceReturn.applyInvoiceReturn(tx, invoiceId, { items: [{ sku, qty }] })
      })
    const levels = async () => ({
      first: await levelAt(db!, productId, firstBucket),
      second: await levelAt(db!, productId, secondBucket),
    })
    const storedReturn = async (returnId: string) => {
      const [row] = await db!.select({ returnItems: schema.salesReturns.returnItems })
        .from(schema.salesReturns)
        .where(eq(schema.salesReturns.id, returnId))
      return Array.isArray(row?.returnItems) ? row.returnItems as Array<Record<string, unknown>> : null
    }

    try {
      await db!.insert(schema.inventoryLocations).values({ id: secondLocationId, name: `Second ${marker}` })
      await db!.insert(schema.products).values({ id: productId, name: 'Partial Return Product', sku, category: 'Test', stock: 0 })
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: invoiceNumber, customer: 'Partial Buyer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(), subtotal: 200, gst: 3, gstAmount: 6, grandTotal: 206,
      })
      await db!.insert(schema.salesInvoiceItems).values([
        { id: `${marker}-i1`, invoiceId, product: 'Partial Return Product', sku, qty: 1, amount: 100, locationId: firstBucket },
        { id: `${marker}-i2`, invoiceId, product: 'Partial Return Product', sku, qty: 1, amount: 100, locationId: secondBucket },
      ])

      // 1. First partial return: one piece back into the FIRST store.
      const first = await runReturn(1)
      assert.ok(first.ok, first.ok ? '' : String(first.error))
      if (!first.ok) return
      assert.equal(first.result.amount, 103, '100 ex-GST + 3 GST')
      assert.deepEqual(await levels(), { first: 1, second: 0 }, 'only the first store moves')

      // The credit note persisted the canonical LINE ARRAY — sku, qty, and the
      // executed restockPlan — never the `restock` boolean.
      const lines1 = await storedReturn(first.result.returnId)
      assert.ok(Array.isArray(lines1), 'return_items is an array, never a boolean')
      assert.equal(lines1!.length, 1, 'one stored line for this return')
      assert.equal(String(lines1![0]!.sku), sku, 'the stored line keeps its sku')
      assert.equal(Number(lines1![0]!.qty), 1, 'the stored line keeps its qty')
      const plan1 = lines1![0]!.restockPlan as Array<{ qty: number; locationId?: string | null }>
      assert.ok(Array.isArray(plan1), 'the executed restock plan is persisted')
      assert.equal(plan1.reduce((a, l) => a + Number(l.qty), 0), 1, 'the plan covers exactly the returned qty')
      assert.equal(String(plan1[0]!.locationId), firstBucket, 'and names the store it restocked')

      // 2. Over-return is rejected: the remaining-qty cap reads return_items.
      const over = await runReturn(2)
      assert.equal(over.ok, false, 'a second return cannot exceed sold − already returned')
      if (!over.ok) assert.match(over.error, /sold 2, 1 already returned, 1 remaining/)
      assert.deepEqual(await levels(), { first: 1, second: 0 }, 'a rejected return moves nothing')

      // 3. Second partial return: continues where the first left off (its plan
      //    is read back from return_items) and lands on the second store.
      const second = await runReturn(1)
      assert.ok(second.ok, second.ok ? '' : String(second.error))
      if (!second.ok) return
      const lines2 = await storedReturn(second.result.returnId)
      assert.ok(Array.isArray(lines2), 'the second credit note stores an array too')
      const plan2 = lines2![0]!.restockPlan as Array<{ qty: number; locationId?: string | null }>
      assert.equal(String(plan2[0]!.locationId), secondBucket, 'the second return continues into the next store')
      // Two returns of one piece each on a two-piece sale: stock is back to
      // exactly what was sold — never a third unit.
      assert.deepEqual(await levels(), { first: 1, second: 1 }, 'exactly the sold quantity is restocked, once')

      // 4. Nothing is left to return, and a third attempt changes nothing.
      const exhausted = await runReturn(1)
      assert.equal(exhausted.ok, false)
      if (!exhausted.ok) assert.match(exhausted.error, /already been returned/)
      assert.deepEqual(await levels(), { first: 1, second: 1 }, 'no double restock after exhaustion')
    } finally {
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId)).catch(() => undefined)
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.invoiceId, invoiceId)).catch(() => undefined)
      await db!.delete(schema.payments).where(eq(schema.payments.invoice, invoiceNumber)).catch(() => undefined)
      await db!.delete(schema.stockMovements).where(eq(schema.stockMovements.sku, sku)).catch(() => undefined)
      await db!.delete(schema.stockLevels).where(eq(schema.stockLevels.productId, productId)).catch(() => undefined)
      await db!.delete(schema.inventoryLocations).where(eq(schema.inventoryLocations.id, secondLocationId)).catch(() => undefined)
      await db!.delete(schema.products).where(eq(schema.products.id, productId)).catch(() => undefined)
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).catch(() => undefined)
    }
  },
)

test(
  'invoice returns: credit note is GST-inclusive and discounts are credited proportionally',
  { skip: testUrl ? false : 'INVOICE_RETURN_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string

    const { db, schema } = await import('../db/client')
    const invoiceReturn = await import('../invoiceReturn')
    const { eq } = await import('drizzle-orm')
    assert.ok(db, 'test database client did not initialize')

    const marker = `retgst-${Date.now()}`
    const invoiceId = `${marker}-inv`
    const sku = `${marker}-A`

    const runReturn = async (qty: number) =>
      db!.transaction(async (tx) => {
        await tx.select({ id: schema.salesInvoices.id }).from(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId)).limit(1).for('update')
        return invoiceReturn.applyInvoiceReturn(tx, invoiceId, { items: [{ sku, qty }], restock: false })
      })

    try {
      await db!.insert(schema.salesInvoices).values({
        id: invoiceId, number: `${marker}-INV`, customer: 'GST Customer', paymentStatus: 'paid',
        status: 'paid', date: new Date().toISOString(),
        subtotal: 1000, gst: 18, gstAmount: 180, discount: 100, grandTotal: 1080,
      })
      await db!.insert(schema.salesInvoiceItems).values([
        { id: `${marker}-ia`, invoiceId, product: 'Product A', sku, qty: 2, amount: 1000 },
      ])

      // Each piece is 500 ex-GST. The invoice collects 18% GST and gives a 100
      // discount after tax, so the receivable is 1080: one piece credits
      // One piece credits 500 x (1080/1000) = 540, including GST and discount adjustment.
      const first = await runReturn(1)
      assert.ok(first.ok)
      if (first.ok) assert.equal(first.result.amount, 540)

      const second = await runReturn(1)
      assert.ok(second.ok)
      if (second.ok) assert.equal(second.result.amount, 540)
    } finally {
      await db!.delete(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoiceId))
      await db!.delete(schema.salesReturns).where(eq(schema.salesReturns.invoiceId, invoiceId))
      await db!.delete(schema.payments).where(eq(schema.payments.ref, `${marker}-INV`))
      await db!.delete(schema.salesInvoices).where(eq(schema.salesInvoices.id, invoiceId))
    }
  },
)
