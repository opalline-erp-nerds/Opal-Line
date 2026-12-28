/**
 * Concurrency-safe barcode minting and exact barcode lookup.
 *
 * Two rules keep barcodes safe under concurrency:
 *   1. generation runs inside the caller's transaction under a global advisory
 *      lock, so two simultaneous creates/variant saves cannot pick the same
 *      code;
 *   2. the partial unique indexes on products.barcode and
 *      product_variants.barcode are the final backstop — even a path that
 *      skipped the lock cannot commit a duplicate.
 *
 * Codes are checked against BOTH tables: a barcode identifies exactly one
 * sellable row, product or variant.
 */
import { sql } from 'drizzle-orm'
import { schema as s } from '../db/client'
import { newBarcode } from './barcode'

const MAX_ATTEMPTS = 20

async function barcodeTaken(tx: any, code: string, taken?: Set<string>): Promise<boolean> {
  if (taken?.has(code.toUpperCase())) return true
  const [product] = await tx
    .select({ id: s.products.id })
    .from(s.products)
    .where(sql`upper(${s.products.barcode}) = upper(${code})`)
    .limit(1)
  if (product) return true
  const [variant] = await tx
    .select({ id: s.productVariants.id })
    .from(s.productVariants)
    .where(sql`upper(${s.productVariants.barcode}) = upper(${code})`)
    .limit(1)
  return Boolean(variant)
}

/**
 * Mint a barcode that is not used by any product or variant. `tx` is any
 * drizzle transaction/db handle. The advisory lock serialises generation, so
 * two racers cannot pick the same candidate and fail on the unique index.
 */
export async function generateUniqueBarcode(tx: any, taken?: Iterable<string>): Promise<string> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('barcode:gen'))`)
  const reserved = taken ? new Set([...taken].map((v) => String(v ?? '').trim().toUpperCase()).filter(Boolean)) : undefined
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const candidate = newBarcode()
    if (await barcodeTaken(tx, candidate, reserved)) continue
    // Reserve inside this transaction so a second call in the same transaction
    // cannot pick it again.
    reserved?.add(candidate.toUpperCase())
    return candidate
  }
  throw new Error('Could not generate a unique barcode — please try again')
}

/**
 * True when `code` is already assigned to a product or variant. `exclude`
 * lets an edit ignore the row being edited.
 */
export async function barcodeInUse(
  tx: any,
  code: string,
  exclude: { productId?: string; variantId?: string } = {},
): Promise<boolean> {
  const value = String(code ?? '').trim()
  if (!value) return false
  const [product] = await tx
    .select({ id: s.products.id })
    .from(s.products)
    .where(sql`upper(${s.products.barcode}) = upper(${value})`)
    .limit(2)
  if (product && product.id !== exclude.productId) return true
  const [variant] = await tx
    .select({ id: s.productVariants.id })
    .from(s.productVariants)
    .where(sql`upper(${s.productVariants.barcode}) = upper(${value})`)
    .limit(2)
  return Boolean(variant && variant.id !== exclude.variantId)
}

/** Exact barcode match against products (case-insensitive), up to 2 rows. */
export async function findProductsByBarcode(
  db: any,
  code: string,
): Promise<
  Array<{
    id: string
    name: string
    sku: string
    barcode: string | null
    stock: number | null
    category: string | null
    status: string | null
  }>
> {
  return db
    .select({
      id: s.products.id,
      name: s.products.name,
      sku: s.products.sku,
      barcode: s.products.barcode,
      stock: s.products.stock,
      category: s.products.category,
      status: s.products.status,
    })
    .from(s.products)
    .where(sql`upper(${s.products.barcode}) = upper(${code})`)
    .limit(2)
}

/** Exact barcode match against variants (case-insensitive), up to 2 rows. */
export async function findVariantsByBarcode(
  db: any,
  code: string,
): Promise<
  Array<{
    id: string
    productId: string
    title: string
    sku: string
    barcode: string | null
    stock: number | null
    sellingPrice: number | null
  }>
> {
  return db
    .select({
      id: s.productVariants.id,
      productId: s.productVariants.productId,
      title: s.productVariants.title,
      sku: s.productVariants.sku,
      barcode: s.productVariants.barcode,
      stock: s.productVariants.stock,
      sellingPrice: s.productVariants.sellingPrice,
    })
    .from(s.productVariants)
    .where(sql`upper(${s.productVariants.barcode}) = upper(${code})`)
    .limit(2)
}
