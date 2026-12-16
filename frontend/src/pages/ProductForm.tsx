import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Ellipsis, ImagePlus, Loader2, Search, Trash2 } from 'lucide-react'
import { AppDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PageHeader } from '@/components/ui/page-header'
import { Select } from '@/components/ui/select'
import { SupplierPicker } from '@/components/ui/supplier-picker'
import { toast } from '@/components/ui/confirm'
import { dbApi, uploadsApi } from '@/lib/api'
import { useAuth } from '@/auth/auth-context'
import { cn, safeImageUrl } from '@/lib/utils'
import type { Product, ProductCategory, ProductSetup, Supplier } from '@/types'

const API_ORIGIN = (import.meta.env.VITE_API_BASE ?? '').replace(/\/api\/v1$/, '') || ''

/** The two top-level pricing sections (same values the API validates). */
const SECTIONS = ['Silver Jewels', 'Other Product'] as const
type Section = (typeof SECTIONS)[number]

const SILVER_COLLECTION_ID = 'COL-SILVER-JEWELS'
const OTHER_COLLECTION_ID = 'COL-OTHER-PRODUCTS'

const TABS = [
  { key: 'details', label: 'Product details' },
  { key: 'details2', label: 'Product details II' },
  { key: 'inventoryOption', label: 'Inventory option' },
  { key: 'repack', label: 'Re-pack' },
  { key: 'reorder', label: 'Reorder' },
  { key: 'others', label: 'Others' },
  { key: 'price', label: 'Price' },
] as const
type TabKey = (typeof TABS)[number]['key']

type PickerKey = 'section' | 'subCategory' | 'brand' | 'floor' | 'bin' | 'storageSection' | 'shelf'

