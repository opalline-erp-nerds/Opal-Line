import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ImagePlus, Loader2, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { CreatableSelect } from '@/components/ui/creatable-select'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { AppDialog } from '@/components/ui/app-dialog'
import { toast } from '@/components/ui/confirm'
import { dbApi, shopifyApi, uploadsApi } from '@/lib/api'
import { hasRealOptions, variantAddOn } from '@/lib/productVariants'
import { formatLocationLabel, rowLocationLabel } from '@/lib/locations'
import {
  CATEGORY_PREFIX,
  combineOptions,
  findDuplicateProduct,
  generateSku,
  generateVariantSku,
  type DuplicateMatch,
  type ProductCodeSettings,
} from '@/lib/productCodes'
import type { Product, ProductCategory, ProductOption, ProductSetup, Supplier } from '@/types'
import { cn, safeImageUrl } from '@/lib/utils'
import { SupplierPicker } from '@/components/ui/supplier-picker'

const API_ORIGIN = (import.meta.env.VITE_API_BASE ?? '').replace(/\/api\/v1$/, '') || ''

export interface ProductDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: 'add' | 'edit'
  product?: Product | null
  onSaved: (product: Product, pushed: boolean) => void
  /** Already-loaded catalogue (Products page) — avoids a full re-fetch on open. */
  products?: Product[]
  /** Opens the duplicate panel's "Edit existing product" target. */
  onEditProduct?: (product: Product) => void
  /** Add-mode seed: pre-fills the form from this product (Duplicate action). */
  duplicateOf?: Product | null
}

interface ProductForm {
  name: string
  description: string
  sku: string
  huid: string
  category: string
  collection: string
  /** Stable collection id (collections.id); '' when nothing is linked yet. */
  collectionId: string
  /** Stable category id (product_categories.id); '' for free-text categories. */
  categoryId: string
  purity: string
  supplier: string
  stoneWeight: string
  netWeight: string
  makingCharge: string
  gst: string
  silverRate: string
  sellingPrice: string
  /** Piece-rate pricing: a fixed price per piece instead of the silver formula. */
  pieceRateProduct: boolean
  fixedPieceRate: string
  compareAtPrice: string
  mrp: string
  stock: string
  reorderLevel: string
  vendor: string
  productType: string
  tags: string
  image: string
  images: string[]
  trackInventory: boolean
  chargeOnTax: boolean
  pushToShopify: boolean
  hsn: string
  grossWeight: string
  costPrice: string
  recordStatus: 'active' | 'inactive'
  localLanguage: string
  shortName: string
  subCategory: string
  modelNo: string
  cess: string
  adlCs: string
  purchaseBy: 'mrp' | 'cost'
  mrpMargin: string
  salesMargin: string
  whMargin: string
  whRate: string
  rateValidation: boolean
  multiPrice: boolean
  fixedMargin: boolean
  batchExpiry: boolean
  looseItem: boolean
  pDepend: string
  weighScale: boolean
  unitType: 'small' | 'big' | 'middle'
  bigUnit: string
  middleUnit: string
  smallUnit: string
  conversion: string
  floor: string
  bin: string
  shelf: string
  height: string
  width: string
  length: string
  billType: string
  outOfStock: boolean
  topDeals: boolean
  agentCom: string
  decimalReq: string
  tagNumber: boolean
  points: string
  ptsReq: boolean
}

/**
 * The two top-level categories that determine how a product is priced.
 * 'Silver Jewels' → silver-rate pricing; 'Other Product' → fixed price.
 * They are never mixed with the product groupings (Rings, Chains, …): those
 * are Collection options and are filtered by the category chosen here.
 */
export const TOP_LEVEL_CATEGORIES = ['Silver Jewels', 'Other Product'] as const

/** The Section picker lists exactly these two rows — nothing else. */
const CATEGORY_SELECT_OPTIONS = TOP_LEVEL_CATEGORIES.map((value) => ({
  value,
  label: value === 'Other Product' ? 'Other Products' : value,
}))

/** Stable ids of the two seeded pricing collections (their names can change). */
const SILVER_COLLECTION_ID = 'COL-SILVER-JEWELS'
const OTHER_COLLECTION_ID = 'COL-OTHER-PRODUCTS'

const DEFAULT_CATEGORY = 'Silver jewels'

const EMPTY_FORM: ProductForm = {
  name: '',
  description: '',
  sku: '',
  huid: '',
  // Silver Jewels is the business default; the SKU still stays empty until a
  // collection (the product grouping it is minted from) is chosen.
  category: 'Silver Jewels',
  collection: '',
  collectionId: '',
  categoryId: '',
  purity: '92.5',
  supplier: '',
  stoneWeight: '',
  netWeight: '',
  makingCharge: '20',
  gst: '3',
  silverRate: '',
  sellingPrice: '',
  pieceRateProduct: false,
  fixedPieceRate: '',
  compareAtPrice: '',
  mrp: '',
  stock: '',
  reorderLevel: '5',
  vendor: '',
  productType: '',
  tags: '',
  image: '',
  images: [],
  trackInventory: true,
  chargeOnTax: true,
  pushToShopify: true,
  hsn: '71131130',
  grossWeight: '',
  costPrice: '',
  recordStatus: 'active',
  localLanguage: '',
  shortName: '',
  subCategory: '',
  modelNo: '',
  cess: '',
  adlCs: '',
  purchaseBy: 'mrp',
  mrpMargin: '',
  salesMargin: '',
  whMargin: '',
  whRate: '',
  rateValidation: true,
  multiPrice: false,
  fixedMargin: false,
  batchExpiry: false,
  looseItem: false,
  pDepend: 'STANDARD',
  weighScale: false,
  unitType: 'small',
  bigUnit: '',
  middleUnit: '',
  smallUnit: 'PCS',
  conversion: '',
  floor: '',
  bin: '',
  shelf: '',
  height: '',
  width: '',
  length: '',
  billType: 'P',
  outOfStock: false,
  topDeals: false,
  agentCom: '',
  decimalReq: '3',
  tagNumber: false,
  points: '',
  ptsReq: false,
}

function fromProduct(p: Product): ProductForm {
  const setup: Partial<ProductSetup> = p.setup ?? {}
  const text = (value: string | number | null | undefined) => (value == null ? '' : String(value))
  return {
    name: p.name ?? '',
    description: p.description ?? '',
    sku: p.sku ?? '',
    huid: p.huid ?? '',
    category: p.category ?? DEFAULT_CATEGORY,
    collection: p.collection ?? '',
    collectionId: p.collectionId ?? '',
    categoryId: p.categoryId ?? '',
    purity: p.purity != null ? String(p.purity) : '92.5',
    supplier: p.supplier ?? '',
    stoneWeight: p.stoneWeight != null ? String(p.stoneWeight) : '',
    netWeight: p.netWeight != null ? String(p.netWeight) : '',
    makingCharge: p.makingCharge != null ? String(p.makingCharge) : '20',
    gst: p.gst != null ? String(p.gst) : '3',
    silverRate: p.silverRate != null ? String(p.silverRate) : '',
    sellingPrice: p.sellingPrice != null ? String(p.sellingPrice) : '',
    pieceRateProduct: p.pieceRateProduct ?? false,
    // 0 (or a cleared value) reads as "not set" so the input starts empty.
    fixedPieceRate: p.fixedPieceRate != null && p.fixedPieceRate > 0 ? String(p.fixedPieceRate) : '',
    compareAtPrice: p.compareAtPrice != null ? String(p.compareAtPrice) : '',
    mrp: setup.mrp != null ? String(setup.mrp) : (p.compareAtPrice != null ? String(p.compareAtPrice) : ''),
    stock: p.stock != null ? String(p.stock) : '',
    reorderLevel: p.reorderLevel != null ? String(p.reorderLevel) : '5',
    vendor: setup.brandName || p.vendor || '',
    productType: p.productType ?? '',
    tags: p.tags ?? '',
    image: p.image ?? '',
    images: Array.isArray(p.images) ? p.images : [],
    trackInventory: p.trackInventory ?? true,
    chargeOnTax: p.chargeOnTax ?? true,
    pushToShopify: false,
    hsn: p.hsn ?? '71131130',
    grossWeight: p.grossWeight != null ? String(p.grossWeight) : '',
    costPrice: p.costPrice != null ? String(p.costPrice) : '',
    recordStatus: p.status === 'inactive' ? 'inactive' : 'active',
    localLanguage: setup.localLanguage ?? '',
    shortName: setup.shortName ?? '',
    subCategory: setup.subCategory ?? '',
    modelNo: setup.modelNo ?? '',
    cess: text(setup.cess),
    adlCs: text(setup.additionalCessAmount),
    purchaseBy: setup.purchaseBy ?? 'mrp',
    mrpMargin: text(setup.mrpMargin),
    salesMargin: text(setup.salesMargin),
    whMargin: text(setup.wholesaleMargin),
    whRate: text(setup.wholesaleRate),
    rateValidation: setup.rateValidation ?? true,
    multiPrice: setup.multiPrice ?? false,
    fixedMargin: setup.fixedMargin ?? false,
    batchExpiry: setup.batchExpiry ?? false,
    looseItem: setup.looseItem ?? false,
    pDepend: setup.pDependType || 'STANDARD',
    weighScale: setup.weighScaleIntegration ?? false,
    unitType: setup.unitType ?? 'small',
    bigUnit: setup.bigUnit ?? '',
    middleUnit: setup.middleUnit ?? '',
    smallUnit: setup.smallUnit || 'PCS',
    conversion: text(setup.conversionBig),
    floor: setup.floor ?? '',
    bin: setup.bin ?? '',
    shelf: setup.shelf ?? '',
    height: text(setup.height),
    width: text(setup.width),
    length: text(setup.length),
    billType: setup.billType || 'P',
    outOfStock: setup.outOfStock ?? false,
    topDeals: setup.topDeals ?? false,
    agentCom: text(setup.agentCommission),
    decimalReq: text(setup.decimalRequired ?? 3) || '3',
    tagNumber: setup.tagNumber ?? false,
    points: text(setup.points),
    ptsReq: setup.pointsRequired ?? false,
  }
}

