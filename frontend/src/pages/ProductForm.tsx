import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  ArrowLeftRight,
  ArrowUpDown,
  Box,
  Calculator,
  Copy,
  Eraser,
  Gem,
  Grid2x2,
  Hammer,
  ImagePlus,
  IndianRupee,
  Layers,
  Link2,
  List,
  Loader2,
  Percent,
  Ruler,
  Save,
  Scale,
  Shield,
  Star,
  Tag,
  Trash2,
  User,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { SupplierPicker } from '@/components/ui/supplier-picker'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/confirm'
import { dbApi, formatApiError, shopifyApi, uploadsApi } from '@/lib/api'
import { useAuth } from '@/auth/auth-context'
import { useSilverRate } from '@/lib/silver-rate-context'
import { categoryCode, generateVariantSku } from '@/lib/productCodes'
import { code128Svg } from '@/lib/barcodeSvg'
import { computeProductFormPricing, pricingMoneyText, pricingPercentText } from '@/lib/productFormPricing'
import { variantAddOn } from '@/lib/productVariants'
import { additiveVariantSalePrice } from '@/lib/variantSalePricing'
import { cn } from '@/lib/utils'
import type { Product, ProductCategory, ProductOption, ProductSetup, ProductVariant, Supplier } from '@/types'

/** The two top-level pricing sections (same values the API validates). */
const SECTIONS = ['Silver Jewels', 'Other Product'] as const
type Section = (typeof SECTIONS)[number]

const SILVER_COLLECTION_ID = 'COL-SILVER-JEWELS'
const OTHER_COLLECTION_ID = 'COL-OTHER-PRODUCTS'
/** Sentinel option value that opens the inline add category box. */
const CATEGORY_ADD_VALUE = '__add_new_category__'

interface FormState {
  name: string
  description: string
  huid: string
  purity: string
  stoneWeight: string
  silverRate: string
  localLanguage: string
  shortName: string
  pDependType: string
  modelNo: string
  subCategory: string
  brandName: string
  vendor: string
  tax: string
  cess: string
  adlCs: string
  hsn: string
  purchaseBy: 'mrp' | 'cost'
  purBaseCost: string
  mrpMargin: string
  mrp: string
  salesMargin: string
  salesRate: string
  wholesaleMargin: string
  wholesaleRate: string
  rateValidation: boolean
  multiPrice: boolean
  fixedMargin: boolean
  batchExpiry: boolean
  looseItem: boolean
  weighScale: 'yes' | 'no'
  unitType: 'small' | 'middle' | 'big'
  bigUnit: string
  middleUnit: string
  smallUnit: string
  conversionBig: string
  conversionMiddle: string
  floor: string
  bin: string
  storageSection: string
  shelf: string
  weight: string
  height: string
  width: string
  length: string
  nettWeight: string
  billType: string
  stockStatus: 'REGULAR' | 'INACTIVE'
  ecomm: 'yes' | 'no'
  decimalRequired: string
  tagNumber: 'yes' | 'no'
  outOfStock: boolean
  topDeals: boolean
  agentCommission: string
  points: string
  pointsRequired: boolean
  reorderLevel: string
}

/** One option definition on the form (values are comma-separated text). */
interface OptionDraft {
  name: string
  values: string
}

/** One editable option-value combination (Shopify-style variant row). */
interface VariantDraft {
  id?: string
  title: string
  optionValues: string[]
  sku: string
  barcode?: string
  weight: string
  makingCharge: string
  /** ADDITIONAL amount over the base selling price (₹); filled from Total price. */
  price: string
  stock: string
}

function parseOptionValues(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of String(text ?? '').split(',')) {
    const value = raw.trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

function emptyForm(): FormState {
  return {
    name: '',
    description: '',
    huid: '',
    purity: '92.5',
    stoneWeight: '',
    silverRate: '',
    localLanguage: '',
    shortName: '',
    pDependType: 'STANDARD',
    modelNo: '',
    subCategory: '',
    brandName: '',
    vendor: '',
    tax: '3',
    cess: '',
    adlCs: '',
    hsn: '71131130',
    purchaseBy: 'mrp',
    purBaseCost: '',
    mrpMargin: '',
    mrp: '',
    salesMargin: '',
    salesRate: '',
    wholesaleMargin: '',
    wholesaleRate: '',
    rateValidation: true,
    multiPrice: false,
    fixedMargin: false,
    batchExpiry: false,
    looseItem: false,
    weighScale: 'no',
    unitType: 'small',
    bigUnit: '',
    middleUnit: '',
    smallUnit: 'PCS',
    conversionBig: '',
    conversionMiddle: '',
    floor: '',
    bin: '',
    storageSection: '',
    shelf: '',
    weight: '',
    height: '',
    width: '',
    length: '',
    nettWeight: '',
    billType: 'P',
    stockStatus: 'REGULAR',
    ecomm: 'no',
    decimalRequired: '3',
    tagNumber: 'no',
    outOfStock: false,
    topDeals: false,
    agentCommission: '',
    points: '',
    pointsRequired: false,
    reorderLevel: '5',
  }
}

const str = (value: number | null | undefined): string => (value == null ? '' : String(value))
const num = (value: string): number | null => {
  const text = value.trim()
  if (!text) return null
  const n = Number(text)
  return Number.isFinite(n) ? n : null
}

/** Field order for Enter-to-next: left column, then right column. */
const ENTER_FIELD_ORDER = [
  'copy', 'name', 'category', 'subCategory', 'brand', 'vendor', 'netWeight', 'silverRate',
  'makingCharge', 'gst', 'purBaseCost', 'avgPurCost', 'sellingPrice', 'salesMargin', 'mrp', 'mrpMargin',
  'hsn', 'huid', 'height', 'width', 'length', 'purity', 'unitType', 'unit', 'pieceRate', 'options',
] as const

/** Controls that can take focus inside an Enter field wrapper. */
const ENTER_CONTROL_SELECTOR =
  'input:not([type="file"]):not([type="hidden"]), select, textarea, button[role="switch"], button[aria-haspopup="menu"]'

function isUsableEnterField(el: HTMLElement): boolean {
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement || el instanceof HTMLButtonElement) {
    if (el.disabled) return false
  }
  if (el.getAttribute('aria-disabled') === 'true' || el.tabIndex < 0) return false
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return false
  const style = window.getComputedStyle(el)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

/** Visible, enabled fields in the fixed Enter order; hidden or disabled fields are skipped. */
function enterFieldsIn(root: HTMLElement): HTMLElement[] {
  const fields: HTMLElement[] = []
  for (const name of ENTER_FIELD_ORDER) {
    const wrapper = root.querySelector<HTMLElement>(`[data-enter-field="${name}"]`)
    if (!wrapper) continue
    if (name === 'options') {
      const inner = Array.from(wrapper.querySelectorAll<HTMLElement>('input, select, textarea')).filter(isUsableEnterField)
      if (inner.length > 0) {
        fields.push(...inner)
      } else {
        const addButton = wrapper.querySelector<HTMLElement>('button')
        if (addButton && isUsableEnterField(addButton)) fields.push(addButton)
      }
      continue
    }
    const control = wrapper.matches(ENTER_CONTROL_SELECTOR)
      ? wrapper
      : wrapper.querySelector<HTMLElement>(ENTER_CONTROL_SELECTOR)
    if (control && isUsableEnterField(control)) fields.push(control)
  }
  return fields
}

function sectionOf(product: Product): Section {
  if (product.category === 'Other Product' || product.category === 'Silver Jewels') return product.category
  return product.collectionId === OTHER_COLLECTION_ID ? 'Other Product' : 'Silver Jewels'
}

function fromProduct(product: Product): FormState {
  const setup: ProductSetup = product.setup ?? ({} as ProductSetup)
  return {
    ...emptyForm(),
    name: product.name,
    description: product.description ?? '',
    huid: product.huid ?? '',
    purity: product.purity != null ? String(product.purity) : '92.5',
    stoneWeight: str(product.stoneWeight),
    silverRate: product.silverRate != null ? String(product.silverRate) : '',
    localLanguage: setup.localLanguage ?? '',
    shortName: setup.shortName ?? '',
    pDependType: setup.pDependType || 'STANDARD',
    modelNo: setup.modelNo ?? '',
    subCategory: setup.subCategory ?? '',
    brandName: setup.brandName ?? '',
    vendor: product.vendor ?? '',
    tax: str(product.gst === 0 ? 0 : product.gst) || '3',
    cess: str(setup.cess),
    adlCs: str(setup.additionalCessAmount),
    hsn: product.hsn ?? '',
    purchaseBy: setup.purchaseBy ?? 'mrp',
    purBaseCost: str(product.setup?.purBaseCost ?? product.costPrice),
    mrpMargin: str(setup.mrpMargin),
    mrp: str(setup.mrp ?? product.compareAtPrice),
    salesMargin: str(setup.salesMargin),
    salesRate: str(product.sellingPrice),
    wholesaleMargin: str(setup.wholesaleMargin),
    wholesaleRate: str(setup.wholesaleRate),
    rateValidation: setup.rateValidation ?? true,
    multiPrice: setup.multiPrice ?? false,
    fixedMargin: setup.fixedMargin ?? false,
    batchExpiry: setup.batchExpiry ?? false,
    looseItem: setup.looseItem ?? false,
    weighScale: setup.weighScaleIntegration ? 'yes' : 'no',
    unitType: setup.unitType ?? 'small',
    bigUnit: setup.bigUnit ?? '',
    middleUnit: setup.middleUnit ?? '',
    smallUnit: setup.smallUnit || 'PCS',
    conversionBig: str(setup.conversionBig),
    conversionMiddle: str(setup.conversionMiddle),
    floor: setup.floor ?? '',
    bin: setup.bin ?? '',
    storageSection: setup.storageSection ?? '',
    shelf: setup.shelf ?? '',
    weight: str(product.grossWeight),
    height: str(setup.height),
    width: str(setup.width),
    length: str(setup.length),
    nettWeight: str(product.netWeight),
    billType: setup.billType || 'P',
    stockStatus: product.status === 'inactive' ? 'INACTIVE' : 'REGULAR',
    ecomm: setup.ecommEnabled ? 'yes' : 'no',
    decimalRequired: str(setup.decimalRequired) || '3',
    tagNumber: setup.tagNumber ? 'yes' : 'no',
    outOfStock: setup.outOfStock ?? false,
    topDeals: setup.topDeals ?? false,
    agentCommission: str(setup.agentCommission),
    points: str(setup.points),
    pointsRequired: setup.pointsRequired ?? false,
    reorderLevel: str(product.reorderLevel) || '5',
  }
}

/** Controls in the preview: tall, rounded, with a leading icon. */
const CONTROL = 'h-10 rounded-lg border-border bg-white !pl-9 pr-3 text-[13px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none'

function Field({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn('min-w-0', className)}>
      <span className="mb-1.5 block text-[12px] font-medium leading-[1.25] text-[#1d2b27]">{label}</span>
      {children}
    </div>
  )
}