interface FormState {
  name: string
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

function emptyForm(): FormState {
  return {
    name: '',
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

function sectionOf(product: Product): Section {
  if (product.category === 'Other Product' || product.category === 'Silver Jewels') return product.category
  return product.collectionId === OTHER_COLLECTION_ID ? 'Other Product' : 'Silver Jewels'
}

function fromProduct(product: Product): FormState {
  const setup: ProductSetup = product.setup ?? ({} as ProductSetup)
  return {
    ...emptyForm(),
    name: product.name,
    localLanguage: setup.localLanguage ?? '',
    shortName: setup.shortName ?? '',
    pDependType: setup.pDependType || 'STANDARD',
    modelNo: setup.modelNo ?? '',
    subCategory: setup.subCategory ?? '',
    brandName: setup.brandName || product.vendor || '',
    vendor: product.vendor ?? '',
    tax: str(product.gst === 0 ? 0 : product.gst) || '3',
    cess: str(setup.cess),
    adlCs: str(setup.additionalCessAmount),
    hsn: product.hsn ?? '',
    purchaseBy: setup.purchaseBy ?? 'mrp',
    purBaseCost: str(product.costPrice),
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
    stockStatus: product.status === 'inactive' ? 'INACTIVE' : setup.stockStatus ?? 'REGULAR',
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

function Field({ label, hint, className, children }: { label: string; hint?: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <Label>{label}</Label>
      {children}
      {hint ? <p className="text-[11px] text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

/** Input with the screenshot's small browse button, for values picked from a list. */
function BrowseInput({
  value,
  onChange,
  onBrowse,
  label,
  placeholder,
  readOnly,
}: {
  value: string
  onChange: (value: string) => void
  onBrowse: () => void
  label: string
  placeholder?: string
  readOnly?: boolean
}) {
  return (
    <div className="flex gap-1.5">
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label} readOnly={readOnly} />
      <Button type="button" variant="outline" size="icon" className="shrink-0" onClick={onBrowse} aria-label={`Browse ${label}`} title={`Browse ${label}`}>
        <Ellipsis className="h-4 w-4" />
      </Button>
    </div>
  )
}

function SectionCard({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl border border-primary-100 bg-card p-4 shadow-sm dark:border-primary-900/40">
      <div>
        <h3 className="text-[13px] font-semibold uppercase tracking-wide text-primary-700 dark:text-primary-300">{title}</h3>
        {hint ? <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p> : null}
      </div>
      {children}
    </section>
  )
}

/** Numeric input checks shared by the form and its setup payload. */
function firstNumberError(form: FormState): string | null {
  const checks: Array<[string, string, number, number]> = [
    ['Pur base cost', form.purBaseCost, 0, 1_000_000_000],
    ['M.R.P margin %', form.mrpMargin, 0, 1000],
    ['M.R.P', form.mrp, 0, 1_000_000_000],
    ['Sales margin %', form.salesMargin, 0, 1000],
    ['Wh.Sale margin %', form.wholesaleMargin, 0, 1000],
    ['Wh sales rate', form.wholesaleRate, 0, 1_000_000_000],
    ['Cess %', form.cess, 0, 100],
    ['Adl.Cs.Amt', form.adlCs, 0, 1_000_000_000],
    ['Weight', form.weight, 0, 1_000_000],
    ['Height', form.height, 0, 1_000_000],
    ['Width', form.width, 0, 1_000_000],
    ['Length', form.length, 0, 1_000_000],
    ['Nett weight', form.nettWeight, 0, 1_000_000],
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
  const editing = Boolean(id)
  // The route only checks module view; creating and editing need their own
  // grants, exactly as the API enforces.
  const canSave = editing ? hasPagePermission('/products', 'edit') : hasPagePermission('/products/new', 'create')
  const copyId = searchParams.get('copy')

  const [form, setForm] = useState<FormState>(emptyForm)
  const [section, setSection] = useState<Section>('Silver Jewels')
  const [collection, setCollection] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [images, setImages] = useState<string[]>([])
  const [tab, setTab] = useState<TabKey>('details')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(editing)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [uploading, setUploading] = useState(false)
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [categories, setCategories] = useState<ProductCategory[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [sku, setSku] = useState('')
  const [skuLoading, setSkuLoading] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const [copyQuery, setCopyQuery] = useState('')
  const [picker, setPicker] = useState<PickerKey | null>(null)
  const [pickerQuery, setPickerQuery] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const skuRequest = useRef(0)

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }))

  const pricingCollectionId = section === 'Other Product' ? OTHER_COLLECTION_ID : SILVER_COLLECTION_ID
  const categoryOptions = useMemo(
    () => categories.filter((row) => row.collectionId === pricingCollectionId).map((row) => ({ value: row.id, label: row.name })),
    [categories, pricingCollectionId],
  )

  // Reference data loads once per mount.
  useEffect(() => {
    dbApi.getSuppliers().then(setSuppliers).catch(() => setSuppliers([]))
    dbApi.getProductCategories().then(setCategories).catch(() => setCategories([]))
    dbApi.getProducts().then(setProducts).catch(() => setProducts([]))
  }, [])

  const applyProduct = useCallback((product: Product) => {
    setForm(fromProduct(product))
    setSection(sectionOf(product))
    setCollection(product.collection ?? '')
    setCategoryId(product.categoryId ?? '')
    setSupplierId(product.supplierId ?? '')
    setImages(Array.isArray(product.images) ? product.images : [])
    setSku(product.sku ?? '')
    setError('')
  }, [])

  // Add: copy the product named in ?copy= once its row is in the catalogue
  // list. Guarded by a ref so a later list refresh cannot overwrite edits.
  const copyApplied = useRef(false)
  useEffect(() => {
    if (editing || !copyId || copyApplied.current) return
    const source = products.find((product) => product.id === copyId)
    if (!source) return
    copyApplied.current = true
    queueMicrotask(() => applyProduct(source))
  }, [editing, copyId, products, applyProduct])

  // Edit: load the row from the catalogue API.
  useEffect(() => {
    if (!editing || !id) return
    let cancelled = false
    queueMicrotask(() => setLoading(true))
    dbApi
      .getProductById(id)
      .then((product) => {
        if (cancelled) return
        if (!product) {
          setError('That product no longer exists.')
          return
        }
        applyProduct(product)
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
  }, [editing, id, copyId, products, applyProduct])

  // The footer's barcode is the code the backend mints for this category.
  const proposeSku = useCallback(async () => {
    if (editing || !collection || !categoryId) return
    const request = ++skuRequest.current
    setSkuLoading(true)
    try {
      const result = await dbApi.getNextSku(section, categoryId)
      if (skuRequest.current === request) setSku(result.sku)
    } catch {
      if (skuRequest.current === request) setSku('')
    } finally {
      if (skuRequest.current === request) setSkuLoading(false)
    }
  }, [editing, section, collection, categoryId])

  useEffect(() => {
    if (editing) return
    queueMicrotask(() => { void proposeSku() })
  }, [editing, proposeSku])

  const commitSection = (next: Section) => {
    if (next === section) return
    setSection(next)
    setCollection('')
    setCategoryId('')
    if (!editing) setSku('')
  }

  const commitCategory = (nextId: string) => {
    const row = categories.find((item) => item.id === nextId)
    setCategoryId(nextId)
    setCollection(row?.name ?? '')
    setForm((current) => ({ ...current, subCategory: current.subCategory || row?.name || '' }))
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
    const salesRate = Number(form.salesRate.trim())
    if (!Number.isFinite(salesRate) || salesRate <= 0) {
      setError('Sales rate must be greater than 0')
      return
    }
    const taxText = form.tax.trim()
    const tax = taxText === '' ? 0 : Number(taxText)
    if (!Number.isFinite(tax) || tax < 0 || tax > 100) {
      setError('Tax % must be a number between 0 and 100')
      return
    }
    const numberError = firstNumberError(form)
    if (numberError) {
      setError(numberError)
      return
    }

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
    }

    const body = {
      name,
      category: section,
      collection,
      collectionId: pricingCollectionId,
      categoryId,
      supplier: form.vendor.trim() || null,
      supplierId: supplierId || null,
      vendor: form.vendor.trim() || null,
      gst: tax,
      hsn: form.hsn.trim() || null,
      costPrice: num(form.purBaseCost),
      sellingPrice: salesRate,
      compareAtPrice: num(form.mrp),
      image: images[0] ?? null,
      images: images.length > 0 ? images : null,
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
      if (editing && id) {
        // The SKU is immutable through an edit; the backend also ignores it.
        await dbApi.update<Product>('products', id, body)
        toast.success(`${name} updated`)
      } else {
        await dbApi.create<Product>('products', {
          ...body,
          shopifyStatus: 'not-listed',
          createdAt: new Date().toISOString(),
          ...(sku.trim() ? { sku: sku.trim() } : {}),
        })
        toast.success(`${name} created`)
      }
      navigate('/products')
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Could not save the product'
      if (/already exists|duplicate/i.test(message)) {
        setError('That barcode was just taken — a new one will be generated. Save again to use it.')
        void proposeSku()
      } else {
        setError(message)
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const pickerOptions = useMemo(() => {
    const list = (values: Array<string | null | undefined>) =>
      Array.from(new Set(values.map((value) => (value ?? '').trim()).filter(Boolean)))
    switch (picker) {
      case 'section':
        return [...SECTIONS]
      case 'subCategory':
        return categoryOptions.map((option) => option.label)
      case 'brand':
        return list(products.map((product) => product.vendor)).slice(0, 60)
      case 'floor':
        return list(products.map((product) => product.setup?.floor)).slice(0, 60)
      case 'bin':
        return list(products.map((product) => product.setup?.bin)).slice(0, 60)
      case 'storageSection':
        return list(products.map((product) => product.setup?.storageSection)).slice(0, 60)
      case 'shelf':
        return list(products.map((product) => product.setup?.shelf)).slice(0, 60)
      default:
        return []
    }
  }, [picker, categoryOptions, products])

  const filteredPickerOptions = useMemo(() => {
    const query = pickerQuery.trim().toLowerCase()
    if (!query) return pickerOptions
    return pickerOptions.filter((option) => option.toLowerCase().includes(query))
  }, [pickerOptions, pickerQuery])

  const applyPicker = (value: string) => {
    switch (picker) {
      case 'section':
        commitSection(value === 'Other Product' ? 'Other Product' : 'Silver Jewels')
        break
      case 'subCategory':
        set('subCategory', value)
        break
      case 'brand':
        set('brandName', value)
        break
      case 'floor':
        set('floor', value)
        break
      case 'bin':
        set('bin', value)
        break
      case 'storageSection':
        set('storageSection', value)
        break
      case 'shelf':
        set('shelf', value)
        break
      default:
        break
    }
    setPicker(null)
    setPickerQuery('')
  }

  const copyResults = useMemo(() => {
    const query = copyQuery.trim().toLowerCase()
    const rows = query
      ? products.filter(
          (product) =>
            product.name.toLowerCase().includes(query) || (product.sku ?? '').toLowerCase().includes(query),
        )
      : products
    return rows.slice(0, 60)
  }, [copyQuery, products])

  const avgPurCost = useMemo(() => {
    const cost = Number(form.purBaseCost)
    const tax = Number(form.tax)
    if (!Number.isFinite(cost) || cost <= 0) return ''
    const rate = Number.isFinite(tax) && tax > 0 ? tax : 0
    return String(Math.round(cost * (1 + rate / 100) * 100) / 100)
  }, [form.purBaseCost, form.tax])

  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title={editing ? 'Edit product' : 'Add product'}
        subtitle={
          editing
            ? 'Update the catalogue details, pricing and stock settings for this product.'
            : 'Product setup — only the product name, category and sales rate are required.'
        }
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link to="/products">
              <ArrowLeft className="h-3.5 w-3.5" /> Back to list
            </Link>
          </Button>
        }
      />

      {loading ? (
        <div className="flex items-center gap-2 rounded-xl border bg-card px-4 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading product…
        </div>
      ) : (
        <>
          {error ? (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-500/40 dark:bg-red-950/30 dark:text-red-300">
              {error}
            </p>
          ) : null}

          {!canSave ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-300">
              You can view products but not {editing ? 'edit' : 'create'} them. Ask a super admin for the Products{' '}
              {editing ? 'edit' : 'add'} permission.
            </p>
          ) : null}

          <div className="rounded-xl border border-primary-100 bg-card p-4 shadow-sm dark:border-primary-900/40">
            <div className="space-y-3">
              {!editing ? (
                <Button type="button" variant="outline" className="w-full justify-start" onClick={() => setCopyOpen(true)}>
                  <Search className="h-4 w-4" /> Copy product from existing
                </Button>
              ) : null}

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <Field label="Product name *">
                  <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Silver Classic Ring" />
                </Field>
                <Field label="Barcode no" hint={editing ? 'The barcode is fixed when a product is created.' : 'Auto-generated from the category — the same code prints on labels.'}>
                  <div className="relative">
                    <Input readOnly value={sku} placeholder={skuLoading ? 'Generating…' : 'Choose a category'} className="pr-8 font-mono" />
                    {skuLoading ? <Loader2 className="absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" /> : null}
                  </div>
                </Field>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5 border-b border-border">
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                aria-pressed={tab === item.key}
                className={cn(
                  '-mb-px rounded-t-lg border border-b-0 px-3 py-1.5 text-[12px] font-medium transition-colors',
                  tab === item.key
                    ? 'border-primary-200 bg-primary text-primary-foreground'
                    : 'border-transparent text-muted-foreground hover:bg-primary-50 hover:text-primary-700',
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          {tab === 'details' ? (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_280px]">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Section">
                  <div className="flex flex-wrap gap-2">
                    {SECTIONS.map((value) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={section === value}
                        onClick={() => commitSection(value)}
                        className={cn(
                          'h-9 rounded-md border-2 bg-card px-3 text-sm font-medium text-foreground transition-colors',
                          section === value ? 'border-[#1f6e5c]' : 'border-border hover:border-[#1f6e5c]/60',
                        )}
                      >
                        {value === 'Other Product' ? 'Other Products' : value}
                      </button>
                    ))}
                  </div>
                </Field>
                <Field label="Category" hint={categoryOptions.length === 0 ? 'No categories in this section yet — add one under Collections & categories.' : undefined}>
                  <Select value={categoryId} onValueChange={commitCategory} placeholder="Select a category…" options={categoryOptions} />
                </Field>
                <Field label="Sub category">
                  <BrowseInput
                    label="Sub category"
                    value={form.subCategory}
                    onChange={(value) => set('subCategory', value)}
                    onBrowse={() => { setPicker('subCategory'); setPickerQuery('') }}
                    placeholder="Optional"
                  />
                </Field>
                <Field label="Brand name">
                  <BrowseInput
                    label="Brand name"
                    value={form.brandName}
                    onChange={(value) => set('brandName', value)}
                    onBrowse={() => { setPicker('brand'); setPickerQuery('') }}
                    placeholder="e.g. Opal Line"
                  />
                </Field>
                <Field label="Vendor name">
                  <SupplierPicker
                    suppliers={suppliers}
                    value={supplierId}
                    onValueChange={(nextId) => {
                      setSupplierId(nextId)
                      const supplier = suppliers.find((row) => row.id === nextId)
                      if (supplier) set('vendor', supplier.name)
                    }}
                    onCreateSupplier={(supplier) => setSuppliers((prev) => [supplier, ...prev])}
                    placeholder="Select supplier…"
                    searchPlaceholder="Search suppliers by name, contact, phone or city"
                    emptyText="No supplier found"
                    className="w-full"
                  />
                </Field>
                <Field label="Model no">
                  <Input value={form.modelNo} onChange={(e) => set('modelNo', e.target.value)} placeholder="Optional" />
                </Field>
                <Field label="Tax %">
                  <Input type="number" step="0.1" min="0" max="100" value={form.tax} onChange={(e) => set('tax', e.target.value)} />
                </Field>
                <Field label="Cess %">
                  <Input type="number" step="0.01" min="0" value={form.cess} onChange={(e) => set('cess', e.target.value)} placeholder="0" />
                </Field>
                <Field label="Adl.Cs.Amt">
                  <Input type="number" step="0.01" min="0" value={form.adlCs} onChange={(e) => set('adlCs', e.target.value)} placeholder="0.00" />
                </Field>
                <Field label="HSN/SAC code">
                  <Input value={form.hsn} onChange={(e) => set('hsn', e.target.value)} placeholder="71131130" />
                </Field>
              </div>

              <div className="space-y-2 rounded-xl border border-dashed border-primary-200 bg-primary-50/40 p-3 text-center dark:border-primary-900/50 dark:bg-primary-950/20">
                <p className="text-[11px] text-muted-foreground">Click Insert to select images. JPG and PNG only.</p>
                <div className="flex justify-center gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => fileInputRef.current?.click()} disabled={uploading || images.length >= 20}>
                    {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
                    Insert
                  </Button>
                  <Button type="button" variant="outline" size="sm" disabled={images.length === 0} onClick={() => setImages((current) => current.slice(0, -1))}>
                    <Trash2 className="h-4 w-4" />
                    Remove
                  </Button>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {images.map((path, index) => {
                    const preview = safeImageUrl(path) ?? (path.startsWith('/uploads/') ? `${API_ORIGIN}${path}` : undefined)
                    return (
                      <div key={path} className={cn('relative h-14 w-14 overflow-hidden rounded-md border bg-card', index === 0 && 'border-primary')} title={index === 0 ? 'Cover image' : undefined}>
                        {preview ? <img src={preview} alt="" className="h-full w-full object-cover" /> : null}
                      </div>
                    )
                  })}
                </div>
                <input ref={fileInputRef} type="file" accept="image/jpeg,image/png" multiple className="hidden" onChange={(e) => void handleFiles(e.target.files)} />
              </div>
            </div>
          ) : tab === 'details2' ? (
            <SectionCard title="Product details II" hint="Names used on bills, pickers and reports.">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <Field label="Local language">
                  <Input value={form.localLanguage} onChange={(e) => set('localLanguage', e.target.value)} placeholder="e.g. தமிழ்" />
                </Field>
                <Field label="Short name">
                  <Input value={form.shortName} onChange={(e) => set('shortName', e.target.value)} placeholder="Shown on bills and pickers" />
                </Field>
                <Field label="P.Depend type">
                  <Input value={form.pDependType} onChange={(e) => set('pDependType', e.target.value)} placeholder="STANDARD" />
                </Field>
                <Field label="Bill type">
                  <Input value={form.billType} onChange={(e) => set('billType', e.target.value)} placeholder="P" />
                </Field>
                <Field label="Status">
                  <Select
                    value={form.stockStatus}
                    onValueChange={(value) => set('stockStatus', value === 'INACTIVE' ? 'INACTIVE' : 'REGULAR')}
                    options={[{ value: 'REGULAR', label: 'REGULAR' }, { value: 'INACTIVE', label: 'INACTIVE' }]}
                  />
                </Field>
                <Field label="Decimal required" hint="Digits after the decimal point on weights.">
                  <Input type="number" step="1" min="0" max="6" value={form.decimalRequired} onChange={(e) => set('decimalRequired', e.target.value)} />
                </Field>
              </div>
            </SectionCard>
          ) : tab === 'inventoryOption' ? (
            <SectionCard title="Inventory option" hint="Weighing and weight details used for pricing.">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <Field label="Weigh.Scale integration">
                  <Select value={form.weighScale} onValueChange={(value) => set('weighScale', value === 'yes' ? 'yes' : 'no')} options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]} />
                </Field>
                <Field label="Weight (g)">
                  <Input type="number" step="0.01" min="0" value={form.weight} onChange={(e) => set('weight', e.target.value)} />
                </Field>
                <Field label="Nett weight (g)">
                  <Input type="number" step="0.01" min="0" value={form.nettWeight} onChange={(e) => set('nettWeight', e.target.value)} />
                </Field>
              </div>
            </SectionCard>
          ) : tab === 'repack' ? (
            <SectionCard title="Re-pack & storage" hint="Units, conversion factors and where the item is stored.">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <Field label="Unit type">
                  <Select
                    value={form.unitType}
                    onValueChange={(value) => set('unitType', value === 'big' || value === 'middle' ? value : 'small')}
                    options={[{ value: 'small', label: 'Small' }, { value: 'middle', label: 'Middle' }, { value: 'big', label: 'Big' }]}
                  />
                </Field>
                <Field label="Big unit"><Input value={form.bigUnit} onChange={(e) => set('bigUnit', e.target.value)} /></Field>
                <Field label="Middle unit"><Input value={form.middleUnit} onChange={(e) => set('middleUnit', e.target.value)} /></Field>
                <Field label="Small unit"><Input value={form.smallUnit} onChange={(e) => set('smallUnit', e.target.value)} /></Field>
                <Field label="Conversion factor big"><Input type="number" step="0.01" min="0" value={form.conversionBig} onChange={(e) => set('conversionBig', e.target.value)} /></Field>
                <Field label="Conversion factor mid"><Input type="number" step="0.01" min="0" value={form.conversionMiddle} onChange={(e) => set('conversionMiddle', e.target.value)} /></Field>
                <Field label="Floor">
                  <BrowseInput label="Floor" value={form.floor} onChange={(value) => set('floor', value)} onBrowse={() => { setPicker('floor'); setPickerQuery('') }} />
                </Field>
                <Field label="Bin">
                  <BrowseInput label="Bin" value={form.bin} onChange={(value) => set('bin', value)} onBrowse={() => { setPicker('bin'); setPickerQuery('') }} />
                </Field>
                <Field label="Section (storage)">
                  <BrowseInput label="Section" value={form.storageSection} onChange={(value) => set('storageSection', value)} onBrowse={() => { setPicker('storageSection'); setPickerQuery('') }} />
                </Field>
                <Field label="Shelf">
                  <BrowseInput label="Shelf" value={form.shelf} onChange={(value) => set('shelf', value)} onBrowse={() => { setPicker('shelf'); setPickerQuery('') }} />
                </Field>
                <Field label="Height"><Input type="number" step="0.01" min="0" value={form.height} onChange={(e) => set('height', e.target.value)} /></Field>
                <Field label="Width"><Input type="number" step="0.01" min="0" value={form.width} onChange={(e) => set('width', e.target.value)} /></Field>
                <Field label="Length"><Input type="number" step="0.01" min="0" value={form.length} onChange={(e) => set('length', e.target.value)} /></Field>
              </div>
            </SectionCard>
          ) : tab === 'reorder' ? (
            <SectionCard title="Reorder" hint="Low-stock alerts compare stock with the reorder level.">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <Field label="Reorder level (pcs)" hint="Stock at or below this number shows a reorder alert.">
                  <Input type="number" step="1" min="0" value={form.reorderLevel} onChange={(e) => set('reorderLevel', e.target.value)} />
                </Field>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.outOfStock} onChange={(e) => set('outOfStock', e.target.checked)} /> Out of stock</label>
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.topDeals} onChange={(e) => set('topDeals', e.target.checked)} /> Top deals</label>
              </div>
              <p className="text-[11px] text-muted-foreground">Stock count changes only through stock entries, counts or transfers. Use the product list for Quick Reorder.</p>
            </SectionCard>
          ) : tab === 'others' ? (
            <SectionCard title="Others" hint="Commission, loyalty points and sales-channel settings.">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <Field label="Agent com (%)"><Input type="number" step="0.01" min="0" max="100" value={form.agentCommission} onChange={(e) => set('agentCommission', e.target.value)} /></Field>
                <Field label="Points"><Input type="number" step="1" min="0" value={form.points} onChange={(e) => set('points', e.target.value)} /></Field>
                <Field label="E-Comm">
                  <Select value={form.ecomm} onValueChange={(value) => set('ecomm', value === 'yes' ? 'yes' : 'no')} options={[{ value: 'no', label: 'NO' }, { value: 'yes', label: 'YES' }]} />
                </Field>
                <Field label="Tag number">
                  <Select value={form.tagNumber} onValueChange={(value) => set('tagNumber', value === 'yes' ? 'yes' : 'no')} options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]} />
                </Field>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.pointsRequired} onChange={(e) => set('pointsRequired', e.target.checked)} /> Points required</label>
              </div>
            </SectionCard>
          ) : (
            <SectionCard title="Price" hint="Margins and rates used by purchasing and sales.">
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input type="radio" name="purchase-by" checked={form.purchaseBy === 'mrp'} onChange={() => set('purchaseBy', 'mrp')} className="accent-primary-600" />
                  Purchase by MRP
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="purchase-by" checked={form.purchaseBy === 'cost'} onChange={() => set('purchaseBy', 'cost')} className="accent-primary-600" />
                  Purchase by cost
                </label>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <Field label="Pur base cost (excl. tax)">
                  <Input type="number" step="0.01" min="0" value={form.purBaseCost} onChange={(e) => set('purBaseCost', e.target.value)} />
                </Field>
                <Field label="Avg pur cost (incl. tax)">
                  <Input readOnly value={avgPurCost} placeholder="Cost plus tax" />
                </Field>
                <Field label="M.R.P margin (%)">
                  <Input type="number" step="0.01" min="0" value={form.mrpMargin} onChange={(e) => set('mrpMargin', e.target.value)} />
                </Field>
                <Field label="M.R.P">
                  <Input type="number" step="0.01" min="0" value={form.mrp} onChange={(e) => set('mrp', e.target.value)} />
                </Field>
                <Field label="Sales margin (%)">
                  <Input type="number" step="0.01" min="0" value={form.salesMargin} onChange={(e) => set('salesMargin', e.target.value)} />
                </Field>
                <Field label="Sales rate *">
                  <Input type="number" step="0.01" min="0" value={form.salesRate} onChange={(e) => set('salesRate', e.target.value)} placeholder="Selling price" />
                </Field>
                <Field label="Wh.Sale margin (%)">
                  <Input type="number" step="0.01" min="0" value={form.wholesaleMargin} onChange={(e) => set('wholesaleMargin', e.target.value)} />
                </Field>
                <Field label="Wh sales rate">
                  <Input type="number" step="0.01" min="0" value={form.wholesaleRate} onChange={(e) => set('wholesaleRate', e.target.value)} />
                </Field>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.rateValidation} onChange={(e) => set('rateValidation', e.target.checked)} /> Rate validation</label>
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.multiPrice} onChange={(e) => set('multiPrice', e.target.checked)} /> MultiPrice</label>
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.fixedMargin} onChange={(e) => set('fixedMargin', e.target.checked)} /> Fixed margin</label>
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.batchExpiry} onChange={(e) => set('batchExpiry', e.target.checked)} /> Batch/Expiry</label>
                <label className="flex items-center gap-2"><input type="checkbox" className="accent-primary-600" checked={form.looseItem} onChange={(e) => set('looseItem', e.target.checked)} /> Loose item</label>
              </div>
            </SectionCard>
          )}