function computePrice(form: ProductForm): number {
  const rate = parseFloat(form.silverRate)
  const making = parseFloat(form.makingCharge)
  const net = parseFloat(form.netWeight)
  const gst = parseFloat(form.gst)
  if (![rate, making, net, gst].every(Number.isFinite) || net <= 0 || rate <= 0) return NaN
  return Math.round((rate + making) * net * (1 + gst / 100) * 100) / 100
}

const setupNumber = (value: string): number | null => {
  const text = value.trim()
  if (!text) return null
  const n = Number(text)
  return Number.isFinite(n) ? n : null
}

function buildSetup(form: ProductForm, base: Partial<ProductSetup> | null): ProductSetup {
  const hidden = base ?? {}
  const decimal = Number(form.decimalReq)
  return {
    localLanguage: form.localLanguage.trim(),
    shortName: form.shortName.trim(),
    pDependType: form.pDepend.trim() || 'STANDARD',
    // Not shown in the dialog: keep what the full-page form stored.
    subCategory: form.subCategory.trim(),
    brandName: form.vendor.trim() || hidden.brandName || '',
    modelNo: form.modelNo.trim(),
    cess: setupNumber(form.cess),
    additionalCessAmount: setupNumber(form.adlCs),
    purchaseBy: form.purchaseBy,
    mrpMargin: setupNumber(form.mrpMargin),
    mrp: setupNumber(form.mrp),
    salesMargin: setupNumber(form.salesMargin),
    wholesaleMargin: setupNumber(form.whMargin),
    wholesaleRate: setupNumber(form.whRate),
    rateValidation: form.rateValidation,
    multiPrice: form.multiPrice,
    fixedMargin: form.fixedMargin,
    batchExpiry: form.batchExpiry,
    looseItem: form.looseItem,
    weighScaleIntegration: form.weighScale,
    unitType: form.unitType,
    bigUnit: form.bigUnit.trim(),
    middleUnit: form.middleUnit.trim(),
    smallUnit: form.smallUnit.trim(),
    conversionBig: setupNumber(form.conversion),
    conversionMiddle: hidden.conversionMiddle ?? null,
    floor: form.floor.trim(),
    bin: form.bin.trim(),
    storageSection: hidden.storageSection ?? '',
    shelf: form.shelf.trim(),
    height: setupNumber(form.height),
    width: setupNumber(form.width),
    length: setupNumber(form.length),
    billType: form.billType.trim() || 'P',
    stockStatus: form.recordStatus === 'inactive' ? 'INACTIVE' : 'REGULAR',
    ecommEnabled: hidden.ecommEnabled ?? false,
    decimalRequired: Number.isInteger(decimal) && decimal >= 0 && decimal <= 6 ? decimal : 3,
    tagNumber: form.tagNumber,
    outOfStock: form.outOfStock,
    topDeals: form.topDeals,
    agentCommission: setupNumber(form.agentCom),
    points: setupNumber(form.points),
    pointsRequired: form.ptsReq,
  }
}

function buildBody(
  form: ProductForm,
  silverRate: number,
  sellingPrice: number,
  supplierIdVal?: string,
  fixedCollection = false,
  setup?: ProductSetup,
) {
  return {
    name: form.name.trim(),
    description: form.description.trim() || null,
    sku: form.sku.trim(),
    huid: form.huid.trim() || null,
    category: form.category,
    collection: form.collection.trim() || null,
    // Stable links: the backend validates them (a category must belong to the
    // collection) and derives the pricing model and SKU prefix from them.
    collectionId: form.collectionId.trim() || null,
    categoryId: form.categoryId.trim() || null,
    purity: parseFloat(form.purity) || null,
    supplier: form.supplier.trim() || null,
    supplierId: supplierIdVal || null,
    stoneWeight: parseFloat(form.stoneWeight) || null,
    netWeight: parseFloat(form.netWeight) || null,
    makingCharge: parseFloat(form.makingCharge) || null,
    gst: parseFloat(form.gst) || null,
    silverRate,
    sellingPrice,
    // A fixed-price collection stores the entered price as the product's fixed
    // price (the existing piece-rate protection), never as a silver formula.
    pieceRateProduct: fixedCollection ? true : form.pieceRateProduct,
    fixedPieceRate: fixedCollection ? sellingPrice : parseFloat(form.fixedPieceRate) || null,
    compareAtPrice: parseFloat(form.compareAtPrice) || null,
    stock: parseInt(form.stock, 10) || 0,
    reorderLevel: parseInt(form.reorderLevel, 10) || 0,
    image: form.image.trim() || (form.images[0] ?? null),
    images: form.images.length > 0 ? form.images : null,
    vendor: form.vendor.trim() || null,
    productType: form.productType.trim() || null,
    tags: form.tags.trim() || null,
    trackInventory: form.trackInventory,
    chargeOnTax: form.chargeOnTax,
    hsn: form.hsn.trim() || null,
    grossWeight: parseFloat(form.grossWeight) || null,
    costPrice: parseFloat(form.costPrice) || null,
    status: form.recordStatus,
    setup: setup ?? undefined,
  }
}

/** One editable variant combination in the dialog (Shopify's variant table). */
interface VariantDraft {
  /** Stable identity across option edits — the joined title ("Small / Red"). */
  title: string
  optionValues: string[]
  /** Set only for rows loaded from the database (edit mode). */
  id?: string
  sku: string
  price: string
  compareAtPrice: string
  stock: string
}

/** One editable stock count in the edit dialog — a row per location. */
interface StockRow {
  locationId: string
  name: string
  /** Balance the ledger currently holds at this location (whole pcs). */
  original: number
  value: string
}

function Field({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn('min-w-0', className)}>
      <Label className="block truncate text-[10px] leading-tight text-muted-foreground">{label}</Label>
      <div className="mt-0.5">{children}</div>
    </div>
  )
}

/** Compact control sizing so the whole form fits on one screen. */
const CONTROL = 'h-7 px-2 text-[11px]'
const GRID = 'grid grid-cols-12 items-end gap-x-2 gap-y-1'
const CHECK = 'h-3.5 w-3.5 accent-primary-600'
const CHECK_LABEL = 'flex h-7 items-center gap-1.5 whitespace-nowrap text-[11px] text-foreground'

function SectionCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid grid-cols-[74px_minmax(0,1fr)] gap-x-2 rounded-md border border-primary-100 bg-card px-2 py-1.5 dark:border-primary-900/40">
      <h3 className="text-[10px] font-semibold uppercase leading-tight tracking-wide text-primary-700 dark:text-primary-300">{title}</h3>
      <div className="min-w-0 space-y-1.5">{children}</div>
    </section>
  )
}

/** Shopify-style tag editor for one option's values (Size → S, M, L). */
function ChipsInput({
  values,
  onChange,
  placeholder,
  ariaLabel,
}: {
  values: string[]
  onChange: (values: string[]) => void
  placeholder?: string
  ariaLabel?: string
}) {
  const [draft, setDraft] = useState('')
  const add = (raw: string) => {
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean)
    if (parts.length === 0) return
    const next = [...values]
    for (const p of parts) if (!next.some((x) => x.toLowerCase() === p.toLowerCase())) next.push(p)
    onChange(next)
    setDraft('')
  }
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 rounded-md border p-1">
      {values.map((v) => (
        <span key={v} className="flex items-center gap-1 rounded-full border bg-muted px-1.5 py-0 text-[10px] text-foreground">
          {v}
          <button
            type="button"
            onClick={() => onChange(values.filter((x) => x !== v))}
            aria-label={`Remove ${v}`}
            className="text-muted-foreground hover:text-foreground"
          >
            ×
          </button>
        </span>
      ))}
      <input
        className="min-w-[5rem] flex-1 bg-transparent text-[11px] outline-none"
        value={draft}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault()
            add(draft)
          }
        }}
        onBlur={() => {
          if (draft.trim()) add(draft)
        }}
      />
    </div>
  )
}