function IconSlot({ icon: Icon }: { icon: typeof Box }) {
  return <Icon className="pointer-events-none absolute left-3 top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 text-primary" />
}

/** Selling price from net weight, silver rate, making charge and GST. Empty when net weight or silver rate is missing. */
function autoSellingPrice(netText: string, rateText: string, makingText: string, gstText: string): string {
  if (!netText.trim() || !rateText.trim()) return ''
  const net = Number(netText)
  const rate = Number(rateText)
  const making = makingText.trim() === '' ? 0 : Number(makingText)
  const gst = gstText.trim() === '' ? 0 : Number(gstText)
  if (![net, rate, making, gst].every(Number.isFinite) || net <= 0 || rate <= 0) return ''
  const base = net * rate + net * making
  return (Math.round(base * (1 + gst / 100) * 100) / 100).toFixed(2)
}

/** Base code + "-" + option value(s) in upper case. */
function makeVariantSku(baseCode: string, optionValues: string[]): string {
  const base = baseCode.trim().toUpperCase()
  const suffix = optionValues.map((v) => v.trim().toUpperCase()).filter(Boolean).join('-')
  return base && suffix ? `${base}-${suffix}` : ''
}

/** (Weight × Silver rate + Making charge) × (1 + GST % ÷ 100), rounded to 2 decimals. */
function variantTotalPrice(weightText: string, makingText: string, rateText: string, gstText: string): string {
  if (!rateText.trim()) return '—'
  const weight = weightText.trim() === '' ? 0 : Number(weightText)
  const rate = Number(rateText)
  const making = makingText.trim() === '' ? 0 : Number(makingText)
  const gst = gstText.trim() === '' ? 0 : Number(gstText)
  if (![weight, rate, making, gst].every(Number.isFinite)) return '—'
  const total = (rate + making) * Math.max(0, weight) * (1 + gst / 100)
  return (Math.round(total * 100) / 100).toFixed(2)
}

function variantFinalPrice(
  parentWeight: string,
  parentMaking: string,
  variantWeight: string,
  variantMaking: string,
  rateText: string,
  gstText: string,
): string {
  if (!rateText.trim()) return '—'
  const priced = additiveVariantSalePrice({
    silverRate: rateText,
    gstRate: gstText.trim() === '' ? 3 : gstText,
    parentWeight: parentWeight.trim() === '' ? 0 : parentWeight,
    parentMaking: parentMaking.trim() === '' ? 0 : parentMaking,
    variantWeight: variantWeight.trim() === '' ? 0 : variantWeight,
    variantMaking: variantMaking.trim() === '' ? 0 : variantMaking,
  })
  return priced.unitTotal.toFixed(2)
}

function firstNumberError(form: FormState, makingChargeText = ''): string | null {
  const checks: Array<[string, string, number, number]> = [
    ['Pur base cost', form.purBaseCost, 0, 1_000_000_000],
    // Margin fields are computed and may legitimately be negative when a
    // product sells below cost; the form warns instead of blocking the save.
    ['M.R.P', form.mrp, 0, 1_000_000_000],
    ['Wh sales rate', form.wholesaleRate, 0, 1_000_000_000],
    ['Cess %', form.cess, 0, 100],
    ['Adl.Cs.Amt', form.adlCs, 0, 1_000_000_000],
    ['Weight', form.weight, 0, 1_000_000],
    ['Height', form.height, 0, 1_000_000],
    ['Width', form.width, 0, 1_000_000],
    ['Length', form.length, 0, 1_000_000],
    ['Nett weight', form.nettWeight, 0, 1_000_000],
    ['Making charge', makingChargeText, 0, 1_000_000],
    ['Purity %', form.purity, 0, 100],
    ['Stone weight', form.stoneWeight, 0, 1_000_000],
    ['Silver rate', form.silverRate, 0, 1_000_000],
    ['Agent com %', form.agentCommission, 0, 100],
    ['Points', form.points, 0, 100_000_000],
    ['Reorder level', form.reorderLevel, 0, 1_000_000_000],
  ]
  for (const [label, raw, min, max] of checks) {
    const text = raw.trim()
    if (!text) continue
    const n = Number(text)
    if (!Number.isFinite(n)) return `${label} must be a number`
    if (n < min || n > max) return `${label} must be between ${min} and ${max}`
  }
  for (const [label, raw] of [
    ['Conversion factor big', form.conversionBig],
    ['Conversion factor mid', form.conversionMiddle],
  ] as const) {
    const text = raw.trim()
    if (!text) continue
    const n = Number(text)
    if (!Number.isFinite(n) || n <= 0) return `${label} must be greater than 0`
  }
  const decimal = form.decimalRequired.trim()
  if (decimal) {
    const n = Number(decimal)
    if (!Number.isInteger(n) || n < 0 || n > 6) return 'Decimal req must be a whole number between 0 and 6'
  }
  return null
}

/**
 * The Products section's full-page Product Setup screen — one shared layout for
 * Add (`/products/new`) and Edit (`/products/:id/edit`), in the app's teal
 * theme. Saves through the existing products API; everything the catalogue
 * columns do not carry is the validated `products.setup` value.
 */