          <div className="sticky bottom-0 z-10 -mx-5 border-t border-border/60 bg-background/95 px-5 py-3 backdrop-blur lg:-mx-7 lg:px-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p
                className={cn(
                  'text-sm font-semibold',
                  editing
                    ? 'text-primary-700 dark:text-primary-300'
                    : 'rounded-md bg-[#dc2626] px-3 py-2 text-white shadow-sm',
                )}
              >
                BarcodeNo :{' '}
                <span className="font-mono tabular-nums">{sku || (skuLoading ? 'Generating…' : 'Generated on save')}</span>
              </p>
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={() => navigate(editing && id ? `/products/${id}` : '/products')} disabled={saving}>
                  Cancel
                </Button>
                <Button type="button" onClick={() => void submit()} disabled={saving || uploading || !canSave}>
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  Save
                </Button>
              </div>
            </div>
          </div>
        </>
      )}

      <AppDialog open={copyOpen} onOpenChange={setCopyOpen} size="md" title="Copy product from existing" description="Copy a product's setup into this form. The barcode is still generated fresh.">
        <div className="space-y-3">
          <Input value={copyQuery} onChange={(e) => setCopyQuery(e.target.value)} placeholder="Search by name or barcode" aria-label="Search products" />
          <div className="max-h-[50vh] space-y-1 overflow-y-auto">
            {copyResults.map((product) => (
              <button
                key={product.id}
                type="button"
                onClick={() => {
                  applyProduct(product)
                  setCopyOpen(false)
                }}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-transparent px-3 py-2 text-left text-sm hover:border-primary-200 hover:bg-primary-50"
              >
                <span className="min-w-0 truncate font-medium text-foreground">{product.name}</span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{product.sku}</span>
              </button>
            ))}
            {copyResults.length === 0 ? <p className="px-3 py-6 text-center text-sm text-muted-foreground">No product matches that search.</p> : null}
          </div>
        </div>
      </AppDialog>

      <AppDialog
        open={picker !== null}
        onOpenChange={(next) => { if (!next) { setPicker(null); setPickerQuery('') } }}
        size="sm"
        title={`Browse ${picker ?? ''}`}
        description="Pick an existing value or type a new one."
      >
        <div className="space-y-3">
          <Input value={pickerQuery} onChange={(e) => setPickerQuery(e.target.value)} placeholder="Search or type a new value" aria-label="Search values" />
          <div className="max-h-[45vh] space-y-1 overflow-y-auto">
            {filteredPickerOptions.map((option) => (
              <button key={option} type="button" onClick={() => applyPicker(option)} className="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-primary-50">
                {option}
              </button>
            ))}
            {filteredPickerOptions.length === 0 && !pickerQuery.trim() ? (
              <p className="px-3 py-4 text-center text-xs text-muted-foreground">No saved values yet — type one below.</p>
            ) : null}
          </div>
          {pickerQuery.trim() && !filteredPickerOptions.some((option) => option.toLowerCase() === pickerQuery.trim().toLowerCase()) ? (
            <Button type="button" variant="outline" className="w-full" onClick={() => applyPicker(pickerQuery.trim())}>
              Use “{pickerQuery.trim()}”
            </Button>
          ) : null}
        </div>
      </AppDialog>
    </div>
  )
}