export function ProductDialog({ open, onOpenChange, mode, product, onSaved, products, onEditProduct, duplicateOf }: ProductDialogProps) {
  const [form, setForm] = useState<ProductForm>(EMPTY_FORM)
  // Snapshot of the form as it opened, for the unsaved-changes close guard.
  const [baseline, setBaseline] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [supplierId, setSupplierId] = useState<string>('')
  // Active duplicate (same SKU) — resolved inline before saving.
  const [duplicate, setDuplicate] = useState<DuplicateMatch | null>(null)
  // Collection categories (loaded once per mount): the Collection picker only
  // offers the rows of the selected category's own collection, and each row
  // carries the prefix new SKUs mint with.
  const [categories, setCategories] = useState<ProductCategory[]>([])
  const categoriesRef = useRef<ProductCategory[]>([])
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Latest catalogue for code generation + duplicate checks without turning
  // `products` into a dependency of the open effect.
  const productsRef = useRef<Product[]>([])
  // Edit-mode stock counts: one editable row per location. products.stock is
  // only the cross-location rollup, so the per-location truth comes from the
  // ledger when the dialog opens.
  const [levelDraft, setLevelDraft] = useState<StockRow[]>([])
  // Settings → Product codes (SKU format) — loaded once per mount and used by
  // the offline fallback / variant minting; null until loaded (defaults).
  const codeSettingsRef = useRef<ProductCodeSettings | null>(null)
  // Shopify-style options + the editable variant table derived from them.
  const [options, setOptions] = useState<ProductOption[]>([])
  const [variants, setVariants] = useState<VariantDraft[]>([])
  // Latest SKU proposal request: a response that lands after the category
  // changed again must never overwrite the newer proposal.
  const skuRequest = useRef(0)
  // The parent SKU this dialog last proposed (add mode), so variant codes that
  // were derived from it are re-derived when the category changes.
  const autoParent = useRef('')
  const [skuLoading, setSkuLoading] = useState(false)
  // Setup values the dialog does not show (kept when editing those products).
  const setupBase = useRef<Partial<ProductSetup> | null>(null)

  const set = <K extends keyof ProductForm>(key: K, value: ProductForm[K]) => setForm((f) => ({ ...f, [key]: value }))

  useEffect(() => {
    if (products) productsRef.current = products
  }, [products])

  // Keep the latest catalogue rows readable from callbacks without turning
  // them into effect dependencies.
  useEffect(() => {
    categoriesRef.current = categories
  }, [categories])

  // Suppliers + code settings load once per mount — never on the open path —
  // so opening the dialog is a pure render with zero network waits.
  useEffect(() => {
    dbApi.getSuppliers().then(setSuppliers).catch(() => setSuppliers([]))
    dbApi.getSettings().then((s) => {
      codeSettingsRef.current = s
    }).catch(() => {
      codeSettingsRef.current = null
    })
    // Collection categories: the Collection picker's options and the SKU
    // prefixes come from these, so they load once per mount alongside the
    // other reference data (never on the open path).
    dbApi.getProductCategories().then(setCategories).catch(() => setCategories([]))
  }, [])

  useEffect(() => {
    if (!open) return
    const initial = mode === 'edit' && product
      ? fromProduct(product)
      : mode === 'add' && duplicateOf
        ? {
            ...fromProduct(duplicateOf),
            name: `${duplicateOf.name} (Copy)`,
            // The copy gets a fresh SKU for its own category; its collection
            // and category are carried over unchanged.
            sku: '',
            pushToShopify: false,
          }
        : { ...EMPTY_FORM }
    const fixedInitial = parseFloat(initial.fixedPieceRate)
    if (initial.pieceRateProduct && Number.isFinite(fixedInitial) && fixedInitial > 0) {
      initial.sellingPrice = String(fixedInitial)
    } else {
      const p = computePrice(initial)
      if (Number.isFinite(p)) initial.sellingPrice = String(Math.round(p * 100) / 100)
    }
    // Defer the reset out of the effect body (react/set-state-in-effect).
    queueMicrotask(() => {
      setForm(initial)
      setBaseline(JSON.stringify(initial))
      setSupplierId(mode === 'edit' ? product?.supplierId ?? '' : duplicateOf?.supplierId ?? '')
      setupBase.current = mode === 'edit' && product ? product.setup ?? null : duplicateOf?.setup ?? null
      setError('')
      setDuplicate(null)
      setOptions([])
      setVariants([])
      autoParent.current = ''
    })
  }, [open, mode, product, duplicateOf])

  // Edit mode: pull this product's option definitions + variant rows.
  useEffect(() => {
    if (!open || mode !== 'edit' || !product?.id) return
    let cancelled = false
    dbApi.getProductVariants(product.id)
      .then(({ options: opts, variants: rows }) => {
        if (cancelled) return
        setOptions(Array.isArray(opts) ? opts : [])
        setVariants(
          (rows ?? []).map((v) => ({
            id: v.id,
            title: v.title ?? '',
            optionValues: Array.isArray(v.optionValues) ? v.optionValues : [],
            sku: v.sku ?? '',
            // Re-open on the ADD-ON, never on the effective price stored in
            // sellingPrice — otherwise a second Save would add ₹200 twice.
            price: String(variantAddOn(v)),
            compareAtPrice: v.compareAtPrice != null ? String(v.compareAtPrice) : '',
            stock: String(Math.floor(Number(v.stock) || 0)),
          })),
        )
      })
      .catch(() => {
        if (!cancelled) {
          setOptions([])
          setVariants([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, mode, product])

  // Install a proposed parent SKU and keep the derived variant codes in step:
  // a variant minted from the previous parent (or before any parent existed)
  // is re-derived, while a code the user edited is left alone.
  const applyProposal = useCallback((wanted: string, sku: string) => {
    const previousUpper = autoParent.current.toUpperCase()
    autoParent.current = sku
    setForm((f) => (f.category.trim() === wanted ? { ...f, sku } : f))
    setVariants((prev) => {
      if (prev.length === 0) return prev
      const derived = (value: string) =>
        !value || (previousUpper !== '' && value.toUpperCase().startsWith(`${previousUpper}-`))
      if (!prev.some((v) => derived(v.sku.trim()))) return prev
      const taken = new Set(
        prev.map((v) => v.sku.trim().toUpperCase()).filter((value) => value && !derived(value)),
      )
      return prev.map((v) => {
        if (!derived(v.sku.trim())) return v
        const fresh = generateVariantSku(sku, v.optionValues, taken)
        taken.add(fresh.toUpperCase())
        return { ...v, sku: fresh }
      })
    })
  }, [])

  // Ask the backend for the next free SKU for this category — live product +
  // variant codes under the create path's advisory lock, honouring Settings →
  // Product codes and the category's own prefix when it has a category row.
  // The mirrored client rules are only a fallback when the request itself
  // fails; the server still mints and validates on save.
  const proposeSku = useCallback(
    async (category: string, categoryId?: string): Promise<void> => {
      const wanted = category.trim()
      const id = (categoryId ?? '').trim()
      const requestId = ++skuRequest.current
      if (!wanted) {
        setSkuLoading(false)
        autoParent.current = ''
        setForm((f) => (f.sku ? { ...f, sku: '' } : f))
        return
      }
      const prefix = categoriesRef.current.find((c) => c.id === id)?.prefix
      setSkuLoading(true)
      try {
        const res = await dbApi.getNextSku(wanted, id || undefined)
        if (skuRequest.current !== requestId) return
        applyProposal(wanted, res.sku)
      } catch {
        if (skuRequest.current !== requestId) return
        applyProposal(wanted, generateSku(productsRef.current, wanted, codeSettingsRef.current, prefix))
      } finally {
        if (skuRequest.current === requestId) setSkuLoading(false)
      }
    },
    [applyProposal],
  )

  // Add mode only: the SKU stays empty until a category is selected, then
  // follows that category (OL-RNG, OL-CHN …) — including when the category
  // changes again before saving. A saved product's SKU is never regenerated:
  // its field is read-only and the backend ignores SKU writes on edit.
  useEffect(() => {
    if (!open || mode !== 'add') return
    const category = form.category.trim()
    const collection = form.collection.trim()
    if (!category) {
      queueMicrotask(() => setForm((f) => (f.sku ? { ...f, sku: '' } : f)))
      return
    }
    // Only propose the SKU when both a top-level category and a product-grouping
    // collection have been selected. This ensures the SKU uses the correct prefix
    // (e.g. RNG for Rings) rather than a top-level category prefix (e.g. SIL for
    // Silver Jewels), per the requirement: "Do not generate SKUs from the collection
    // display name or use SLV-GEN."
    if (!collection) {
      // Category selected but collection not yet — clear SKU pending collection
      // selection, but keep the form category so the proposal can resume.
      queueMicrotask(() => setForm((f) => ({ ...f, sku: '' })))
      return
    }
    // Deferred out of the effect body (react/set-state-in-effect).
    queueMicrotask(() => { void proposeSku(category, form.categoryId) })
  }, [open, mode, form.category, form.collection, form.categoryId, proposeSku])

  // Stock levels behind the edit dialog: clear first (deferred — sync setState
  // in an effect is linted), then load this product's per-location balances.
  // Products never counted through the ledger have no level rows — seed Main
  // Store with products.stock; the backend's adoption rule makes saving it
  // unchanged a no-op instead of a double-count.
  useEffect(() => {
    queueMicrotask(() => setLevelDraft((prev) => (prev.length === 0 ? prev : [])))
    if (!open || mode !== 'edit' || !product?.sku) return
    const pid = product.id
    const seed = Math.floor(Number(product.stock ?? 0))
    let cancelled = false
    Promise.all([dbApi.getStockLevels(product.sku), dbApi.getInventoryLocations()])
      .then(([rows, locs]) => {
        if (cancelled) return
        const mine = rows
          .filter((r) => r.productId === pid)
          .sort((a, b) => String(a.locationId).localeCompare(String(b.locationId)))
        const draft: StockRow[] =
          mine.length > 0
            ? mine.map((r) => {
                const qty = Math.floor(Number(r.qty) || 0)
                // The levels API resolves name/type/city; a level whose
                // location was deleted reads as the fallback, never as an id.
                return { locationId: r.locationId, name: rowLocationLabel(r), original: qty, value: String(qty) }
              })
            : [
                {
                  locationId: 'LOC-DEFAULT',
                  name: locs.find((l) => l.id === 'LOC-DEFAULT')
                    ? formatLocationLabel(locs.find((l) => l.id === 'LOC-DEFAULT'))
                    : 'Main Store',
                  original: seed,
                  value: String(seed),
                },
              ]
        setLevelDraft(draft)
      })
      .catch(() => {
        if (!cancelled) setLevelDraft([])
      })
    return () => {
      cancelled = true
    }
  }, [open, mode, product])

  // ── Category → pricing model ──────────────────────────────────────────
  // The Category picker selects the pricing group. Rows saved before this
  // picker existed carry no top-level value, so their stable links decide it;
  // an unlinked legacy row stays on the silver-rate catalogue (the business
  // default) and its stored text is only rewritten when the user picks.
  const topLevelCategory = useMemo(() => {
    if (form.category === 'Other Product' || form.category === 'Silver Jewels') return form.category
    if (!form.category) return ''
    const linked = categories.find((c) => c.id === form.categoryId)
    const collectionId = linked?.collectionId ?? form.collectionId
    return collectionId === OTHER_COLLECTION_ID ? 'Other Product' : 'Silver Jewels'
  }, [form.category, form.categoryId, form.collectionId, categories])

  // The pricing collection follows the category: Silver Jewels prices from the
  // silver rate, Other Product is fixed-price. Until a category is chosen the
  // silver catalogue is what its Collection picker offers.
  const pricingCollectionId = topLevelCategory === 'Other Product' ? OTHER_COLLECTION_ID : SILVER_COLLECTION_ID
  const isFixed = topLevelCategory === 'Other Product'

  const setPricing = (key: 'silverRate' | 'makingCharge' | 'netWeight' | 'gst', value: string) => {
    setForm((f) => {
      const next = { ...f, [key]: value }
      // Piece-rate and fixed-price-collection prices are fixed — the silver
      // formula must never overwrite them.
      if (next.pieceRateProduct || isFixed) return next
      const p = computePrice(next)
      if (Number.isFinite(p)) {
        const rounded = String(Math.round(p * 100) / 100)
        next.sellingPrice = rounded
        // Variant rows hold ADDITIONAL amounts over this base price (the
        // push sends base + add-on), so a change to the base must never be
        // copied into them — each row keeps whatever the user configured.
      }
      return next
    })
  }

  // Toggling the checkbox / editing the fixed rate: the selling price follows
  // the fixed rate while piece-rate is on, and falls back to the silver
  // calculation when it is switched off.
  const setPieceRate = (enabled: boolean) =>
    setForm((f) => {
      const next = { ...f, pieceRateProduct: enabled }
      if (enabled) {
        const fixed = parseFloat(next.fixedPieceRate)
        if (Number.isFinite(fixed) && fixed > 0) next.sellingPrice = String(fixed)
        return next
      }
      const p = computePrice(next)
      if (Number.isFinite(p)) next.sellingPrice = String(Math.round(p * 100) / 100)
      return next
    })

  const setFixedPieceRate = (value: string) =>
    setForm((f) => {
      const next = { ...f, fixedPieceRate: value }
      const fixed = parseFloat(value)
      if (next.pieceRateProduct && Number.isFinite(fixed) && fixed > 0) next.sellingPrice = String(fixed)
      return next
    })

  const commitCategory = (value: string) => {
    if (value === form.category) return
    setForm((f) => ({
      ...f,
      category: value,
      // The grouping belongs to one collection only, so switching category
      // drops the old grouping (and its link) instead of carrying it across.
      collection: '',
      collectionId: '',
      categoryId: '',
    }))
  }

  // Picking a collection records the grouping the product belongs to. The
  // grouping's category row is the stable link (and the SKU prefix), while the
  // category stays the pricing group chosen above.
  const commitCollection = (value: string) => {
    const key = value.trim().toLowerCase()
    const row = categories.find(
      (c) => c.collectionId === pricingCollectionId && c.name.trim().toLowerCase() === key,
    )
    setForm((f) => ({
      ...f,
      category: topLevelCategory || 'Silver Jewels',
      collection: value,
      collectionId: pricingCollectionId,
      categoryId: row?.id ?? '',
    }))
  }

  // The Category picker shows the linked category row by name. After a save the
  // backend normalises `collection` to the pricing collection name, so the
  // stored collection text alone is not the chosen category.
  const categoryFieldValue = useMemo(() => {
    const linked = categories.find((c) => c.id === form.categoryId)
    return linked?.name ?? form.collection
  }, [categories, form.categoryId, form.collection])

  const collectionSelectOptions = useMemo(() => {
    // Only the groupings of the selected category's own collection: Silver
    // Jewels offers its product groupings (Rings, Chains, …) and Other Product
    // offers the collections managed for it in Inventory → Collections &
    // Categories. The two lists never mix.
    const labels = categories
      .filter((c) => c.collectionId === pricingCollectionId)
      .map((c) => c.name)
    // First paint / failed request: fall back to the well-known Silver Jewels
    // groupings rather than showing an empty picker on an Add form.
    if (labels.length === 0 && pricingCollectionId === SILVER_COLLECTION_ID) {
      labels.push(...Object.keys(CATEGORY_PREFIX))
    }
    return Array.from(new Set(labels))
      .sort((a, b) => a.localeCompare(b))
      .map((c) => ({ value: c, label: c }))
  }, [categories, pricingCollectionId])

  const pieceRateNum = parseFloat(form.fixedPieceRate)
  const isPieceRate = form.pieceRateProduct
  const pieceRateValid = Number.isFinite(pieceRateNum) && pieceRateNum > 0
  const computed = computePrice(form)
  // A fixed-price collection prices from the entered selling price; a
  // piece-rate product from its fixed rate; everything else keeps the
  // silver-rate formula exactly as before.
  const hasAutoPrice = isFixed ? false : isPieceRate ? pieceRateValid : Number.isFinite(computed)
  const sellingLocked = !isFixed && hasAutoPrice

  // ── Shopify-style options → variants ────────────────────────────────────
  // The variant table is derived from the option definitions (cartesian
  // product, last option varying fastest — same as Shopify). Rows are keyed
  // by their joined title, so editing one option's values keeps every
  // unchanged combination's SKU/price/stock intact.
  // The Shopify single-variant placeholder (Title / Default Title) that every
  // flat legacy product carries does NOT count: those products price from the
  // base alone and their mirror row has no add-on column to edit.
  const hasVariants = hasRealOptions(options)

  const syncVariants = (nextOptions: ProductOption[], prev: VariantDraft[]) => {
    const combos = combineOptions(nextOptions)
    const byTitle = new Map(prev.map((v) => [v.title, v]))
    const takenSku = new Set<string>([
      ...productsRef.current.map((p) => (p.sku ?? '').trim().toUpperCase()),
      ...prev.map((v) => v.sku.trim().toUpperCase()),
    ])
    // A parent SKU only exists once a category is chosen — never mint a
    // generic OL-GEN code for variants waiting on one. They are filled in as
    // soon as the category's proposal lands (see applyProposal).
    const parentSku = form.sku.trim()
    // A variant row stores the ADDITIONAL amount over the product's selling
    // price (base 618 + add-on 200 × 1.03 → Shopify 824), so a freshly minted
    // combination starts at 0 — the base price, no add-on.
    const defaultPrice = '0'
    const next: VariantDraft[] = combos.map((combo) => {
      const kept = byTitle.get(combo.title)
      if (kept) return { ...kept, optionValues: combo.optionValues }
      const sku = parentSku ? generateVariantSku(parentSku, combo.optionValues, takenSku) : ''
      if (sku) takenSku.add(sku.toUpperCase())
      return {
        title: combo.title,
        optionValues: combo.optionValues,
        sku,
        price: defaultPrice,
        compareAtPrice: '',
        stock: '0',
      }
    })
    setVariants(next)
  }

  const addOption = () => {
    if (options.length >= 3) return
    setOptions((prev) => [...prev, { name: `Option ${prev.length + 1}`, values: [] }])
  }

  const setOptionName = (index: number, name: string) => {
    setOptions((prev) => prev.map((o, i) => (i === index ? { ...o, name } : o)))
  }

  const setOptionValues = (index: number, values: string[]) => {
    const next = options.map((o, i) => (i === index ? { ...o, values } : o))
    setOptions(next)
    syncVariants(next, variants)
  }

  const removeOption = (index: number) => {
    const next = options.filter((_, i) => i !== index)
    setOptions(next)
    syncVariants(next, variants)
  }

  const setVariantField = (index: number, key: 'sku' | 'price' | 'compareAtPrice' | 'stock', value: string) => {
    setVariants((prev) => prev.map((v, i) => (i === index ? { ...v, [key]: value } : v)))
  }

  /** Every option named with at least one value, and no duplicate variant SKU. */
  const validateVariants = (): string | null => {
    for (const o of options) {
      if (!o.name.trim()) return 'Every option needs a name (e.g. Size)'
      if (o.values.filter((v) => v.trim() !== '').length === 0) {
        return `Option “${o.name}” needs at least one value`
      }
    }
    const seen = new Set<string>()
    for (const v of variants) {
      const sku = v.sku.trim().toUpperCase()
      if (!sku) return `Variant “${v.title}” needs a SKU`
      if (seen.has(sku)) return `Duplicate variant SKU: ${v.sku}`
      seen.add(sku)
      const clash = productsRef.current.find(
        (p) => p.id !== (mode === 'edit' ? product?.id : undefined) && (p.sku ?? '').trim().toUpperCase() === sku,
      )
      if (clash) return `Variant SKU ${v.sku} is already used by “${clash.name}”`
    }
    return null
  }

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const list = Array.from(files).slice(0, 20 - form.images.length)
    if (list.length === 0) {
      setError('Maximum 20 images per product')
      return
    }
    setUploading(true)
    setError('')
    try {
      const dataUrls = await Promise.all(
        list.map(
          (file) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result))
              reader.onerror = () => reject(new Error(`Could not read ${file.name}`))
              reader.readAsDataURL(file)
            }),
        ),
      )
      const res = await uploadsApi.uploadImages(dataUrls)
      const saved = [...form.images, ...res.paths]
      setForm((f) => ({
        ...f,
        images: saved,
        // First image becomes the primary product photo automatically.
        image: f.image.trim() || res.paths[0] || f.image,
      }))
      if (res.errors?.length) setError(res.errors.join('; '))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Image upload failed')
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const removeImage = (path: string) => {
    setForm((f) => {
      const images = f.images.filter((x) => x !== path)
      return { ...f, images, image: f.image === path ? (images[0] ?? '') : f.image }
    })
  }

  // Drag-to-reorder gallery; first image is the primary/cover
  const dragIndex = useRef<number | null>(null)
  const reorderImage = (from: number, to: number) => {
    setForm((f) => {
      const images = [...f.images]
      const [moved] = images.splice(from, 1)
      images.splice(to, 0, moved)
      return { ...f, images, image: images[0] ?? '' }
    })
  }
  const setPrimaryImage = (path: string) => {
    setForm((f) => {
      const images = [path, ...f.images.filter((x) => x !== path)]
      return { ...f, images, image: path }
    })
  }

  const submit = async () => {
    const name = form.name.trim()
    if (!name) {
      setError('Title is required')
      return
    }
    // The category is what the SKU is derived from. With one selected the
    // field is already filled; if a proposal is still in flight the backend
    // mints the code inside its advisory lock on save.
    if (!form.category.trim()) {
      setError('Select a category — it determines the auto-generated SKU')
      return
    }
    // A new product is grouped by its collection, and that grouping (not the
    // top-level category label) is what the SKU is minted from — so it must be
    // chosen. Existing products are never forced to re-link on an edit.
    if (mode === 'add' && !form.collectionId.trim()) {
      setError('Choose a collection — it determines the SKU prefix')
      return
    }
    const parsedRate = parseFloat(form.silverRate)
    let sellingPrice: number
    let silverRate: number
    if (isFixed) {
      // Other Products (fixed price): the category must reference a row in the
      // Other Products collection so the SKU prefix is derived from a valid
      // collection category. The user creates categories in
      // Inventory → Collections & Categories.
      const ownCategory = categories.find(
        (c) => c.id === form.categoryId && c.collectionId === pricingCollectionId,
      )
      if (!ownCategory) {
        setError('Choose a collection for this product — it determines the SKU prefix')
        return
      }
      const manual = parseFloat(form.sellingPrice)
      if (!Number.isFinite(manual) || manual <= 0) {
        setError('A selling price is required — fixed-price products are never calculated from the silver rate')
        return
      }
      sellingPrice = manual
      silverRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : Number(product?.silverRate) || 0
    } else if (form.pieceRateProduct) {
      // Piece-rate product: the fixed rate IS the price. Silver rate and the
      // weight formula are not part of its pricing (rate kept for display).
      const fixed = parseFloat(form.fixedPieceRate)
      if (!Number.isFinite(fixed) || fixed <= 0) {
        setError('A valid fixed piece rate (₹) is required for a piece-rate product')
        return
      }
      sellingPrice = fixed
      silverRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : Number(product?.silverRate) || 0
    } else {
      if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
        setError('A valid silver rate (₹/gm) is required to price the product')
        return
      }
      silverRate = parsedRate
      sellingPrice = parseFloat(form.sellingPrice) || computePrice(form)
      if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) {
        setError('A valid selling price is required')
        return
      }
    }
    setSaving(true)
    setError('')
    try {
      const body = buildBody(form, silverRate, sellingPrice, supplierId, isFixed, buildSetup(form, setupBase.current))
      if (hasVariants) {
        const variantError = validateVariants()
        if (variantError) {
          setError(variantError)
          setSaving(false)
          return
        }
        // Stock lives on the variants; the parent rollup is rolled up
        // server-side from their sum (never a second opening-stock count).
        body.stock = 0
      }
      // Duplicate guard: never silently create a second product on the same
      // identifier — offer to open the existing one or mint a fresh code.
      const dup = findDuplicateProduct(
        productsRef.current,
        body.sku ?? '',
        mode === 'edit' ? product?.id : undefined,
      )
      if (dup) {
        setDuplicate(dup)
        return
      }
      let saved: Product
      if (mode === 'edit' && product) {
        // Stock is owned by the ledger: sending it here would be rejected. The
        // per-location counts below go through the dedicated endpoint, which
        // records a count_adjust movement per changed location instead of a
        // silent overwrite of the rollup.
        const { stock: _stock, ...editable } = body
        saved = await dbApi.update<Product>('products', product.id, editable)
        const changedRows = levelDraft.filter((r) => Math.floor(Number(r.value) || 0) !== r.original)
        for (const r of changedRows) {
          await dbApi.setProductStock(product.id, Math.floor(Number(r.value) || 0), r.locationId)
        }          if (changedRows.length > 0) {
            // Keep the list in sync without a refetch: the rollup is the sum of
            // the per-location counts just written.
            saved = { ...saved, stock: levelDraft.reduce((a, r) => a + Math.floor(Number(r.value) || 0), 0) }
          }
        } else {
        saved = await dbApi.create<Product>('products', {
          ...body,
          hsn: body.hsn || '71131130',
          shopifyStatus: 'not-listed',
          status: body.status || 'active',
          // Full timestamp, not just the date: the products list is ordered
          // newest-first and same-day creations must not tie.
          createdAt: new Date().toISOString(),
        })
      }
      // Shopify-style variants: replace-all save of the option definitions +
      // one row per combination. The backend rolls the stock difference into
      // the parent's ledger as a count correction and returns the new rollup.
      if (hasVariants) {
        const res = await dbApi.saveProductVariants(saved.id, {
          options: options.map((o) => ({ name: o.name.trim(), values: o.values.map((v) => v.trim()).filter(Boolean) })),
          variants: variants.map((v) => {
            // The input is the EX-GST ADD-ON, not the final price. Persist both
            // the durable delta and the effective GST-inclusive price
            // (base + addOn × 1.03) so every consumer (detail, Shopify, sales)
            // reads one unambiguous number.
            const addOn = Math.max(0, Math.round((parseFloat(v.price) || 0) * 100) / 100)
            return {
              id: v.id,
              title: v.title,
              optionValues: v.optionValues,
              sku: v.sku.trim(),
              priceAdjustment: addOn,
              sellingPrice: Math.round((sellingPrice + addOn * 1.03) * 100) / 100,
              compareAtPrice: parseFloat(v.compareAtPrice) || undefined,
              stock: Math.max(0, Math.floor(parseInt(v.stock, 10) || 0)),
            }
          }),
        })
        saved = { ...saved, stock: res.stock, options: res.options }
      } else if (mode === 'edit' && product) {
        // Options were removed — clear the parent's definitions so the
        // product goes back to being a simple (single-variant) product.
        const hadOptions = Array.isArray(product.options) && product.options.length > 0
        if (hadOptions) {
          saved = await dbApi.update<Product>('products', product.id, { options: null })
        }
      }
      let pushed = false
      if (form.pushToShopify) {
        // New/placeholder listings are created; already-listed products get
        // their content + local images pushed as an update by the backend.
        // Best-effort: an unconfigured store or a Shopify outage must never make
        // a locally-saved product read as "failed to create", so a push error is
        // reported as a warning and the product still saves.
        try {
          const result = await shopifyApi.pushProducts([saved.id])
          pushed = result.created > 0 || (result.updated ?? 0) > 0
          if (result.created > 0 && form.trackInventory && (saved.stock ?? 0) > 0) {
            try {
              await shopifyApi.pushInventory([saved.id])
            } catch {
              // Inventory push is best-effort here; it can be retried from the Shopify tools.
            }
          }
        } catch (e) {
          pushed = false
          toast.info(
            `Saved locally. Shopify push failed: ${e instanceof Error ? e.message : 'unknown error'}`,
          )
        }
      }
      // Price and content changes on a listed product are queued by the backend
      // during the save itself (see POST/PATCH /db/products) and pushed by the
      // durable outbound worker with retries. This used to be a fire-and-forget
      // request whose failure was swallowed here — the store then kept the old
      // price and nothing reported it. Leaving the sync to the backend means a
      // failure can no longer disappear silently; it shows in Shopify → Sync Logs.
      onOpenChange(false)
      onSaved(saved, pushed)
    } catch (e) {
      // The backend unique constraint is the final word (races, other users):
      // map "already exists" onto the same resolve panel when we can match it.
      const msg = e instanceof Error ? e.message : 'Failed to save product'
      if (/already exists/i.test(msg)) {
        const dup = findDuplicateProduct(
          productsRef.current,
          form.sku,
          mode === 'edit' ? product?.id : undefined,
        )
        if (dup) {
          setDuplicate(dup)
          return
        }
        // A concurrent create claimed the auto-proposed code. Mint the next
        // free one for the category so the user reviews a live SKU instead of
        // retrying a dead one.
        if (mode === 'add' && form.sku.trim().toUpperCase() === autoParent.current.toUpperCase()) {
          void proposeSku(form.category)
          setError('That SKU was just taken by another product — a fresh one has been generated. Review it and save again.')
          return
        }
      }
      setError(msg)
    } finally {
      setSaving(false)
    }
  }

  const regenerateCodes = () => {
    setDuplicate(null)
    setError('')
    // Same database-derived proposal the category picker uses — a code that is
    // already taken is skipped, so the panel's clash is resolved.
    void proposeSku(form.category)
  }

  // Validation + duplicate panels live in the footer so they are always
  // visible — the body of this dialog scrolls, the footer does not.
  const duplicatePanel = duplicate ? (
    <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50/60 px-3 py-2 text-sm text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
      <p>
        <span className="font-medium">SKU</span>{' '}
        <span className="font-mono">{form.sku}</span> is already used
        by <span className="font-medium">“{duplicate.product.name}”</span>
        {duplicate.product.sku ? (
          <> (SKU <span className="font-mono">{duplicate.product.sku}</span>)</>
        ) : null}
        .
      </p>
      <div className="flex flex-wrap gap-2">
        {onEditProduct ? (
          <Button variant="outline" size="sm" onClick={() => onEditProduct(duplicate.product)}>
            Edit existing product
          </Button>
        ) : null}
        <Button variant="outline" size="sm" onClick={regenerateCodes}>
          Generate new codes
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setDuplicate(null)}>
          Keep editing
        </Button>
      </div>
    </div>
  ) : null

  const errorPanel = error ? (
    <div className="flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50/60 px-3 py-2 text-sm text-red-700 dark:border-red-700/60 dark:bg-red-950/40 dark:text-red-200">
      <span className="mt-0.5 block h-2 w-2 shrink-0 rounded-full bg-red-600" />
      <p>{error}</p>
    </div>
  ) : null

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      className="max-w-[min(97vw,1560px)]"
      bodyClassName="overflow-hidden px-3 py-2 sm:px-4"
      footerClassName="px-3 pb-2 pt-2 sm:px-4 sm:pb-3"
      isDirty={JSON.stringify(form) !== baseline}
      title={mode === 'edit' ? 'Edit Product' : duplicateOf ? 'Duplicate Product' : 'Add Product'}
      footer={
        <div className="flex flex-col gap-2">
          {duplicatePanel}
          {errorPanel}
          <div className="flex flex-row items-center justify-end gap-2">
            <p className="mr-auto text-sm font-semibold text-red-600">BarcodeNo : {form.sku || '—'}</p>
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" onClick={submit} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {saving ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </div>
      }
    >

        <div className="space-y-1.5">
          <SectionCard title="Product setup">
            <div className={GRID}>
              <Field label="Copy product from existing" className="col-span-3">
                <Select
                  value=""
                  placeholder="Select a product to copy"
                  className={CONTROL}
                  onValueChange={(id) => {
                    const source = (products ?? []).find((item) => item.id === id)
                    if (!source) return
                    const next = fromProduct(source)
                    next.sku = mode === 'edit' ? form.sku : ''
                    next.pushToShopify = form.pushToShopify
                    setForm(next)
                    setSupplierId(source.supplierId ?? '')
                    setupBase.current = source.setup ?? null
                    if (mode === 'add' && next.collection.trim()) void proposeSku(next.category, next.categoryId)
                  }}
                  options={(products ?? []).map((item) => ({ value: item.id, label: item.name }))}
                />
              </Field>
              <Field label="Product name *" className="col-span-3">
                <Input aria-label="Product title" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Silver Classic Ring" className={CONTROL} />
              </Field>
              <Field label="Local language" className="col-span-2">
                <Input value={form.localLanguage} onChange={(e) => set('localLanguage', e.target.value)} placeholder="Shown on this form only" className={CONTROL} />
              </Field>
              <Field label="Barcode no" className="col-span-2">
                {mode === 'edit' ? (
                  <Input aria-label="Product SKU" value={form.sku} readOnly className={cn(CONTROL, 'font-mono')} />
                ) : (
                  <div className="relative">
                    <Input
                      aria-label="Product SKU"
                      value={form.sku}
                      onChange={(e) => set('sku', e.target.value)}
                      placeholder={skuLoading ? 'Generating…' : 'Select a category to generate'}
                      className={cn(CONTROL, 'pr-7 font-mono')}
                    />
                    {skuLoading ? (
                      <Loader2 className="absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-muted-foreground" />
                    ) : null}
                  </div>
                )}
              </Field>
              <Field label="Short name" className="col-span-2">
                <Input value={form.shortName} onChange={(e) => set('shortName', e.target.value)} placeholder="Shown on this form only" className={CONTROL} />
              </Field>
              <Field label="Section" className="col-span-2">
                <Select
                  aria-label="Category"
                  options={CATEGORY_SELECT_OPTIONS}
                  value={topLevelCategory}
                  onValueChange={commitCategory}
                  className={CONTROL}
                />
              </Field>
              <Field label="Category" className="col-span-2">
                <CreatableSelect
                  options={collectionSelectOptions}
                  value={categoryFieldValue}
                  onValueChange={commitCollection}
                  placeholder="Select a collection…"
                  createLabel="Add collection"
                  className={CONTROL}
                />
              </Field>
              <Field label="Sub category" className="col-span-2">
                <Input
                  value={form.subCategory}
                  onChange={(e) => set('subCategory', e.target.value)}
                  placeholder="Same as category"
                  className={CONTROL}
                />
              </Field>
              <Field label="Brand name" className="col-span-2">
                <Input value={form.vendor} onChange={(e) => set('vendor', e.target.value)} placeholder="e.g. Opal Line" className={CONTROL} />
              </Field>
              <Field label="Model no" className="col-span-2">
                <Input value={form.modelNo} onChange={(e) => set('modelNo', e.target.value)} placeholder="Shown on this form only" className={CONTROL} />
              </Field>
              <Field label="Vendor name" className="col-span-2">
                <SupplierPicker
                  suppliers={suppliers}
                  value={supplierId}
                  onValueChange={(id) => {
                    setSupplierId(id)
                    const picked = suppliers.find((s) => s.id === id)
                    setForm((f) => ({ ...f, supplier: picked?.name ?? '' }))
                  }}
                  onCreateSupplier={(s) => {
                    setSuppliers((prev) => [s, ...prev])
                    setForm((f) => ({ ...f, supplier: s.name }))
                  }}
                  placeholder="Select supplier…"
                  searchPlaceholder="Search suppliers by name, contact, phone or city"
                  emptyText="No supplier found"
                  className={cn(CONTROL, 'w-full')}
                />
              </Field>
              <Field label="Tax %" className="col-span-1">
                <Input type="number" step="0.1" value={form.gst} onChange={(e) => setPricing('gst', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Cess" className="col-span-1">
                <Input value={form.cess} onChange={(e) => set('cess', e.target.value)} placeholder="0" className={CONTROL} />
              </Field>
              <Field label="Adl.Cs.Amt" className="col-span-2">
                <Input value={form.adlCs} onChange={(e) => set('adlCs', e.target.value)} placeholder="0.00" className={CONTROL} />
              </Field>
              <Field label="HSN/SAC code" className="col-span-2">
                <Input value={form.hsn} onChange={(e) => set('hsn', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="HUID (Hallmark)" className="col-span-2">
                <Input value={form.huid} onChange={(e) => set('huid', e.target.value)} placeholder="e.g. HUIA07" className={CONTROL} />
              </Field>
              <Field label="Purity %" className="col-span-2">
                <Input type="number" step="0.1" value={form.purity} onChange={(e) => set('purity', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Product type" className="col-span-2">
                <Input value={form.productType} onChange={(e) => set('productType', e.target.value)} placeholder="e.g. Jewelry" className={CONTROL} />
              </Field>
              <Field label="Tags" className="col-span-4">
                <Input value={form.tags} onChange={(e) => set('tags', e.target.value)} placeholder="Comma separated, e.g. silver, handmade, gift" className={CONTROL} />
              </Field>
              <Field label="Description" className="col-span-8">
                <textarea
                  className="h-7 w-full resize-none rounded-md border bg-transparent px-2 py-1 text-[11px] leading-tight outline-none focus:ring-1 focus:ring-primary-400"
                  value={form.description}
                  onChange={(e) => set('description', e.target.value)}
                  placeholder="Product description shown on the Shopify listing — features, dimensions, care instructions…"
                  rows={1}
                />
              </Field>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-dashed px-1.5 py-1">
              <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-[11px]" onClick={() => fileInputRef.current?.click()} disabled={uploading || form.images.length >= 20}>
                {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />}
                Insert
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-[11px]"
                disabled={form.images.length === 0}
                onClick={() => {
                  const last = form.images[form.images.length - 1]
                  if (last) removeImage(last)
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove
              </Button>
              <div className="flex flex-wrap items-center gap-1">
                {form.images.map((path, idx) => {
                  const preview = safeImageUrl(path) ?? (path.startsWith('/uploads/') ? `${API_ORIGIN}${path}` : undefined)
                  return (
                    <div
                      key={path}
                      draggable
                      onDragStart={() => { dragIndex.current = idx }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => { if (dragIndex.current !== null && dragIndex.current !== idx) reorderImage(dragIndex.current, idx); dragIndex.current = null }}
                      className={cn('relative h-7 w-7 overflow-hidden rounded border', idx === 0 && 'border-primary')}
                      title={idx === 0 ? 'Cover image — drag to reorder' : 'Drag to reorder'}
                    >
                      {preview ? <img src={preview} alt="" className="h-full w-full object-cover" /> : null}
                      {idx !== 0 ? (
                        <button type="button" onClick={() => setPrimaryImage(path)} className="absolute left-0 top-0 bg-primary px-0.5 text-[8px] leading-tight text-primary-foreground" title="Set as cover">
                          ★
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
              <span className="text-[10px] text-muted-foreground">JPG and PNG only.</span>
              <Input
                value={form.image}
                onChange={(e) => set('image', e.target.value)}
                placeholder="Or paste an image URL"
                className={cn(CONTROL, 'min-w-[160px] flex-1')}
              />
              <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" multiple className="hidden" onChange={(e) => void handleFiles(e.target.files)} />
            </div>

            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Options &amp; variants</span>
                {options.map((opt, i) => (
                  <div key={i} className="flex min-w-[240px] flex-1 items-center gap-1 rounded-md border px-1 py-0.5">
                    <Input
                      value={opt.name}
                      onChange={(e) => setOptionName(i, e.target.value)}
                      placeholder={`Option ${i + 1} (e.g. ${['Size', 'Colour', 'Material'][i] ?? 'Style'})`}
                      aria-label={`Option ${i + 1} name`}
                      className={cn(CONTROL, 'w-28 shrink-0')}
                    />
                    <ChipsInput
                      values={opt.values}
                      onChange={(vals) => setOptionValues(i, vals)}
                      placeholder="Type a value, press Enter"
                      ariaLabel={`Values for ${opt.name}`}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="h-7 w-7 shrink-0"
                      onClick={() => removeOption(i)}
                      aria-label={`Remove option ${opt.name}`}
                      title="Remove option"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
                {options.length < 3 ? (
                  <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-[11px]" onClick={addOption} aria-label="Add option">
                    <Plus className="h-3.5 w-3.5" /> Add option
                  </Button>
                ) : (
                  <span className="text-[10px] text-muted-foreground">Shopify allows up to 3 options per product.</span>
                )}
              </div>
              {hasVariants ? (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {variants.length} variant{variants.length === 1 ? '' : 's'}
                  </p>
                <div className="max-h-[92px] overflow-auto rounded-md border">
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="border-b bg-muted/40 text-left text-[10px] uppercase tracking-wide text-muted-foreground">
                        <th className="px-1.5 py-0.5 font-medium">Variant</th>
                        <th className="px-1.5 py-0.5 font-medium">Add to price (₹)</th>
                        <th className="px-1.5 py-0.5 font-medium">Stock (pcs)</th>
                        <th className="px-1.5 py-0.5 font-medium">SKU</th>
                      </tr>
                    </thead>
                    <tbody>
                      {variants.map((v, i) => (
                        <tr key={v.title} className="border-b last:border-b-0">
                          <td className="px-1.5 py-0.5 font-medium text-foreground">{v.title}</td>
                          <td className="px-1.5 py-0.5">
                            <Input
                              type="number"
                              step="0.01"
                              min={0}
                              value={v.price}
                              onChange={(e) => setVariantField(i, 'price', e.target.value)}
                              aria-label={`Additional price for ${v.title}`}
                              placeholder="0"
                              className="h-6 w-20 px-1 text-[11px]"
                            />
                          </td>
                          <td className="px-1.5 py-0.5">
                            <Input
                              type="number"
                              step="1"
                              min={0}
                              value={v.stock}
                              onChange={(e) => setVariantField(i, 'stock', e.target.value)}
                              aria-label={`Stock for ${v.title}`}
                              className="h-6 w-16 px-1 text-[11px]"
                            />
                          </td>
                          <td className="px-1.5 py-0.5">
                            <Input
                              value={v.sku}
                              onChange={(e) => setVariantField(i, 'sku', e.target.value)}
                              aria-label={`SKU for ${v.title}`}
                              className="h-6 w-40 px-1 font-mono text-[11px]"
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-md border px-2 py-1 text-[11px]">
              <label className="flex items-center gap-1.5">
                <Switch checked={form.trackInventory} onCheckedChange={(v) => set('trackInventory', v)} />
                Track inventory
              </label>
              <label className="flex items-center gap-1.5">
                <Switch checked={form.chargeOnTax} onCheckedChange={(v) => set('chargeOnTax', v)} />
                Charge on tax
              </label>
              <label className="flex items-center gap-1.5">
                <Switch checked={form.pushToShopify} onCheckedChange={(v) => set('pushToShopify', v)} />
                Push to Shopify
              </label>
            </div>
          </SectionCard>

          <SectionCard title="Re-Pack &amp; storage">
            <div className={GRID}>
              <Field label="Unit type" className="col-span-3">
                <Select
                  value={form.unitType}
                  onValueChange={(v) => set('unitType', v === 'big' || v === 'middle' ? v : 'small')}
                  options={[{ value: 'small', label: 'Small' }, { value: 'middle', label: 'Middle' }, { value: 'big', label: 'Big' }]}
                  className={CONTROL}
                />
              </Field>
              <Field label="Big unit" className="col-span-3">
                <Input value={form.bigUnit} onChange={(e) => set('bigUnit', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Middle unit" className="col-span-3">
                <Input value={form.middleUnit} onChange={(e) => set('middleUnit', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Small unit" className="col-span-3">
                <Input value={form.smallUnit} onChange={(e) => set('smallUnit', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Conversion factor" className="col-span-3">
                <Input value={form.conversion} onChange={(e) => set('conversion', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Floor" className="col-span-3">
                <Input value={form.floor} onChange={(e) => set('floor', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Bin" className="col-span-3">
                <Input value={form.bin} onChange={(e) => set('bin', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Shelf" className="col-span-3">
                <Input value={form.shelf} onChange={(e) => set('shelf', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Weight (g)" className="col-span-3">
                <Input type="number" step="0.01" value={form.grossWeight} onChange={(e) => set('grossWeight', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Height" className="col-span-3">
                <Input value={form.height} onChange={(e) => set('height', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Width" className="col-span-3">
                <Input value={form.width} onChange={(e) => set('width', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Length" className="col-span-3">
                <Input value={form.length} onChange={(e) => set('length', e.target.value)} className={CONTROL} />
              </Field>
            </div>
          </SectionCard>

          <SectionCard title="Reorder">
            <div className={GRID}>
              <Field label="Reorder level" className="col-span-2">
                <Input type="number" step="1" value={form.reorderLevel} onChange={(e) => set('reorderLevel', e.target.value)} className={CONTROL} />
              </Field>
              {hasVariants ? (
                <Field label="Stock (from variants)" className="col-span-3">
                  <Input
                    type="number"
                    step="1"
                    value={variants.reduce((a, v) => a + Math.max(0, Math.floor(parseInt(v.stock, 10) || 0)), 0)}
                    disabled
                    className={CONTROL}
                  />
                </Field>
              ) : mode === 'edit' ? (
                <Field label="Stock (pcs)" className="col-span-3">
                  {levelDraft.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {levelDraft.map((row, i) => (
                        <div key={row.locationId} className="flex items-center gap-1">
                          <span className="max-w-[80px] truncate text-[10px] text-muted-foreground">{row.name}</span>
                          <Input
                            type="number"
                            min={0}
                            step="1"
                            aria-label={`Stock at ${row.name}`}
                            className="h-7 w-16 px-1 text-[11px]"
                            value={row.value}
                            onChange={(e) =>
                              setLevelDraft((prev) => prev.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))
                            }
                          />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Input type="number" step="1" value={form.stock} disabled className={CONTROL} />
                  )}
                </Field>
              ) : (
                <Field label="Opening stock (pcs)" className="col-span-2">
                  <Input type="number" step="1" value={form.stock} onChange={(e) => set('stock', e.target.value)} className={CONTROL} />
                </Field>
              )}
              <div className="col-span-4 flex items-center gap-4">
                <label className={CHECK_LABEL}>
                  <input type="checkbox" className={CHECK} checked={form.outOfStock} onChange={(e) => set('outOfStock', e.target.checked)} /> Out of stock
                </label>
                <label className={CHECK_LABEL}>
                  <input type="checkbox" className={CHECK} checked={form.topDeals} onChange={(e) => set('topDeals', e.target.checked)} /> Top deals
                </label>
              </div>
            </div>
            {mode === 'edit' && !hasVariants ? (
              <p className="text-[10px] leading-tight text-muted-foreground">
                Saved as a count correction in that location's stock ledger. Use Stock Transfer to move stock between locations.
              </p>
            ) : null}
          </SectionCard>

          <SectionCard title="Others">
            <div className={GRID}>
              <Field label="P.Depend type" className="col-span-2">
                <Input value={form.pDepend} onChange={(e) => set('pDepend', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Bill type" className="col-span-2">
                <Input value={form.billType} onChange={(e) => set('billType', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Weigh. scale" className="col-span-2">
                <Select value={form.weighScale ? 'yes' : 'no'} onValueChange={(v) => set('weighScale', v === 'yes')} options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]} className={CONTROL} />
              </Field>
              <Field label="Status" className="col-span-2">
                <Select
                  value={form.recordStatus}
                  onValueChange={(v) => set('recordStatus', v === 'inactive' ? 'inactive' : 'active')}
                  options={[{ value: 'active', label: 'REGULAR' }, { value: 'inactive', label: 'INACTIVE' }]}
                  className={CONTROL}
                />
              </Field>
              <Field label="Decimal req" className="col-span-1">
                <Input value={form.decimalReq} onChange={(e) => set('decimalReq', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Agent com" className="col-span-2">
                <Input value={form.agentCom} onChange={(e) => set('agentCom', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Points" className="col-span-1">
                <Input value={form.points} onChange={(e) => set('points', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Tag number" className="col-span-2">
                <Select value={form.tagNumber ? 'yes' : 'no'} onValueChange={(v) => set('tagNumber', v === 'yes')} options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]} className={CONTROL} />
              </Field>
              <label className={cn(CHECK_LABEL, 'col-span-2')}>
                <input type="checkbox" className={CHECK} checked={form.ptsReq} onChange={(e) => set('ptsReq', e.target.checked)} /> Pts req
              </label>
            </div>
          </SectionCard>

          <SectionCard title="Price">
            <div className={GRID}>
              {!isFixed ? (
                <div className="col-span-12 flex items-center gap-2">
                  <input
                    id="piece-rate-product"
                    type="checkbox"
                    checked={form.pieceRateProduct}
                    onChange={(e) => setPieceRate(e.target.checked)}
                    className={cn(CHECK, 'cursor-pointer')}
                  />
                  <Label htmlFor="piece-rate-product" className="cursor-pointer text-[11px] font-medium">
                    Piece Rate Product
                  </Label>
                  <span className="hidden text-[10px] text-muted-foreground xl:inline">
                    Price at a fixed rate per piece instead of the silver-rate calculation.
                  </span>
                  {form.pieceRateProduct ? (
                    <div className="ml-auto flex items-center gap-1.5">
                      <span className="whitespace-nowrap text-[10px] text-muted-foreground">Fixed Piece Rate (₹)</span>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        value={form.fixedPieceRate}
                        onChange={(e) => setFixedPieceRate(e.target.value)}
                        placeholder="e.g. 450"
                        className={cn(CONTROL, 'w-24')}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
              <Field label="Stone weight (g)" className="col-span-2">
                <Input type="number" step="0.01" value={form.stoneWeight} onChange={(e) => set('stoneWeight', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Net weight (g)" className="col-span-2">
                <Input aria-label="Net weight" type="number" step="0.01" value={form.netWeight} onChange={(e) => setPricing('netWeight', e.target.value)} className={CONTROL} />
              </Field>
              <Field label={isFixed || isPieceRate ? 'Silver rate (₹/g)' : 'Silver rate (₹/g) *'} className="col-span-2">
                <Input aria-label="Silver rate" type="number" step="0.01" value={form.silverRate} onChange={(e) => setPricing('silverRate', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Making charge (₹/g)" className="col-span-2">
                <Input aria-label="Making charge" type="number" step="0.01" value={form.makingCharge} onChange={(e) => setPricing('makingCharge', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="GST %" className="col-span-2">
                <Input type="number" step="0.1" value={form.gst} onChange={(e) => setPricing('gst', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Selling price (₹)" className="col-span-2">
                <Input
                  aria-label="Selling price"
                  type="number"
                  step="0.01"
                  value={form.sellingPrice}
                  onChange={(e) => set('sellingPrice', e.target.value)}
                  disabled={sellingLocked}
                  placeholder={isPieceRate ? 'Fixed piece rate' : hasAutoPrice ? 'Auto-calculated' : 'Enter price'}
                  className={CONTROL}
                />
              </Field>
              <Field label="Compare-at price (₹)" className="col-span-2">
                <Input type="number" step="0.01" value={form.compareAtPrice} onChange={(e) => set('compareAtPrice', e.target.value)} placeholder="Optional strikethrough" className={CONTROL} />
              </Field>
              <Field label="M.R.P" className="col-span-2">
                <Input type="number" step="0.01" value={form.mrp} onChange={(e) => set('mrp', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Pur base cost / excl. tax" className="col-span-2">
                <Input type="number" step="0.01" value={form.costPrice} onChange={(e) => set('costPrice', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Avg pur cost / incl. tax" className="col-span-2">
                <Input
                  value={form.costPrice && form.gst ? String(Math.round(parseFloat(form.costPrice) * (1 + (parseFloat(form.gst) || 0) / 100) * 100) / 100) : ''}
                  readOnly
                  placeholder="Cost plus tax"
                  className={CONTROL}
                />
              </Field>
              <Field label="M.R.P margin (min %)" className="col-span-2">
                <Input value={form.mrpMargin} onChange={(e) => set('mrpMargin', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Sales margin (min %)" className="col-span-2">
                <Input value={form.salesMargin} onChange={(e) => set('salesMargin', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Wh.sale margin (in %)" className="col-span-2">
                <Input value={form.whMargin} onChange={(e) => set('whMargin', e.target.value)} className={CONTROL} />
              </Field>
              <Field label="Wh sales rate" className="col-span-2">
                <Input value={form.whRate} onChange={(e) => set('whRate', e.target.value)} className={CONTROL} />
              </Field>
              <div className="col-span-6 flex h-7 items-center gap-4 text-[11px]">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="purchase-by" checked={form.purchaseBy === 'mrp'} onChange={() => set('purchaseBy', 'mrp')} />
                  Purchase by MRP
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="purchase-by" checked={form.purchaseBy === 'cost'} onChange={() => set('purchaseBy', 'cost')} />
                  Purchase by cost
                </label>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
              <label className="flex items-center gap-1.5"><input type="checkbox" className={CHECK} checked={form.rateValidation} onChange={(e) => set('rateValidation', e.target.checked)} /> Rate validation</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" className={CHECK} checked={form.multiPrice} onChange={(e) => set('multiPrice', e.target.checked)} /> Multi price</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" className={CHECK} checked={form.fixedMargin} onChange={(e) => set('fixedMargin', e.target.checked)} /> Fixed margin</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" className={CHECK} checked={form.batchExpiry} onChange={(e) => set('batchExpiry', e.target.checked)} /> Batch / expiry</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" className={CHECK} checked={form.looseItem} onChange={(e) => set('looseItem', e.target.checked)} /> Loose item</label>
            </div>
            {isFixed ? (
              <p className="text-[10px] leading-tight text-muted-foreground">
                Fixed price — entered manually and saved as-is: silver rate, net weight and making charges never calculate it.
              </p>
            ) : isPieceRate ? (
              pieceRateValid ? (
                <p className="text-[10px] leading-tight text-muted-foreground">
                  Fixed piece rate <span className="font-semibold text-foreground">₹{pieceRateNum.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</span> per piece is used as the selling price.
                </p>
              ) : (
                <p className="text-[10px] leading-tight text-muted-foreground">
                  Enter a fixed piece rate to price this product.
                </p>
              )
            ) : hasAutoPrice ? (
              <p className="text-[10px] leading-tight text-muted-foreground">
                Auto price from rate × net weight + making + GST: <span className="font-semibold text-foreground">₹{computed.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</span>
              </p>
            ) : (
              <p className="text-[10px] leading-tight text-muted-foreground">Enter net weight and silver rate to auto-calculate the selling price.</p>
            )}
          </SectionCard>
        </div>

    </AppDialog>
  )
}