export default function ProductFormPage() {
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { hasPagePermission } = useAuth()
  const { rate: managedSilverRate } = useSilverRate()
  const editing = Boolean(id)
  // The route only checks module view; creating and editing need their own
  // grants, exactly as the API enforces.
  const canSave = editing ? hasPagePermission('/products', 'edit') : hasPagePermission('/products/new', 'create')
  const copyId = searchParams.get('copy')

  const [form, setForm] = useState<FormState>(emptyForm)
  const [section, setSection] = useState<Section>('Silver Jewels')
  const [collection, setCollection] = useState('')
  const [categoryId, setCategoryId] = useState('')
  // Unit dropdowns show their placeholder until the user picks an option or a saved product loads.
  const [unitTypePicked, setUnitTypePicked] = useState(false)
  const [unitPicked, setUnitPicked] = useState(false)
  // True while the silver rate box holds the auto-filled rate; false after the user types.
  const [silverRateAuto, setSilverRateAuto] = useState(true)
  const [supplierId, setSupplierId] = useState('')
  const [images, setImages] = useState<string[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(editing)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [uploading, setUploading] = useState(false)
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [suppliersLoading, setSuppliersLoading] = useState(true)
  const [suppliersError, setSuppliersError] = useState('')
  const [suppliersReload, setSuppliersReload] = useState(0)
  const [categories, setCategories] = useState<ProductCategory[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [sku, setSku] = useState('')
  const [skuLoading, setSkuLoading] = useState(false)
  const [barcode, setBarcode] = useState('')
  // Product controls wired through the save payload.
  const [makingCharge, setMakingCharge] = useState('')
  const [trackInventory, setTrackInventory] = useState(true)
  const [chargeOnTax, setChargeOnTax] = useState(true)
  const [pushToShopify, setPushToShopify] = useState(true)
  const [imageUrl, setImageUrl] = useState('')
  const [savedAvgPurCost, setSavedAvgPurCost] = useState<number | null>(null)
  const [savedCostPrice, setSavedCostPrice] = useState<number | null>(null)
  const [pieceRateOn, setPieceRateOn] = useState(false)
  const [pieceRate, setPieceRate] = useState('')
  // Product type: false = Options & Variants, true = Adjustable Size.
  // Adjustable Size hides the Options & variants box, saves no options or
  // variants, and sets the product size to Free Size.
  const [adjustableSize, setAdjustableSize] = useState(false)
  // Small add box under the Category dropdown: new category name + SKU prefix.
  const [categoryAddOpen, setCategoryAddOpen] = useState(false)
  const [categoryAddName, setCategoryAddName] = useState('')
  const [categoryAddPrefix, setCategoryAddPrefix] = useState('')
  const [categoryAddTouched, setCategoryAddTouched] = useState(false)
  const [categoryAddSaving, setCategoryAddSaving] = useState(false)
  const [categoryAddError, setCategoryAddError] = useState('')
  // Shopify-style options + the variant table derived from their values.
  const [options, setOptions] = useState<OptionDraft[]>([])
  const [variants, setVariants] = useState<VariantDraft[]>([])
  // Remembers whether the loaded product had options, so removing them all on
  // edit can clear the parent's option definitions too.
  const hadOptions = useRef(false)
  // The parent SKU variant codes were last derived from (refresh on category
  // change without touching a code the user typed themselves).
  const autoParentSku = useRef('')
  // True after Copy from existing: the form holds the source codes until the
  // user changes the product name. Then the barcode follows the new SKU.
  const copyCodeRef = useRef(false)
  // Name of the copied source, to detect a name change.
  const copySourceName = useRef('')
  // True once a name change has minted a new SKU for the copy.
  const copySkuMinted = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const skuRequest = useRef(0)
  const salesMarginTyped = useRef(false)
  const mrpMarginTyped = useRef(false)
  const marginInputs = useRef<{ selling: number | null; cost: number | null; mrp: number | null } | null>(null)
  // True after the user types a selling price. Cleared when net weight, silver rate or making charge changes.
  const sellingPriceTyped = useRef(false)
  const formBodyRef = useRef<HTMLDivElement>(null)

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }))

  const pricingCollectionId = section === 'Other Product' ? OTHER_COLLECTION_ID : SILVER_COLLECTION_ID
  const categoryOptions = useMemo(
    () => categories.map((row) => ({ value: row.id, label: row.name })),
    [categories],
  )

  // Saved suppliers load with loading, empty and error states.
  useEffect(() => {
    let cancelled = false
    dbApi.getSuppliers()
      .then((rows) => {
        if (cancelled) return
        const list = Array.isArray(rows) ? rows.filter((row) => row?.id && row?.name?.trim()) : []
        setSuppliers(list)
        setSuppliersLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        setSuppliers([])
        setSuppliersError(formatApiError(err, 'Could not load suppliers'))
        setSuppliersLoading(false)
      })
    return () => { cancelled = true }
  }, [suppliersReload])

  // Reference data loads once per mount.
  useEffect(() => {
    dbApi.getProductCategories().then(setCategories).catch(() => setCategories([]))
    dbApi.getProducts().then(setProducts).catch(() => setProducts([]))
  }, [])

  // Silver rate fills from the managed rate shown in the top bar until the user types a value.
  const managedRateValue = managedSilverRate?.rate ?? null
  const autoSilverRate = managedRateValue == null ? null : managedRateValue.toFixed(2)
  useEffect(() => {
    if (autoSilverRate == null || !silverRateAuto) return
    if (form.silverRate === autoSilverRate) return
    queueMicrotask(() => {
      setForm((current) => ({ ...current, silverRate: autoSilverRate }))
    })
  }, [autoSilverRate, silverRateAuto, form.silverRate])

  const applyProduct = useCallback((product: Product) => {
    setForm(fromProduct(product))
    setSavedAvgPurCost(product.setup?.avgPurCost ?? null)
    setSavedCostPrice(product.costPrice ?? null)
    setSection(sectionOf(product))
    setCollection(product.collection ?? '')
    setCategoryId(product.categoryId ?? '')
    setSupplierId(product.supplierId ?? '')
    // The remote cover lives in the Image URL input; uploads/local paths stay
    // in the images list. A legacy row with only the cover column is kept as
    // the first image so editing never drops it.
    const cover = product.image ?? ''
    const remoteCover = /^https?:\/\//i.test(cover)
    const list = (Array.isArray(product.images) ? product.images : []).filter(
      (value): value is string =>
        typeof value === 'string' && value.trim() !== '' && !(remoteCover && value === cover),
    )
    if (list.length === 0 && cover && !remoteCover) list.push(cover)
    setImages(list)
    setSku(product.sku ?? '')
    // Existing barcodes are permanent: edit shows the saved value. A copy/new
    // form starts blank and asks the backend for a fresh proposal.
    setBarcode(editing ? (product.barcode ?? '') : '')
    setMakingCharge(product.makingCharge != null ? String(product.makingCharge) : '')
    setTrackInventory(product.trackInventory ?? true)
    setChargeOnTax(product.chargeOnTax ?? true)
    setPushToShopify(true)
    setImageUrl(remoteCover ? cover : '')
    setPieceRateOn(Boolean(product.pieceRateProduct))
    setPieceRate(product.fixedPieceRate != null && product.fixedPieceRate > 0 ? String(product.fixedPieceRate) : '')
    setAdjustableSize(Boolean(product.setup?.adjustableSize || product.setup?.size === 'Free Size'))
    const opts = Array.isArray(product.options) ? product.options : []
    setOptions(
      opts.map((option) => ({
        name: option.name ?? '',
        values: Array.isArray(option.values) ? option.values.join(', ') : '',
      })),
    )
    setVariants([])
    hadOptions.current = opts.length > 0
    autoParentSku.current = product.sku ?? ''
    setUnitTypePicked(true)
    setUnitPicked(true)
    salesMarginTyped.current = false
    mrpMarginTyped.current = false
    // A loaded selling price stays until net weight, silver rate or making charge changes.
    sellingPriceTyped.current = true
    setError('')
  }, [editing])

  // Add: copy every detail of another product into this new form, except its
  // stock. The source SKU and barcode stay until the user changes the name;
  // variant SKUs follow the SKU that is shown.
  const copyFromProduct = useCallback(async (source: Product) => {
    if (editing) return
    copyCodeRef.current = true
    copySourceName.current = source.name
    copySkuMinted.current = false
    applyProduct(source)
    const shownSku = (source.sku ?? '').trim()
    setSku(shownSku)
    // Barcode no = SKU: the copied product shows the source SKU in both boxes.
    setBarcode(shownSku)
    autoParentSku.current = shownSku
    // Keep the copied silver rate instead of the managed-rate auto fill.
    setSilverRateAuto(false)
    // Stop pending auto SKU proposals from replacing the copied code.
    ++skuRequest.current
    setSkuLoading(false)
    try {
      const res = await dbApi.getProductVariants(source.id)
      const opts: ProductOption[] =
        Array.isArray(res.options) && res.options.length > 0
          ? res.options
          : Array.isArray(source.options)
            ? source.options
            : []
      setOptions(
        opts.map((option) => ({
          name: option.name ?? '',
          values: Array.isArray(option.values) ? option.values.join(', ') : '',
        })),
      )
      hadOptions.current = opts.length > 0
      setVariants(
        (res.variants ?? []).map((v: ProductVariant) => {
          const optionValues = Array.isArray(v.optionValues) ? v.optionValues : []
          return {
            title: v.title ?? v.name ?? '',
            optionValues,
            sku: makeVariantSku(shownSku, optionValues) || v.sku || '',
            barcode: '',
            weight: v.grossWeight != null ? String(v.grossWeight) : '',
            makingCharge: v.makingCharge != null ? String(v.makingCharge) : '',
            price: '0',
            stock: '0',
          }
        }),
      )
    } catch {
      // Variant read failed: keep the copied product and option definitions.
    }
  }, [editing, applyProduct])

  // Add: copy the product named in ?copy= once its row is in the catalogue
  // list. Guarded by a ref so a later list refresh cannot overwrite edits.
  const copyApplied = useRef(false)
  useEffect(() => {
    if (editing || !copyId || copyApplied.current) return
    const source = products.find((product) => product.id === copyId)
    if (!source) return
    copyApplied.current = true
    queueMicrotask(() => {
      void copyFromProduct(source)
    })
  }, [editing, copyId, products, copyFromProduct])

  // Edit: load the row from the catalogue API.
  useEffect(() => {
    if (!editing || !id) return
    let cancelled = false
    queueMicrotask(() => setLoading(true))
    dbApi
      .getProductById(id)
      .then(async (product) => {
        if (cancelled) return
        if (!product) {
          setError('That product no longer exists.')
          return
        }
        applyProduct(product)
        try {
          const res = await dbApi.getProductVariants(product.id)
          if (cancelled) return
          const opts: ProductOption[] =
            Array.isArray(res.options) && res.options.length > 0
              ? res.options
              : Array.isArray(product.options)
                ? product.options
                : []
          setOptions(
            opts.map((option) => ({
              name: option.name ?? '',
              values: Array.isArray(option.values) ? option.values.join(', ') : '',
            })),
          )
          hadOptions.current = opts.length > 0
          setVariants(
            (res.variants ?? []).map((v: ProductVariant) => ({
              id: v.id,
              title: v.title ?? v.name ?? '',
              optionValues: Array.isArray(v.optionValues) ? v.optionValues : [],
              sku: v.sku ?? '',
              barcode: v.barcode ?? '',
              weight: v.grossWeight != null ? String(v.grossWeight) : '',
              makingCharge: v.makingCharge != null ? String(v.makingCharge) : '',
              price: v.makingCharge != null ? String(v.sellingPrice ?? '') : String(variantAddOn(v)),
              stock: String(Math.max(0, Math.floor(Number(v.stock) || 0))),
            })),
          )
          autoParentSku.current = product.sku ?? ''
        } catch {
          // Variant read failed: keep the option definitions loaded above.
        }
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load the product')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [editing, id, applyProduct])

  // The footer's SKU is the code the backend mints for this category.
  // Barcode no = SKU, so both boxes get the same running-number code.
  const proposeSku = useCallback(async () => {
    if (editing || !collection || !categoryId) return
    const request = ++skuRequest.current
    setSkuLoading(true)
    try {
      const result = await dbApi.getNextSku(section, categoryId)
      if (skuRequest.current === request) {
        setSku(result.sku)
        setBarcode(result.sku)
      }
    } catch {
      if (skuRequest.current === request) {
        setSku('')
        setBarcode('')
      }
    } finally {
      if (skuRequest.current === request) setSkuLoading(false)
    }
  }, [editing, section, collection, categoryId])

  useEffect(() => {
    if (editing || copyCodeRef.current) return
    queueMicrotask(() => { void proposeSku() })
  }, [editing, proposeSku])

  const applyCategoryRow = (row: ProductCategory | undefined, nextId: string) => {
    setCategoryId(nextId)
    setCollection(row?.name ?? '')
    // The preview has no section switch. The chosen category's collection
    // still decides silver-rate versus fixed pricing, and the barcode prefix.
    setSection(row?.collectionId === OTHER_COLLECTION_ID ? 'Other Product' : 'Silver Jewels')
    setForm((current) => ({ ...current, subCategory: current.subCategory || row?.name || '' }))
  }

  const commitCategory = (nextId: string) => {
    applyCategoryRow(categories.find((item) => item.id === nextId), nextId)
  }

  const pickCategory = (value: string) => {
    if (value === CATEGORY_ADD_VALUE) {
      setCategoryAddError('')
      setCategoryAddTouched(false)
      setCategoryAddName('')
      setCategoryAddPrefix('')
      setCategoryAddOpen(true)
      return
    }
    setCategoryAddOpen(false)
    commitCategory(value)
  }

  const addCategory = async () => {
    const name = categoryAddName.trim()
    const prefix = categoryAddPrefix.trim().toUpperCase()
    if (!name) {
      setCategoryAddError('Category name is required')
      return
    }
    if (!/^[A-Z]{2,5}$/.test(prefix)) {
      setCategoryAddError('SKU prefix must be 2–5 letters (A–Z), e.g. BAG')
      return
    }
    setCategoryAddSaving(true)
    setCategoryAddError('')
    try {
      const created = await dbApi.createProductCategory({ name, prefix, collectionId: pricingCollectionId })
      setCategories((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)))
      setCategoryAddOpen(false)
      applyCategoryRow(created, created.id)
    } catch (e) {
      setCategoryAddError(e instanceof Error ? e.message : 'Could not save the category')
    } finally {
      setCategoryAddSaving(false)
    }
  }

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const list = Array.from(files).slice(0, 20 - images.length)
    if (list.length === 0) {
      setError('Maximum 20 images per product')
      return
    }
    const rejected = list.find((file) => file.type !== 'image/jpeg' && file.type !== 'image/png')
    if (rejected) {
      setError(`${rejected.name} is not a JPG or PNG image`)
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
      const result = await uploadsApi.uploadImages(dataUrls)
      setImages((current) => [...current, ...result.paths])
      if (result.errors?.length) setError(result.errors.join('; '))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Image upload failed')
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  /** One row per option value, keeping matching rows intact. */
  const syncVariantsWithOptions = (nextOptions: OptionDraft[], prev: VariantDraft[]) => {
    const byTitle = new Map(prev.map((v) => [v.title, v]))
    const used = new Set<VariantDraft>()
    const parentSku = sku.trim()
    const next: VariantDraft[] = []
    for (const option of nextOptions) {
      const name = option.name.trim() || 'Option'
      for (const value of parseOptionValues(option.values)) {
        const title = `${name} ${value}`
        const optionValues = [value]
        const variantSku = makeVariantSku(parentSku, optionValues)
        const titled = byTitle.get(title)
        const kept =
          (titled && !used.has(titled) ? titled : undefined) ??
          prev.find(
            (v) =>
              !used.has(v) &&
              v.optionValues.length === 1 &&
              v.optionValues[0].trim().toLowerCase() === value.toLowerCase(),
          )
        if (kept) {
          used.add(kept)
          next.push({ ...kept, title, optionValues, sku: variantSku })
        } else {
          next.push({
            title,
            optionValues,
            sku: variantSku,
            barcode: '',
            weight: '',
            makingCharge: '',
            price: '0',
            stock: '0',
          })
        }
      }
    }
    setVariants(next)
  }

  /** Every option named with at least one value, and no duplicate variant SKU. */
  const validateVariants = (parsedOptions: ProductOption[]): string | null => {
    for (const o of parsedOptions) {
      if (!o.name.trim()) return 'Every option needs a name (e.g. Size)'
      if (o.values.length === 0) return `Option “${o.name}” needs at least one value`
    }
    const seen = new Set<string>()
    const ownProductId = editing ? id : undefined
    for (const v of variants) {
      const variantSku = v.sku.trim().toUpperCase()
      if (!variantSku) continue
      if (seen.has(variantSku)) return `Duplicate variant SKU: ${v.sku}`
      seen.add(variantSku)
      const clash = products.find((p) => {
        if (p.id === ownProductId) return false
        if ((p.sku ?? '').trim().toUpperCase() === variantSku) return true
        return (p.variants ?? []).some((row) => (row.sku ?? '').trim().toUpperCase() === variantSku)
      })
      if (clash) return `Variant SKU ${v.sku} is already used by “${clash.name}”`
    }
    return null
  }

  const submit = async () => {
    if (savingRef.current) return
    const name = form.name.trim()
    if (!name) {
      setError('Product name is required')
      return
    }
    if (!collection || !categoryId) {
      setError('Choose a category — it determines the barcode')
      return
    }
    const taxText = form.tax.trim()
    const tax = taxText === '' ? 0 : Number(taxText)
    if (!Number.isFinite(tax) || tax < 0 || tax > 100) {
      setError('Tax % must be a number between 0 and 100')
      return
    }
    const makingText = makingCharge.trim()
    const makingValue = makingText === '' ? null : Number(makingText)
    if (makingText !== '' && (!Number.isFinite(makingValue) || (makingValue as number) < 0)) {
      setError('Making charge must be a number of 0 or more')
      return
    }
    const pieceRateValue = Number(pieceRate.trim())
    if (pieceRateOn && (!Number.isFinite(pieceRateValue) || pieceRateValue <= 0)) {
      setError('Piece rate must be greater than 0 when Piece Rate Product is enabled')
      return
    }
    const salesRate = Number(form.salesRate.trim())
    if (!pieceRateOn && (!Number.isFinite(salesRate) || salesRate <= 0)) {
      setError('Selling price must be greater than 0')
      return
    }
    const numberError = firstNumberError(form, makingCharge)
    if (numberError) {
      setError(numberError)
      return
    }

    // Adjustable size ON: ignore the option values and variants, so nothing
    // from the Options & variants box is saved.
    const parsedOptions: ProductOption[] = adjustableSize
      ? []
      : options.map((o) => ({
          name: o.name.trim(),
          values: parseOptionValues(o.values),
        }))
    const wantsVariants = parsedOptions.length > 0
    if (wantsVariants) {
      const variantError = validateVariants(parsedOptions)
      if (variantError) {
        setError(variantError)
        return
      }
      if (variants.length === 0) {
        setError('Add at least one value to each option so variants can be created')
        return
      }
    }

    const sellingPrice = pieceRateOn ? pieceRateValue : salesRate
    const setup: ProductSetup = {
      localLanguage: form.localLanguage.trim(),
      shortName: form.shortName.trim(),
      pDependType: form.pDependType.trim() || 'STANDARD',
      subCategory: form.subCategory.trim(),
      brandName: form.brandName.trim(),
      modelNo: form.modelNo.trim(),
      cess: num(form.cess),
      additionalCessAmount: num(form.adlCs),
      purchaseBy: form.purchaseBy,
      mrpMargin: num(form.mrpMargin),
      mrp: num(form.mrp),
      salesMargin: num(form.salesMargin),
      wholesaleMargin: num(form.wholesaleMargin),
      wholesaleRate: num(form.wholesaleRate),
      rateValidation: form.rateValidation,
      multiPrice: form.multiPrice,
      fixedMargin: form.fixedMargin,
      batchExpiry: form.batchExpiry,
      looseItem: form.looseItem,
      weighScaleIntegration: form.weighScale === 'yes',
      unitType: form.unitType,
      bigUnit: form.bigUnit.trim(),
      middleUnit: form.middleUnit.trim(),
      smallUnit: form.smallUnit.trim(),
      conversionBig: num(form.conversionBig),
      conversionMiddle: num(form.conversionMiddle),
      floor: form.floor.trim(),
      bin: form.bin.trim(),
      storageSection: form.storageSection.trim(),
      shelf: form.shelf.trim(),
      height: num(form.height),
      width: num(form.width),
      length: num(form.length),
      billType: form.billType.trim() || 'P',
      stockStatus: form.stockStatus,
      ecommEnabled: form.ecomm === 'yes',
      decimalRequired: form.decimalRequired.trim() ? Number(form.decimalRequired) : 3,
      tagNumber: form.tagNumber === 'yes',
      outOfStock: form.outOfStock,
      topDeals: form.topDeals,
      agentCommission: num(form.agentCommission),
      points: num(form.points),
      pointsRequired: form.pointsRequired,
      purBaseCost: num(form.purBaseCost),
      avgPurCost: savedAvgPurCost,
      adjustableSize,
      size: adjustableSize ? 'Free Size' : '',
    }

    const url = imageUrl.trim()
    const gallery = Array.from(
      new Set((url ? [url, ...images.filter((x) => x !== url)] : [...images]).filter(Boolean)),
    ).slice(0, 20)

    const body = {
      name,
      description: form.description.trim() || null,
      huid: form.huid.trim() || null,
      purity: num(form.purity),
      stoneWeight: num(form.stoneWeight),
      silverRate: num(form.silverRate),
      makingCharge: makingValue,
      category: section,
      collection,
      collectionId: pricingCollectionId,
      categoryId,
      supplier: form.vendor.trim() || null,
      supplierId: supplierId || null,
      vendor: form.vendor.trim() || null,
      gst: tax,
      hsn: form.hsn.trim() || null,
      costPrice: savedAvgPurCost != null ? savedCostPrice : num(form.purBaseCost),
      sellingPrice,
      pieceRateProduct: pieceRateOn,
      fixedPieceRate: pieceRateOn ? sellingPrice : null,
      compareAtPrice: num(form.mrp),
      trackInventory,
      chargeOnTax,
      image: gallery[0] ?? null,
      images: gallery.length > 0 ? gallery : null,
      grossWeight: num(form.weight),
      netWeight: num(form.nettWeight),
      reorderLevel: num(form.reorderLevel) ?? 5,
      status: form.stockStatus === 'REGULAR' ? 'active' : 'inactive',
      setup,
    }

    savingRef.current = true
    setSaving(true)
    setError('')
    try {
      let saved: Product
      if (editing && id) {
        // The SKU is immutable through an edit; the backend also ignores it.
        saved = await dbApi.update<Product>('products', id, body)
      } else {
        // A copy whose name is unchanged still shows the source SKU and
        // barcode. Those are unique, so the server mints new ones for the new
        // product instead of rejecting the save.
        const copyKeepsSourceCodes = copyCodeRef.current && !copySkuMinted.current
        saved = await dbApi.create<Product>('products', {
          ...body,
          shopifyStatus: 'not-listed',
          createdAt: new Date().toISOString(),
          ...(!copyKeepsSourceCodes && sku.trim() ? { sku: sku.trim() } : {}),
          ...(!copyKeepsSourceCodes && barcode.trim() ? { barcode: barcode.trim() } : {}),
        })
      }

      if (wantsVariants) {
        const taken = new Set<string>([
          (saved.sku ?? '').trim().toUpperCase(),
          ...products.map((p) => (p.sku ?? '').trim().toUpperCase()),
          ...products.flatMap((p) => (p.variants ?? []).map((v) => (v.sku ?? '').trim().toUpperCase())),
          ...variants.map((v) => v.sku.trim().toUpperCase()),
        ])
        const copyKeepsSourceCodes = copyCodeRef.current && !copySkuMinted.current
        const variantRows = variants.map((v) => {
          let variantSku = copyKeepsSourceCodes ? '' : v.sku.trim()
          if (!variantSku) {
            variantSku =
              makeVariantSku(saved.sku, v.optionValues) || generateVariantSku(saved.sku, v.optionValues, taken)
            taken.add(variantSku.toUpperCase())
          }
          const totalText = variantTotalPrice(v.weight, v.makingCharge, form.silverRate, form.tax)
          const total = totalText === '—' ? null : Number(totalText)
          // Store the ADD-ON price only (variant weight/making). The parent is
          // added at sale/push time and must never be written back here.
          const effective = total != null ? total : 0
          return {
            id: v.id,
            title: v.title,
            optionValues: v.optionValues,
            sku: variantSku,
            priceAdjustment: 0,
            sellingPrice: effective,
            grossWeight: num(v.weight) ?? 0,
            makingCharge: num(v.makingCharge) ?? 0,
            gst: num(form.tax) ?? undefined,
            stock: Math.max(0, Math.floor(parseInt(v.stock, 10) || 0)),
          }
        })
        const res = await dbApi.saveProductVariants(saved.id, {
          options: parsedOptions,
          variants: variantRows,
        })
        saved = { ...saved, stock: res.stock, options: res.options }
      } else if (editing && hadOptions.current) {
        // Options were removed — clear the parent's definitions so the product
        // goes back to being a simple (single-variant) product.
        saved = await dbApi.update<Product>('products', saved.id, { options: null })
      }

      let pushed = false
      if (pushToShopify) {
        // Best-effort: a Shopify outage never turns a saved product into a
        // failed save; the local row still commits and the error is reported.
        try {
          const result = await shopifyApi.pushProducts([saved.id])
          pushed = result.created > 0 || (result.updated ?? 0) > 0
          if (pushed && trackInventory) {
            try {
              await shopifyApi.pushInventory([saved.id])
            } catch {
              // Inventory push is best-effort; it can be retried from Shopify tools.
            }
          }
        } catch (e) {
          toast.info(
            `Saved locally. Shopify push failed: ${e instanceof Error ? e.message : 'unknown error'}`,
          )
        }
      }
      toast.success(`${name} ${editing ? 'updated' : 'created'}${pushed ? ' and pushed to Shopify' : ''}`)
      navigate('/products')
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Could not save the product'
      if (/barcode/i.test(message) && /taken|already|assigned|duplicate/i.test(message)) {
        setError('That barcode was just taken — a new one has been generated. Save again to use it.')
        void proposeSku()
      } else if (/already exists|duplicate/i.test(message)) {
        setError('That SKU was just taken — a new one will be generated. Save again to use it.')
        void proposeSku()
      } else {
        setError(message)
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  // Pricing is calculated on one GST basis: average purchase cost includes
  // GST when Charge on tax is enabled, and selling price and MRP are entered
  // GST-inclusive. Sales margin uses selling price as the denominator;
  // M.R.P margin compares M.R.P with selling price.
  const pricing = useMemo(
    () =>
      computeProductFormPricing({
        purBaseCost: form.purBaseCost,
        gst: form.tax,
        sellingPrice: pieceRateOn ? pieceRate : form.salesRate,
        mrp: form.mrp,
        chargeOnTax,
      }),
    [form.purBaseCost, form.tax, pieceRateOn, pieceRate, form.salesRate, form.mrp, chargeOnTax],
  )
  const avgCostValue = savedAvgPurCost ?? pricing.avgPurchaseCost
  const avgPurCost = pricingMoneyText(avgCostValue)
  const pricingSelling = num(pieceRateOn ? pieceRate : form.salesRate)
  const pricingMrp = num(form.mrp)
  const calcSalesMargin =
    avgCostValue != null && pricingSelling != null && pricingSelling > 0
      ? String(Math.round(((pricingSelling - avgCostValue) / pricingSelling) * 10000) / 100)
      : ''
  const calcMrpMargin = pricingPercentText(pricing.mrpMargin)

  // Fill each margin as soon as its inputs change. A margin the user typed
  // stays until Selling price, Avg pur cost or M.R.P changes again.
  useEffect(() => {
    const prev = marginInputs.current
    if (prev) {
      if (prev.selling !== pricingSelling) {
        salesMarginTyped.current = false
        mrpMarginTyped.current = false
      }
      if (prev.cost !== avgCostValue) salesMarginTyped.current = false
      if (prev.mrp !== pricingMrp) mrpMarginTyped.current = false
    }
    marginInputs.current = { selling: pricingSelling, cost: avgCostValue, mrp: pricingMrp }
    setForm((current) => {
      const salesMargin = salesMarginTyped.current ? current.salesMargin : calcSalesMargin
      const mrpMargin = mrpMarginTyped.current ? current.mrpMargin : calcMrpMargin
      if (salesMargin === current.salesMargin && mrpMargin === current.mrpMargin) return current
      return { ...current, salesMargin, mrpMargin }
    })
  }, [pricingSelling, avgCostValue, pricingMrp, calcSalesMargin, calcMrpMargin])

  // Fill selling price when net weight, silver rate, making charge or GST changes.
  // A price the user typed stays until one of those inputs changes again.
  useEffect(() => {
    if (pieceRateOn || sellingPriceTyped.current) return
    const next = autoSellingPrice(form.nettWeight, form.silverRate, makingCharge, form.tax)
    setForm((current) => (current.salesRate === next ? current : { ...current, salesRate: next }))
  }, [form.nettWeight, form.silverRate, makingCharge, form.tax, pieceRateOn])

  const onFormBodyKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const target = event.target
    const root = formBodyRef.current
    if (!(target instanceof HTMLElement) || !root) return
    const fields = enterFieldsIn(root)
    const index = fields.indexOf(target)
    if (index === -1) return
    event.preventDefault()
    fields[index + 1]?.focus()
  }

  // Keep the variant SKUs in step when the parent code changes.
  useEffect(() => {
    const parent = sku.trim()
    const previous = autoParentSku.current.trim()
    if (!parent || parent === previous) return
    autoParentSku.current = parent
    queueMicrotask(() => {
      setVariants((prev) => {
        if (prev.length === 0) return prev
        return prev.map((v) => ({ ...v, sku: makeVariantSku(parent, v.optionValues) }))
      })
    })
  }, [sku])

  const subOptions = useMemo(() => {
    const names = categoryOptions.map((option) => option.label)
    if (form.subCategory && !names.includes(form.subCategory)) names.unshift(form.subCategory)
    return names.map((name) => ({ value: name, label: name }))
  }, [categoryOptions, form.subCategory])

  const copyOptions = useMemo(
    () => products.filter((product) => product.id !== id).map((product) => ({ value: product.id, label: product.name })),
    [products, id],
  )

  const close = () => navigate(editing && id ? `/products/${id}` : '/products')

  const clearForm = () => {
    setForm(emptyForm())
    setSavedAvgPurCost(null)
    setSavedCostPrice(null)
    setSection('Silver Jewels')
    setCollection('')
    setCategoryId('')
    setSupplierId('')
    setImages([])
    if (!editing) setSku('')
    setBarcode('')
    setMakingCharge('')
    setTrackInventory(true)
    setChargeOnTax(true)
    setPushToShopify(true)
    setImageUrl('')
    setPieceRateOn(false)
    setPieceRate('')
    setAdjustableSize(false)
    setOptions([])
    setVariants([])
    hadOptions.current = false
    autoParentSku.current = ''
    copyCodeRef.current = false
    copySourceName.current = ''
    copySkuMinted.current = false
    setUnitTypePicked(false)
    setUnitPicked(false)
    setSilverRateAuto(true)
    salesMarginTyped.current = false
    mrpMarginTyped.current = false
    sellingPriceTyped.current = false
    setError('')
  }

  const addOption = () => {
    setOptions((current) => [...current, { name: '', values: '' }])
  }

  const setOptionName = (index: number, name: string) => {
    const next = options.map((item, i) => (i === index ? { ...item, name } : item))
    setOptions(next)
    syncVariantsWithOptions(next, variants)
  }

  const setOptionValuesText = (index: number, values: string) => {
    const next = options.map((item, i) => (i === index ? { ...item, values } : item))
    setOptions(next)
    syncVariantsWithOptions(next, variants)
  }

  const removeOption = (index: number) => {
    const next = options.filter((_, i) => i !== index)
    setOptions(next)
    syncVariantsWithOptions(next, variants)
  }

  const setVariantField = (index: number, key: 'weight' | 'makingCharge' | 'stock', value: string) => {
    setVariants((prev) => prev.map((v, i) => (i === index ? { ...v, [key]: value } : v)))
  }

  const unitField: 'smallUnit' | 'middleUnit' | 'bigUnit' =
    form.unitType === 'big' ? 'bigUnit' : form.unitType === 'middle' ? 'middleUnit' : 'smallUnit'

  const barcodePreview = barcode ? code128Svg(barcode) : null

  return (
    // The product form renders as a full-screen popup overlay rather than a
    // routed page body, so it carries the dialog semantics that overlay
    // implies: role="dialog" + aria-modal, labelled by its own title. The title
    // is the page's single <h1>, matching every other ERP route (e2e/ui.spec.ts
    // asserts one visible level-1 heading per route).
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="product-form-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
    >
      <div className="relative flex max-h-[90vh] w-[80vw] min-h-0 flex-col overflow-hidden rounded-xl bg-[#f7faf8] text-[#1d2b27] shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-[#dbe5e2] bg-[#f4f8f7] px-6 py-3">
          <h1 id="product-form-title" className="text-[16px] font-semibold text-[#1d2b27]">
            {editing ? 'Edit product' : 'Add product'}
          </h1>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-[8px] text-[#4a5a56] transition-colors duration-150 hover:bg-[#dc2626] hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading product…
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-4">
          <div ref={formBodyRef} onKeyDown={onFormBodyKeyDown} className="grid min-h-full flex-1 grid-cols-2 gap-x-8">
            <div className="flex flex-col gap-y-[13px]">
            <div className="grid grid-cols-2 gap-x-4 gap-y-[13px]">
              <Field label="Copy from existing">
                <div data-enter-field="copy" className="relative">
                  <IconSlot icon={Copy} />
                  {!editing ? (
                    <Select
                      value=""
                      placeholder="Select a product..."
                      options={copyOptions}
                      onValueChange={(nextId) => {
                        const source = products.find((product) => product.id === nextId)
                        if (source) void copyFromProduct(source)
                      }}
                      className={CONTROL}
                    />
                  ) : (
                    <Input readOnly value="" placeholder="Select a product..." className={CONTROL} />
                  )}
                </div>
              </Field>
              <Field label="Product name *">
                <div data-enter-field="name" className="relative">
                  <IconSlot icon={Box} />
                  <Input
                    value={form.name}
                    onChange={(e) => {
                      const nextName = e.target.value
                      set('name', nextName)
                      if (
                        !editing &&
                        copyCodeRef.current &&
                        !copySkuMinted.current &&
                        nextName.trim() !== copySourceName.current.trim()
                      ) {
                        copySkuMinted.current = true
                        void proposeSku()
                      }
                    }}
                    placeholder="e.g. Silver Classic Ring"
                    aria-label="Product name"
                    className={CONTROL}
                  />
                </div>
              </Field>
              <Field label="Description" className="col-span-2">
                <Textarea
                  value={form.description}
                  onChange={(e) => set('description', e.target.value)}
                  placeholder="Enter product description"
                  aria-label="Description"
                  rows={3}
                  className="min-h-[76px] resize-none rounded-lg border-border bg-white px-3 py-2 text-[13px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none focus-visible:border-primary/60 focus-visible:ring-primary/20"
                />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-[13px]">
              <Field label="Category *">
                <div data-enter-field="category" className="relative">
                  <IconSlot icon={Grid2x2} />
                  <Select
                    value={categoryId}
                    onValueChange={pickCategory}
                    placeholder="Select category"
                    options={[...categoryOptions, { value: CATEGORY_ADD_VALUE, label: '+ Add new category' }]}
                    aria-label="Category"
                    className={CONTROL}
                  />
                </div>
                {categoryAddOpen ? (
                  <div className="mt-2 space-y-1.5 rounded-lg border border-border bg-card p-2">
                    <Input
                      value={categoryAddName}
                      onChange={(e) => {
                        const next = e.target.value
                        setCategoryAddName(next)
                        if (!categoryAddTouched) setCategoryAddPrefix(next.trim() ? categoryCode(next) : '')
                      }}
                      placeholder="Category name"
                      aria-label="New category name"
                      className="h-8 rounded-lg bg-white text-[13px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                    />
                    <Input
                      value={categoryAddPrefix}
                      onChange={(e) => {
                        setCategoryAddTouched(true)
                        setCategoryAddPrefix(e.target.value.toUpperCase())
                      }}
                      placeholder="SKU prefix (2–5 letters)"
                      aria-label="New category SKU prefix"
                      maxLength={5}
                      className="h-8 rounded-lg bg-white text-[13px] uppercase text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                    />
                    {categoryAddError ? (
                      <p role="alert" className="px-1 text-[11px] text-red-600">{categoryAddError}</p>
                    ) : null}
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" className="h-8 px-3" disabled={categoryAddSaving} onClick={() => void addCategory()}>
                        {categoryAddSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                        Add
                      </Button>
                      <Button type="button" variant="outline" size="sm" className="h-8 px-3" disabled={categoryAddSaving} onClick={() => setCategoryAddOpen(false)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : null}
              </Field>
              <Field label="Sub category">
                <div data-enter-field="subCategory" className="relative">
                  <IconSlot icon={Tag} />
                  <Select value={form.subCategory} onValueChange={(value) => set('subCategory', value)} placeholder="Same as category" options={subOptions} aria-label="Sub category" className={CONTROL} />
                </div>
              </Field>
              <Field label="Brand name *">
                <div data-enter-field="brand" className="relative">
                  <IconSlot icon={Star} />
                  <Input value={form.brandName} onChange={(e) => set('brandName', e.target.value)} placeholder="Enter brand name" aria-label="Brand name" className={CONTROL} />
                </div>
              </Field>
              <Field label="Vendor name *">
                <div data-enter-field="vendor" className="relative">
                  <IconSlot icon={User} />
                  <SupplierPicker
                    suppliers={suppliers}
                    value={supplierId}
                    onValueChange={(nextId) => {
                      setSupplierId(nextId)
                      const supplier = suppliers.find((row) => row.id === nextId)
                      if (supplier) set('vendor', supplier.name)
                    }}
                    onCreateSupplier={(supplier) => {
                      setSuppliers((prev) => [supplier, ...prev])
                      setSupplierId(supplier.id)
                      set('vendor', supplier.name)
                    }}
                    loading={suppliersLoading}
                    loadError={suppliersError}
                    onRetryLoad={() => {
                      setSuppliersLoading(true)
                      setSuppliersError('')
                      setSuppliersReload((n) => n + 1)
                    }}
                    suppliersHref="/suppliers/list"
                    placeholder="Select supplier..."
                    searchPlaceholder="Search suppliers by name, contact, phone or city"
                    emptyText="No supplier found"
                    className={cn(CONTROL, 'w-full')}
                  />
                </div>
              </Field>
              <Field label="Net weight (g) *">
                <div data-enter-field="netWeight" className="relative">
                  <IconSlot icon={Scale} />
                  <Input type="number" step="0.01" min="0" value={form.nettWeight} onChange={(e) => {
                      sellingPriceTyped.current = false
                      set('nettWeight', e.target.value)
                    }} placeholder="Enter weight" aria-label="Net weight" className={CONTROL} />
                </div>
              </Field>
              <Field label="Silver rate ₹/g *">
                <div data-enter-field="silverRate" className="relative">
                  <IconSlot icon={IndianRupee} />
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    value={form.silverRate}
                    onChange={(e) => {
                      setSilverRateAuto(false)
                      sellingPriceTyped.current = false
                      set('silverRate', e.target.value)
                    }}
                    placeholder="Enter silver rate"
                    aria-label="Silver rate"
                    disabled={pieceRateOn}
                    className={cn(CONTROL, silverRateAuto && 'bg-[#e8eeeb]')}
                  />
                </div>
              </Field>
              <Field label="Making charge (₹/g)">
                <div data-enter-field="makingCharge" className="relative">
                  <IconSlot icon={Hammer} />
                  <Input type="number" step="0.01" min="0" value={makingCharge} onChange={(e) => {
                      sellingPriceTyped.current = false
                      setMakingCharge(e.target.value)
                    }} placeholder="Enter making charge" aria-label="Making charge" className={CONTROL} />
                </div>
              </Field>
              <Field label="GST % *">
                <div data-enter-field="gst" className="relative">
                  <IconSlot icon={Percent} />
                  <Input type="number" step="0.1" min="0" max="100" value={form.tax} onChange={(e) => set('tax', e.target.value)} placeholder="Enter GST %" aria-label="GST" className={CONTROL} />
                </div>
              </Field>
              <Field label="Pur base cost *">
                <div data-enter-field="purBaseCost" className="relative">
                  <IconSlot icon={Calculator} />
                  <Input type="number" step="0.01" min="0" value={form.purBaseCost} onChange={(e) => set('purBaseCost', e.target.value)} placeholder="Enter pur base cost" aria-label="Pur base cost" className={CONTROL} />
                </div>
              </Field>
              <Field label="Avg pur cost *">
                <div data-enter-field="avgPurCost" className="relative">
                  <IconSlot icon={Calculator} />
                  <Input
                    readOnly
                    value={avgPurCost}
                    placeholder="Enter avg pur cost"
                    aria-label="Avg pur cost"
                    title="Purchase cost including GST only when Charge on tax is on"
                    className={CONTROL}
                  />
                </div>
              </Field>
              <Field label="Selling price ₹ *">
                <div data-enter-field="sellingPrice" className="relative">
                  <IconSlot icon={IndianRupee} />
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    value={pieceRateOn ? pieceRate : form.salesRate}
                    onChange={(e) => {
                      sellingPriceTyped.current = true
                      salesMarginTyped.current = false
                      mrpMarginTyped.current = false
                      set('salesRate', e.target.value)
                    }}
                    readOnly={pieceRateOn}
                    title={pieceRateOn ? 'Piece rate product uses the piece rate as the selling price' : undefined}
                    placeholder={!pieceRateOn && (!form.nettWeight.trim() || !form.silverRate.trim()) ? '—' : 'Enter selling price'}
                    aria-label="Selling price"
                    className={CONTROL}
                  />
                </div>
              </Field>
              <Field label="Sales margin % *">
                <div data-enter-field="salesMargin" className="relative">
                  <IconSlot icon={Percent} />
                  <Input
                    value={form.salesMargin}
                    onChange={(e) => {
                      salesMarginTyped.current = true
                      set('salesMargin', e.target.value)
                    }}
                    placeholder={!form.salesMargin && avgCostValue == null ? '—' : 'Enter sales margin %'}
                    aria-label="Sales margin"
                    title="Sales margin % = (Selling price − Avg pur cost) ÷ Selling price × 100"
                    className={CONTROL}
                  />
                </div>
              </Field>
              <Field label="M.R.P ₹ *">
                <div data-enter-field="mrp" className="relative">
                  <IconSlot icon={IndianRupee} />
                  <Input type="number" step="0.01" min="0" value={form.mrp} onChange={(e) => {
                      mrpMarginTyped.current = false
                      set('mrp', e.target.value)
                    }} placeholder="Enter M.R.P" aria-label="MRP" className={CONTROL} />
                </div>
              </Field>
              <Field label="M.R.P margin % *">
                <div data-enter-field="mrpMargin" className="relative">
                  <IconSlot icon={Percent} />
                  <Input
                    value={form.mrpMargin}
                    onChange={(e) => {
                      mrpMarginTyped.current = true
                      set('mrpMargin', e.target.value)
                    }}
                    placeholder="Enter M.R.P %"
                    aria-label="MRP margin"
                    title="M.R.P margin % = (M.R.P − Selling price) ÷ M.R.P × 100"
                    className={CONTROL}
                  />
                </div>
              </Field>
            </div>
            </div>
            <div className="flex flex-col gap-y-[13px]">
            <div className="grid grid-cols-2 gap-x-4 gap-y-[10px]">
              <div className="min-w-0">
                <div className="mb-1.5 flex h-[15px] items-center">
                  <span className="block text-[12px] font-medium leading-[15px] text-[#1d2b27]">Barcode no</span>
                </div>
                <div className="flex h-10 w-full items-center justify-center overflow-hidden whitespace-nowrap rounded-lg bg-[#1f6b4a] px-3 text-[13px] font-semibold text-white">
                  BarcodeNo: {barcode || (skuLoading ? '…' : '—')}
                </div>
                {barcodePreview ? (
                  <div
                    aria-label="Barcode preview"
                    data-testid="barcode-preview"
                    className="mt-1.5 flex h-10 w-full items-center justify-center overflow-hidden rounded-lg border border-border bg-white px-2"
                    dangerouslySetInnerHTML={{ __html: barcodePreview }}
                  />
                ) : null}
              </div>
              <Field label="SKU">
                <div className="flex h-10 w-full items-center justify-center overflow-hidden whitespace-nowrap rounded-lg bg-[#1f6b4a] px-3 text-[13px] font-semibold text-white">
                  SKU: {sku || (skuLoading ? '…' : '—')}
                </div>
              </Field>
              <div className="col-span-2 flex flex-nowrap items-center gap-x-4 text-[12px] text-[#1d2b27]">
                <label className="flex items-center gap-2">Track inventory <Switch checked={trackInventory} onCheckedChange={setTrackInventory} /></label>
                <label className="flex items-center gap-2">Charge on tax <Switch checked={chargeOnTax} onCheckedChange={setChargeOnTax} /></label>
                <label className="flex items-center gap-2">Push to Shopify <Switch checked={pushToShopify} onCheckedChange={setPushToShopify} /></label>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-[13px]">
              <Field label="HSN / SAC *">
                <div data-enter-field="hsn" className="relative">
                  <IconSlot icon={Scale} />
                  <Input value={form.hsn} onChange={(e) => set('hsn', e.target.value)} aria-label="HSN / SAC" className={CONTROL} />
                </div>
              </Field>
              <Field label="HUID (Hallmark) *">
                <div data-enter-field="huid" className="relative">
                  <IconSlot icon={Shield} />
                  <Input value={form.huid} onChange={(e) => set('huid', e.target.value)} placeholder="e.g. HUIA07" aria-label="HUID" className={CONTROL} />
                </div>
              </Field>
              <Field label="Height">
                <div data-enter-field="height" className="relative">
                  <IconSlot icon={ArrowUpDown} />
                  <Input type="number" step="0.01" min="0" value={form.height} onChange={(e) => set('height', e.target.value)} placeholder="Enter height" aria-label="Height" className={CONTROL} />
                </div>
              </Field>
              <Field label="Width">
                <div data-enter-field="width" className="relative">
                  <IconSlot icon={ArrowLeftRight} />
                  <Input type="number" step="0.01" min="0" value={form.width} onChange={(e) => set('width', e.target.value)} placeholder="Enter width" aria-label="Width" className={CONTROL} />
                </div>
              </Field>
              <Field label="Length">
                <div data-enter-field="length" className="relative">
                  <IconSlot icon={Ruler} />
                  <Input type="number" step="0.01" min="0" value={form.length} onChange={(e) => set('length', e.target.value)} placeholder="Enter length" aria-label="Length" className={CONTROL} />
                </div>
              </Field>
              <Field label="Purity %">
                <div data-enter-field="purity" className="relative">
                  <IconSlot icon={Gem} />
                  <Input type="number" step="0.1" min="0" max="100" value={form.purity} onChange={(e) => set('purity', e.target.value)} placeholder="Enter purity" aria-label="Purity" className={CONTROL} />
                </div>
              </Field>
              <Field label="Image">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading || images.length >= 20}
                  className="flex h-10 w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card text-[13px] text-muted-foreground disabled:opacity-50"
                >
                  {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5 text-primary" />}
                  Insert - JPG and PNG{images.length > 0 ? ` · ${images.length}` : ''}
                </button>
                <input ref={fileInputRef} type="file" accept="image/jpeg,image/png" multiple className="hidden" onChange={(e) => void handleFiles(e.target.files)} />
              </Field>
              <Field label="Image URL">
                <div className="relative">
                  <IconSlot icon={Link2} />
                  <Input value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} placeholder="Or paste an image URL" aria-label="Image URL" className={CONTROL} />
                </div>
              </Field>
              <Field label="Unit type">
                <div data-enter-field="unitType" className="relative">
                  <IconSlot icon={Box} />
                  <Select
                    value={unitTypePicked ? form.unitType : ''}
                    onValueChange={(value) => {
                      setUnitTypePicked(true)
                      set('unitType', value === 'big' || value === 'middle' ? value : 'small')
                    }}
                    placeholder="Select unit type"
                    options={[{ value: 'small', label: 'Small' }, { value: 'big', label: 'Big' }, { value: 'middle', label: 'Middle' }]}
                    aria-label="Unit type"
                    className={CONTROL}
                  />
                </div>
              </Field>
              <Field label="Select unit">
                <div data-enter-field="unit" className="relative">
                  <IconSlot icon={Layers} />
                  <Select
                    value={unitPicked ? form[unitField] : ''}
                    onValueChange={(value) => {
                      setUnitPicked(true)
                      set(unitField, value)
                    }}
                    placeholder="Select unit"
                    options={[
                      { value: 'PCS', label: 'PCS' },
                      { value: 'GRAM', label: 'GRAM' },
                      { value: 'KG', label: 'KG' },
                      { value: 'PAIR', label: 'PAIR' },
                      { value: 'SET', label: 'SET' },
                    ]}
                    aria-label="Select unit"
                    className={CONTROL}
                  />
                </div>
              </Field>
              <Field label="Piece rate product">
                <div className="relative flex min-h-10 items-center justify-between gap-2 rounded-lg border border-border bg-card py-1 pl-9 pr-3">
                  <IconSlot icon={IndianRupee} />
                  <span className="text-[12px] leading-snug text-muted-foreground">Enable / disable piece rate</span>
                  <Switch checked={pieceRateOn} onCheckedChange={setPieceRateOn} />
                </div>
              </Field>
              <Field label="Piece rate (₹/pc)">
                <div data-enter-field="pieceRate" className="relative">
                  <IconSlot icon={IndianRupee} />
                  <Input type="number" step="0.01" min="0" value={pieceRate} onChange={(e) => setPieceRate(e.target.value)} placeholder="Enter piece rate" aria-label="Piece rate" disabled={!pieceRateOn} className={CONTROL} />
                </div>
              </Field>
              <div data-enter-field="options" className="col-span-2">
                <div role="group" aria-label="Product type" className="mb-1.5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    aria-pressed={!adjustableSize}
                    onClick={() => setAdjustableSize(false)}
                    className={cn(
                      'flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium leading-none transition-colors',
                      !adjustableSize
                        ? 'border-primary bg-primary text-white'
                        : 'border-border bg-card text-[#1d2b27] hover:bg-[#eef4f2]',
                    )}
                  >
                    <List className="h-3.5 w-3.5" />
                    Options & Variants
                  </button>
                  <button
                    type="button"
                    aria-pressed={adjustableSize}
                    onClick={() => setAdjustableSize(true)}
                    className={cn(
                      'flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium leading-none transition-colors',
                      adjustableSize
                        ? 'border-primary bg-primary text-white'
                        : 'border-border bg-card text-[#1d2b27] hover:bg-[#eef4f2]',
                    )}
                  >
                    <Ruler className="h-3.5 w-3.5" />
                    Adjustable Size
                  </button>
                </div>
                {adjustableSize ? (
                  <div className="flex h-10 items-center justify-between rounded-lg border border-border bg-card px-3 text-[13px]">
                    <span className="text-muted-foreground">Product size</span>
                    <span className="font-medium text-[#1d2b27]">Free Size</span>
                  </div>
                ) : (
                <div className="rounded-lg border border-border bg-card p-2">
                  {options.length === 0 ? (
                    <div className="flex h-10 items-center justify-between px-2 text-[13px] text-muted-foreground">
                      <span className="flex items-center gap-1.5"><List className="h-3.5 w-3.5 shrink-0 text-primary" />Click add option</span>
                      <button type="button" onClick={addOption} className="font-medium text-primary">+ Add option</button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="max-h-[124px] space-y-2 overflow-y-auto [scrollbar-width:thin] [scrollbar-color:#1f6e5c_#e6f2ef] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-[#e6f2ef] [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#1f6e5c]">
                        {options.map((option, index) => (
                          <div key={index} className="flex items-center gap-1.5">
                            <Input
                              value={option.name}
                              onChange={(e) => setOptionName(index, e.target.value)}
                              placeholder={`Option ${index + 1} name`}
                              aria-label={`Option ${index + 1} name`}
                              className="h-9 min-w-0 flex-1 rounded-lg bg-white text-[13px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                            />
                            <Input
                              value={option.values}
                              onChange={(e) => setOptionValuesText(index, e.target.value)}
                              placeholder="Values, comma separated (e.g. S, M)"
                              aria-label={`Values for ${option.name || `Option ${index + 1}`}`}
                              className="h-9 min-w-0 flex-[1.4] rounded-lg bg-white text-[13px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                            />
                            <button
                              type="button"
                              onClick={() => removeOption(index)}
                              aria-label={`Remove option ${option.name || index + 1}`}
                              title="Remove option"
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground hover:text-foreground"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        ))}
                      </div>
                      <button type="button" onClick={addOption} className="px-2 text-[13px] font-medium text-primary">+ Add option</button>
                      {variants.length > 0 ? (
                        <div className="space-y-1">
                          <p className="px-1 text-[11px] font-medium text-muted-foreground">
                            {variants.length} variant{variants.length === 1 ? '' : 's'}
                          </p>
                          <div className="overflow-hidden rounded-md border">
                            <table className="w-full table-fixed text-[12px]">
                              <thead>
                                <tr className="border-b bg-muted/40 text-left text-[10px] uppercase tracking-wide text-muted-foreground">
                                  <th className="px-2 py-1 font-medium">Variant</th>
                                  <th className="px-2 py-1 font-medium">Weight (g)</th>
                                  <th className="px-2 py-1 font-medium">Making charge</th>
                                  <th className="px-2 py-1 font-medium">Stock (pcs)</th>
                                  <th className="px-2 py-1 font-medium">SKU</th>
                                  <th className="px-2 py-1 font-medium">Barcode</th>
                                  <th className="px-2 py-1 font-medium">Selling price ₹ (auto)</th>
                                  <th className="px-2 py-1 font-medium">Final price</th>
                                </tr>
                              </thead>
                              <tbody>
                                {variants.map((variant, index) => {
                                  return (
                                  <tr key={`${variant.title}-${index}`} className="border-b last:border-b-0">
                                    <td className="truncate px-1.5 py-1 font-medium text-[#1d2b27]">{variant.optionValues[0] ?? variant.title}</td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        type="number"
                                        step="0.01"
                                        min={0}
                                        value={variant.weight}
                                        onChange={(e) => setVariantField(index, 'weight', e.target.value)}
                                        aria-label={`Weight for ${variant.title}`}
                                        placeholder="0"
                                        className="h-7 w-full min-w-0 rounded-md bg-white px-1.5 text-[12px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        type="number"
                                        step="0.01"
                                        min={0}
                                        value={variant.makingCharge}
                                        onChange={(e) => setVariantField(index, 'makingCharge', e.target.value)}
                                        aria-label={`Making charge for ${variant.title}`}
                                        placeholder="0"
                                        className="h-7 w-full min-w-0 rounded-md bg-white px-1.5 text-[12px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        readOnly
                                        value={variant.sku}
                                        aria-label={`SKU for ${variant.title}`}
                                        className="h-7 w-full min-w-0 rounded-md bg-white px-1.5 font-mono text-[12px] text-[#1d2b27] placeholder:text-[#7a8a86] shadow-none"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        readOnly
                                        value={variant.sku}
                                        aria-label={`Barcode for ${variant.title}`}
                                        className="h-7 w-full min-w-0 rounded-md bg-white px-1.5 font-mono text-[12px] text-[#1d2b27] shadow-none"
                                      />
                                    </td>
                                    <td className="px-1.5 py-1">
                                      <Input
                                        readOnly
                                        value={variantTotalPrice(variant.weight, variant.makingCharge, form.silverRate, form.tax)}
                                        aria-label={`Total price for ${variant.title}`}
                                        className="h-7 w-full min-w-0 rounded-md bg-white px-1.5 text-[12px] text-[#1d2b27] shadow-none"
                                      />
                                    </td>
                                    <td className="px-2 py-1">
                                      <Input
                                        readOnly
                                        value={variantFinalPrice(form.nettWeight, makingCharge, variant.weight, variant.makingCharge, form.silverRate, form.tax)}
                                        aria-label={`Final price for ${variant.title}`}
                                        className="h-7 w-20 rounded-md bg-white px-1.5 text-[12px] text-[#1d2b27] shadow-none"
                                      />
                                    </td>
                                  </tr>
                                  )
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
                )}
              </div>
            </div>
            </div>
          </div>
        </div>
      )}

      <footer className="flex shrink-0 items-center justify-between gap-4 border-t bg-card px-6 py-3">
        <p className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
          <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground">i</span>
          {error ? (
            <span role="alert" className="text-red-600">{error}</span>
          ) : !canSave ? (
            <span className="text-amber-700">You can view this form, but you cannot {editing ? 'edit' : 'create'} products.</span>
          ) : pricing.warnings.length > 0 ? (
            <span role="alert" className="text-amber-700">{pricing.warnings.join(' ')}</span>
          ) : (
            `Sales margin % = (Selling price − Avg pur cost) ÷ Selling price × 100. M.R.P margin % = (M.R.P − Selling price) ÷ M.R.P × 100.`
          )}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" variant="outline" className="h-9 rounded-lg px-4" onClick={clearForm} disabled={saving}>
            <Eraser className="h-3.5 w-3.5" />
            Clear
          </Button>
          <Button type="button" variant="outline" className="h-9 rounded-lg px-4" onClick={close} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" className="h-9 rounded-lg px-4" onClick={() => void submit()} disabled={saving || uploading || !canSave}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Save
          </Button>
        </div>
      </footer>
      </div>
    </div>
  )
}
