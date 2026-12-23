import { toast } from '@/components/ui/confirm'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  Copy,
  Edit,
  Gem,
  RefreshCw,
  ScanBarcode,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { ProductDialog } from '@/components/product-dialog'
import { productImageGallery } from '@/lib/product-image'
import { hasRealOptions, variantEffectivePrice } from '@/lib/productVariants'
import { rowLocationLabel } from '@/lib/locations'
import {
  priceRange,
  productPriceBreakdown,
  shopifyListingLabel,
  shopifyStatusLabel,
  stockStatus,
  variantNetWeight,
  variantReorderLevel,
} from '@/lib/productView'
import { dbApi, shopifyApi } from '@/lib/api'
import type { Product, ProductVariant, SilverRate } from '@/types'
import { formatCurrency, formatDate, formatDateTime, formatWeight } from '@/lib/format'
import { cn } from '@/lib/utils'

const TABS = [
  { v: 'overview', label: 'Overview' },
  { v: 'pricing', label: 'Pricing' },
  { v: 'inventory', label: 'Inventory' },
  { v: 'movements', label: 'Stock History' },
  { v: 'shopify', label: 'Shopify' },
  { v: 'sales', label: 'Sales History' },
  { v: 'purchase', label: 'Purchase History' },
  { v: 'audit', label: 'Audit History' },
] as const

type TabId = (typeof TABS)[number]['v']

export default function ProductDetailPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [product, setProduct] = useState<Product | null>(null)
  const [loading, setLoading] = useState(true)
  const [silverRate, setSilverRate] = useState<SilverRate | null>(null)
  const [error, setError] = useState('')
  const [editOpen, setEditOpen] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [variants, setVariants] = useState<ProductVariant[]>([])
  const [variantError, setVariantError] = useState('')
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null)
  const [tab, setTab] = useState<TabId>('overview')

  const loadVariants = useCallback((p: Product | null) => {
    if (!p?.id || !hasRealOptions(p.options)) {
      setVariants([])
      setVariantError('')
      setSelectedVariantId(null)
      return
    }
    dbApi.getProductVariants(p.id)
      .then(({ variants: rows }) => {
        const next = rows ?? []
        setVariants(next)
        setVariantError('')
        setSelectedVariantId((current) => current && next.some((row) => row.id === current) ? current : next[0]?.id ?? null)
      })
      .catch((e) => {
        setVariants([])
        setVariantError(e instanceof Error ? e.message : 'Could not load variants')
      })
  }, [])

  const reload = useCallback(() => {
    setLoading(true)
    setError('')
    dbApi.getProductById(id ?? '')
      .then((p) => {
        setProduct(p ?? null)
        loadVariants(p ?? null)
        setLoading(false)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : 'Could not load product')
        setLoading(false)
      })
    dbApi.getSilverRate().then(setSilverRate).catch(() => {})
  }, [id, loadVariants])

  useEffect(() => {
    queueMicrotask(() => reload())
  }, [reload])

  const selectedVariant = variants.find((row) => row.id === selectedVariantId) ?? variants[0] ?? null
  const rate = silverRate?.rate ?? product?.silverRate ?? 0

  const variantRows = useMemo(() => {
    if (!product) return []
    return variants.map((variant) => {
      const stock = Math.floor(Number(variant.stock) || 0)
      const reorder = variantReorderLevel(product, variant)
      return {
        variant,
        stock,
        reorder,
        status: stockStatus(stock, reorder),
        weight: variantNetWeight(product, variant),
        price: variantEffectivePrice(product.sellingPrice, variant),
      }
    })
  }, [product, variants])

  if (loading) {
    return (
      <div className="product-view-page flex h-full min-h-0 flex-col gap-3 overflow-hidden px-3 py-3">
        <Skeleton className="h-8 w-72" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="min-h-0 flex-1 rounded-lg" />
      </div>
    )
  }

  if (error) {
    return (
      <div className="product-view-page flex h-full min-h-0 flex-col items-start gap-3 overflow-hidden px-3 py-4">
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        <Button variant="outline" size="sm" onClick={reload}>Try again</Button>
      </div>
    )
  }

  if (!product) {
    return (
      <div className="product-view-page flex h-full min-h-0 flex-col gap-2 overflow-hidden px-3 py-4">
        <p className="text-sm text-muted-foreground">Product not found.</p>
        <Link to="/products" className="text-sm text-primary-700">Back to products</Link>
      </div>
    )
  }

  const prices = variantRows.length > 0 ? variantRows.map((row) => row.price) : [product.sellingPrice]
  const weights = variantRows.length > 0 ? variantRows.map((row) => row.weight) : [product.netWeight]
  const priceSpan = priceRange(prices)
  const weightSpan = priceRange(weights)
  const stock = product.stock ?? 0
  const retailValue = variantRows.length > 0
    ? variantRows.reduce((sum, row) => sum + row.price * Math.max(0, row.stock), 0)
    : (product.sellingPrice ?? 0) * Math.max(0, stock)
  const brand = product.setup?.brandName || product.vendor || product.collection || '—'

  const syncShopify = async () => {
    setSyncing(true)
    try {
      const result = await shopifyApi.pushProducts([product.id])
      const fresh = await dbApi.getProductById(product.id)
      if (fresh) {
        setProduct(fresh)
        loadVariants(fresh)
      }
      if (result.errors.length > 0) toast.error(result.errors[0] ?? 'Sync failed')
      else if (result.created > 0 || (result.updated ?? 0) > 0) setNotice(`Synced "${product.name}" to Shopify.`)
      else setNotice(result.message || 'Shopify already has the latest listing for this product.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Sync failed')
    } finally {
      setSyncing(false)
    }
  }

  const selectVariant = (variantId: string) => {
    setSelectedVariantId(variantId)
    setTab('pricing')
  }

  return (
    <div className="product-view-page flex h-full min-h-0 flex-col gap-2 overflow-hidden px-3 py-2">
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-lg font-semibold text-foreground">{product.name}</h1>
            <Badge variant={product.status === 'active' ? 'success' : 'muted'}>{product.status ?? '—'}</Badge>
            <span className="text-xs text-muted-foreground">
              {product.sku} · {product.category || '—'} · {brand}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button variant="outline" size="sm" onClick={() => navigate(`/products/labels?ids=${product.id}`)}>
            <ScanBarcode className="h-3.5 w-3.5" /> Print labels
          </Button>
          <Button variant="outline" size="sm" onClick={() => void syncShopify()} disabled={syncing}>
            <RefreshCw className={cn('h-3.5 w-3.5', syncing && 'animate-spin')} /> Sync Shopify
          </Button>
          <Button variant="outline" size="sm" onClick={() => setCopyOpen(true)}>
            <Copy className="h-3.5 w-3.5" /> Copy
          </Button>
          <Button size="sm" onClick={() => setEditOpen(true)}>
            <Edit className="h-3.5 w-3.5" /> Edit
          </Button>
        </div>
      </div>

      {notice ? (
        <div className="shrink-0 rounded-md border border-success-100 bg-success-50/60 px-3 py-1.5 text-xs text-success-700">
          {notice}
        </div>
      ) : null}

      <ProductDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        mode="edit"
        product={product}
        onSaved={(saved, pushed) => {
          setProduct(saved)
          loadVariants(saved)
          setNotice(pushed ? `Updated "${saved.name}" and pushed it to Shopify.` : `Updated "${saved.name}".`)
        }}
      />
      <ProductDialog
        open={copyOpen}
        onOpenChange={setCopyOpen}
        mode="add"
        duplicateOf={product}
        onSaved={(saved) => {
          setCopyOpen(false)
          navigate(`/products/${saved.id}`)
        }}
      />

      <div className="grid shrink-0 grid-cols-2 gap-2 md:grid-cols-5">
        <Kpi label="Selling Price" value={rangeLabel(priceSpan, (n) => formatCurrency(n))} />
        <Kpi label="Net Weight" value={rangeLabel(weightSpan, (n) => formatWeight(n).replace(' gm', ' g'))} />
        <Kpi label="Silver Rate · Making" value={`₹${rate}/g · ₹${product.makingCharge ?? 0}/g`} />
        <Kpi label="Total Stock" value={`${stock} pcs`} />
        <Kpi label="Stock Value (Retail)" value={formatCurrency(retailValue)} />
      </div>

      {variantError ? (
        <p className="shrink-0 text-xs text-red-600 dark:text-red-400">{variantError}</p>
      ) : null}

      {variantRows.length > 0 ? (
        <div className="shrink-0 overflow-hidden rounded-lg border">
          <div className="flex items-center justify-between px-3 py-1.5">
            <p className="text-xs font-semibold text-foreground">
              Variants · {product.options?.map((o) => o.name).join(' × ') ?? 'Options'} · {variantRows.length} combination{variantRows.length === 1 ? '' : 's'}
            </p>
            <p className="text-[11px] text-muted-foreground">Click a row to see its price breakdown</p>
          </div>
          <div className="max-h-[168px] overflow-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-muted/50 text-[10px] uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-1.5 font-medium">Variant</th>
                  <th className="px-3 py-1.5 font-medium">SKU</th>
                  <th className="px-3 py-1.5 font-medium">Barcode</th>
                  <th className="px-3 py-1.5 text-right font-medium">Net Wt</th>
                  <th className="px-3 py-1.5 text-right font-medium">Price</th>
                  <th className="px-3 py-1.5 text-right font-medium">Available</th>
                </tr>
              </thead>
              <tbody>
                {variantRows.map((row) => (
                  <tr
                    key={row.variant.id}
                    className={cn('cursor-pointer border-t', selectedVariant?.id === row.variant.id && 'bg-primary-50/50')}
                    onClick={() => selectVariant(row.variant.id)}
                  >
                    <td className="px-3 py-1.5 font-medium">{row.variant.title || row.variant.name || row.variant.sku}</td>
                    <td className="px-3 py-1.5 font-mono">{row.variant.sku}</td>
                    <td className="px-3 py-1.5 font-mono">{row.variant.barcode || '—'}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatWeight(row.weight).replace(' gm', ' g')}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{formatCurrency(row.price, { decimals: true })}</td>
                    <td className="px-3 py-1.5">
                      <div className="flex items-center justify-end gap-1.5">
                        <span className={cn(
                          'tabular-nums',
                          row.status.kind === 'out' && 'text-muted-foreground',
                          row.status.kind === 'low' && 'text-amber-600',
                          row.status.kind === 'in-stock' && 'text-success-700',
                        )}>
                          {row.stock} pcs{row.status.kind === 'low' ? ' · low' : row.status.kind === 'out' ? ' · out' : ''}
                        </span>
                        <button
                          type="button"
                          className="rounded p-0.5 text-muted-foreground"
                          title="Print labels"
                          onClick={(e) => {
                            e.stopPropagation()
                            navigate(`/products/labels?ids=${product.id}`)
                          }}
                        >
                          <ScanBarcode className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      <Tabs value={tab} onValueChange={(value) => setTab(value as TabId)} className="flex min-h-0 flex-1 flex-col">
        <TabsList className="product-view-tabs h-auto w-full shrink-0 justify-start gap-1 overflow-x-auto rounded-none bg-transparent p-0 shadow-none">
          {TABS.map((item) => (
            <TabsTrigger
              key={item.v}
              value={item.v}
              className="product-view-tab rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground data-[state=active]:border-transparent"
            >
              {item.v === 'overview' ? <Gem className="h-3.5 w-3.5" /> : null}
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <div className="mt-2 min-h-0 flex-1 overflow-auto rounded-lg border bg-card p-3">
          <TabsContent value="overview" className="mt-0">
            <OverviewTab product={product} rate={rate} />
          </TabsContent>
          <TabsContent value="pricing" className="mt-0">
            <PricingTab product={product} variant={selectedVariant} rate={rate} />
          </TabsContent>
          <TabsContent value="inventory" className="mt-0">
            <InventoryTab product={product} rows={variantRows} />
          </TabsContent>
          <TabsContent value="movements" className="mt-0">
            <StockHistoryTab product={product} variants={variants} />
          </TabsContent>
          <TabsContent value="shopify" className="mt-0">
            <ShopifyTab product={product} variant={selectedVariant} syncing={syncing} onSync={() => void syncShopify()} />
          </TabsContent>
          <TabsContent value="sales" className="mt-0">
            <SalesHistoryTab product={product} variants={variants} />
          </TabsContent>
          <TabsContent value="purchase" className="mt-0">
            <PurchaseHistoryTab product={product} variants={variants} />
          </TabsContent>
          <TabsContent value="audit" className="mt-0">
            <AuditHistoryTab product={product} />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  )
}

function rangeLabel(span: { min: number; max: number } | null, format: (n: number) => string) {
  if (!span) return '—'
  if (span.min === span.max) return format(span.min)
  return `${format(span.min)} – ${format(span.max)}`
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-card px-3 py-2">
      <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  )
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="truncate text-[13px] font-medium text-foreground">{value || '—'}</p>
    </div>
  )
}

function OverviewTab({ product, rate }: { product: Product; rate: number }) {
  const gallery = productImageGallery(product)
  const [activeImage, setActiveImage] = useState(0)
  const setup = product.setup
  const selling = product.sellingPrice ?? 0
  const cost = Number(product.costPrice ?? 0)
  const salesMargin = setup?.salesMargin ?? (cost > 0 && selling > 0 ? Math.round(((selling - cost) / selling) * 10000) / 100 : null)
  const mrp = setup?.mrp
  const mrpMargin = setup?.mrpMargin
  const shopify = shopifyStatusLabel(product.shopifyStatus)
  const imageIndex = gallery.length === 0 ? 0 : Math.min(activeImage, gallery.length - 1)
  const currentImage = gallery[imageIndex]

  useEffect(() => {
    setActiveImage(0)
  }, [product.id])

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-[140px_1fr]">
      <div className="space-y-2">
        <div className="flex h-[120px] items-center justify-center overflow-hidden rounded-md border border-dashed bg-muted/30 text-[11px] text-muted-foreground">
          {currentImage ? <img src={currentImage} alt="" className="h-full w-full object-contain" /> : 'Product image (JPG / PNG)'}
        </div>
        {gallery.length > 1 ? (
          <div className="flex flex-wrap gap-1">
            {gallery.map((src, index) => (
              <button
                key={src}
                type="button"
                aria-label={`Show image ${index + 1} of ${gallery.length}`}
                aria-pressed={index === imageIndex}
                onClick={() => setActiveImage(index)}
                className={cn(
                  'h-9 w-9 overflow-hidden rounded border bg-muted/30',
                  index === imageIndex ? 'border-foreground' : 'border-border',
                )}
              >
                <img src={src} alt="" className="h-full w-full object-cover" />
              </button>
            ))}
          </div>
        ) : null}
        <ul className="space-y-1 text-[11px] text-muted-foreground">
          <li>{product.trackInventory === false ? '○' : '✓'} Track inventory</li>
          <li>{product.chargeOnTax === false ? '○' : '✓'} Charge on tax</li>
          <li>{product.shopifyStatus === 'synced' ? '✓' : '○'} Push to Shopify · {shopify}</li>
        </ul>
      </div>
      <div className="space-y-3">
        <section>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Basic</p>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            <Field label="Product Name" value={product.name} />
            <Field label="Category" value={product.category} />
            <Field label="Sub Category" value={setup?.subCategory || 'Same as category'} />
            <Field label="Brand" value={setup?.brandName || product.vendor || '—'} />
            <Field label="Vendor" value={product.supplier || '—'} />
            <Field label="Barcode No" value={product.sku} />
            <Field label="HSN / SAC" value={product.hsn || '—'} />
            <Field label="HUID" value={product.huid || '—'} />
            <Field label="Unit" value={setup?.smallUnit || 'PCS'} />
            <Field label="Piece Rate" value={product.pieceRateProduct ? formatCurrency(product.fixedPieceRate ?? selling) : 'Off'} />
          </div>
        </section>
        <section>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Weight and pricing</p>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            <Field label="Net Weight" value={formatWeight(product.netWeight).replace(' gm', ' g')} />
            <Field label="Silver Rate" value={`₹${rate}/g`} />
            <Field label="Making Charge" value={`₹${product.makingCharge ?? 0}/g`} />
            <Field label="GST" value={`${product.gst ?? 3} %`} />
            <Field label="Purity" value={product.purity != null ? `${product.purity} %` : '—'} />
          </div>
        </section>
        <section>
          <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Cost and margin</p>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            <Field label="Pur Base Cost" value={cost > 0 ? formatCurrency(cost, { decimals: true }) : '—'} />
            <Field label="Avg Pur Cost" value={cost > 0 ? formatCurrency(cost, { decimals: true }) : '—'} />
            <Field label="Selling Price" value={formatCurrency(selling, { decimals: true })} />
            <Field label="Sales Margin" value={salesMargin != null ? `${salesMargin} %` : '—'} />
            <Field
              label="M.R.P. Margin"
              value={mrp != null && mrp > 0 ? `${formatCurrency(mrp)} · ${mrpMargin ?? '—'} %` : (mrpMargin != null ? `${mrpMargin} %` : '—')}
            />
          </div>
        </section>
      </div>
    </div>
  )
}

function PricingTab({ product, variant, rate }: { product: Product; variant: ProductVariant | null; rate: number }) {
  const breakdown = productPriceBreakdown({ product, variant, silverRate: rate })
  const title = variant
    ? `${variant.title || variant.name || variant.sku} · ${formatWeight(breakdown.netWeight).replace(' gm', ' g')}`
    : `${product.name} · ${formatWeight(breakdown.netWeight).replace(' gm', ' g')}`

  if (product.pieceRateProduct) {
    return (
      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-lg border p-3">
          <p className="text-sm font-semibold">{title}</p>
          <PriceLine label="Fixed piece rate" value={formatCurrency(breakdown.computedPrice, { decimals: true })} />
        </div>
        <CompareCard breakdown={breakdown} />
      </div>
    )
  }

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="rounded-lg border p-3">
        <p className="mb-2 text-sm font-semibold">{title}</p>
        <PriceLine label={`Silver value @ ₹${breakdown.silverRate}/g`} value={formatCurrency(breakdown.silverValue, { decimals: true })} />
        <PriceLine label={`Making @ ₹${breakdown.makingCharge}/g`} value={formatCurrency(breakdown.makingValue, { decimals: true })} />
        {breakdown.addOn ? <PriceLine label="Variant add-on" value={formatCurrency(breakdown.addOn, { decimals: true })} /> : null}
        <PriceLine label="Subtotal" value={formatCurrency(breakdown.subtotal, { decimals: true })} />
        <PriceLine label={`GST ${breakdown.gstRate}%`} value={formatCurrency(breakdown.gst, { decimals: true })} />
        <div className="mt-2 flex items-center justify-between text-sm font-semibold text-success-700">
          <span>Computed price</span>
          <span className="tabular-nums">{formatCurrency(breakdown.computedPrice, { decimals: true })}</span>
        </div>
      </div>
      <CompareCard breakdown={breakdown} />
    </div>
  )
}

function CompareCard({ breakdown }: { breakdown: ReturnType<typeof productPriceBreakdown> }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="mb-2 text-sm font-semibold">Compare</p>
      <PriceLine label="Current Shopify price" value={formatCurrency(breakdown.listedPrice, { decimals: true })} />
      <PriceLine label="Difference" value={formatCurrency(breakdown.difference, { decimals: true })} />
      <PriceLine label="Avg purchase cost" value={breakdown.costPrice != null ? formatCurrency(breakdown.costPrice, { decimals: true }) : '—'} />
      <PriceLine label="Margin" value={breakdown.marginPct != null ? `${breakdown.marginPct} %` : '—'} />
      <p className="mt-2 text-[11px] text-muted-foreground">Shopify price updates only after silver rate approval.</p>
    </div>
  )
}

function PriceLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between py-0.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums text-foreground">{value}</span>
    </div>
  )
}

function InventoryTab({
  product,
  rows,
}: {
  product: Product
  rows: Array<{ variant: ProductVariant; stock: number; reorder: number; status: ReturnType<typeof stockStatus>; weight: number; price: number }>
}) {
  const stock = product.stock ?? 0
  const weightOnHand = rows.length > 0
    ? rows.reduce((sum, row) => sum + row.weight * Math.max(0, row.stock), 0)
    : (product.netWeight ?? 0) * Math.max(0, stock)
  const cost = Number(product.costPrice ?? 0)
  const retail = rows.length > 0
    ? rows.reduce((sum, row) => sum + row.price * Math.max(0, row.stock), 0)
    : (product.sellingPrice ?? 0) * Math.max(0, stock)
  const inventoryRows = rows.length > 0
    ? rows
    : [{
        variant: { id: product.id, sku: product.sku, title: product.name } as ProductVariant,
        stock,
        reorder: product.reorderLevel ?? 0,
        status: stockStatus(stock, product.reorderLevel),
        weight: product.netWeight,
        price: product.sellingPrice,
      }]

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Kpi label="Available" value={`${stock} pcs`} />
        <Kpi label="Weight on hand" value={formatWeight(weightOnHand).replace(' gm', ' g')} />
        <Kpi label="Value at cost" value={cost > 0 ? formatCurrency(cost * Math.max(0, stock), { decimals: true }) : '—'} />
        <Kpi label="Value at retail" value={formatCurrency(retail, { decimals: true })} />
      </div>
      <table className="w-full text-left text-xs">
        <thead className="text-[10px] uppercase tracking-wide text-muted-foreground">
          <tr>
            <th className="py-1.5 font-medium">Variant</th>
            <th className="py-1.5 text-right font-medium">Available</th>
            <th className="py-1.5 text-right font-medium">Reorder level</th>
            <th className="py-1.5 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {inventoryRows.map((row) => (
            <tr key={row.variant.id} className="border-t">
              <td className="py-1.5 font-medium">{row.variant.title || row.variant.sku}</td>
              <td className="py-1.5 text-right tabular-nums">{row.stock}</td>
              <td className="py-1.5 text-right tabular-nums">{row.reorder}</td>
              <td className={cn(
                'py-1.5',
                row.status.kind === 'in-stock' && 'text-success-700',
                row.status.kind === 'low' && 'text-amber-600',
                row.status.kind === 'out' && 'text-red-600',
              )}>
                {row.status.label}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ShopifyTab({
  product,
  variant,
  syncing,
  onSync,
}: {
  product: Product
  variant: ProductVariant | null
  syncing: boolean
  onSync: () => void
}) {
  const status = shopifyStatusLabel(product.shopifyStatus)
  const listing = shopifyListingLabel(product.shopifyStatus, product.status)
  const price = variant ? variantEffectivePrice(product.sellingPrice, variant) : product.sellingPrice
  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="min-w-[240px] rounded-lg border p-3 text-xs">
        <PriceLine label="Listing" value={listing} />
        <PriceLine label="Shopify ID" value={product.shopifyId || '—'} />
        <PriceLine label="Sync status" value={status} />
        <PriceLine label="Last sync" value="—" />
        <PriceLine
          label={variant ? `Shopify price (${variant.title || variant.sku})` : 'Shopify price'}
          value={formatCurrency(price, { decimals: true })}
        />
      </div>
      <div className="flex flex-col gap-2">
        <Button variant="outline" size="sm" onClick={onSync} disabled={syncing}>
          <RefreshCw className={cn('h-3.5 w-3.5', syncing && 'animate-spin')} /> Sync now
        </Button>
        {product.shopifyId && product.shopifyStatus !== 'deleted_on_shopify' ? (
          <Button variant="outline" size="sm" asChild>
            <a href={`https://admin.shopify.com/products/${product.shopifyId}`} target="_blank" rel="noreferrer">Open in Shopify</a>
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function useAsyncRows<T>(loader: () => Promise<T[]>, deps: unknown[]) {
  const [rows, setRows] = useState<T[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      setLoading(true)
      setError('')
      loader()
        .then((data) => { if (!cancelled) setRows(data) })
        .catch((e) => { if (!cancelled) { setRows([]); setError(e instanceof Error ? e.message : 'Could not load data') } })
        .finally(() => { if (!cancelled) setLoading(false) })
    })
    return () => { cancelled = true }
    // The caller owns the dependency list for this loader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return { rows, loading, error }
}

function HistoryState({ loading, error, empty, emptyText }: { loading: boolean; error: string; empty: boolean; emptyText: string }) {
  if (loading) return <p className="text-xs text-muted-foreground">Loading…</p>
  if (error) return <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
  if (empty) return <p className="text-xs text-muted-foreground">{emptyText}</p>
  return null
}

function StockHistoryTab({ product, variants }: { product: Product; variants: ProductVariant[] }) {
  const skuKey = [product.sku, ...variants.map((v) => v.sku)].join('|')
  const { rows, loading, error } = useAsyncRows(async () => {
    const skus = [...new Set([product.sku, ...variants.map((v) => v.sku)].filter(Boolean))]
    const [levels, ...movementSets] = await Promise.all([
      dbApi.getStockLevels(product.sku),
      ...skus.map((sku) => dbApi.getStockMovements(sku)),
    ])
    const movements = movementSets.flat()
    const seen = new Set<string>()
    const unique = movements.filter((row) => {
      if (seen.has(row.id)) return false
      seen.add(row.id)
      return true
    })
    unique.sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
    return [{ levels, movements: unique }]
  }, [skuKey, product.sku])

  const payload = rows[0]
  const locationText = payload?.levels.length
    ? payload.levels.map((level) => `${rowLocationLabel(level)} ${level.qty} pcs`).join(' · ')
    : 'No location balances yet'

  return (
    <div className="space-y-2">
      <HistoryState loading={loading} error={error} empty={false} emptyText="" />
      {!loading && !error ? (
        <>
          <p className="text-xs text-muted-foreground">Stock by location: {locationText}</p>
          {!payload || payload.movements.length === 0 ? (
            <p className="text-xs text-muted-foreground">No stock movements recorded for this product.</p>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="text-[10px] uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="py-1.5 font-medium">Date</th>
                  <th className="py-1.5 font-medium">Type</th>
                  <th className="py-1.5 font-medium">Variant</th>
                  <th className="py-1.5 text-right font-medium">Change</th>
                  <th className="py-1.5 text-right font-medium">Balance</th>
                  <th className="py-1.5 font-medium">Ref</th>
                </tr>
              </thead>
              <tbody>
                {payload.movements.map((row) => (
                  <tr key={row.id} className="border-t">
                    <td className="py-1.5">{row.date ? formatDate(row.date) : '—'}</td>
                    <td className="py-1.5">{movementType(row.type)}</td>
                    <td className="py-1.5">{row.variantTitle || row.variantSku || '—'}</td>
                    <td className={cn('py-1.5 text-right tabular-nums', Number(row.qty) < 0 ? 'text-red-600' : 'text-success-700')}>
                      {Number(row.qty) > 0 ? '+' : ''}{row.qty}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{row.stockAfter ?? '—'}</td>
                    <td className="py-1.5 font-mono">{row.refId || row.note || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : null}
    </div>
  )
}

const MOVEMENT_LABEL: Record<string, string> = {
  purchase_in: 'Purchase',
  purchase_return_out: 'Purchase return',
  sale_out: 'Sale',
  sale_return_in: 'Sales return',
  transfer_in: 'Transfer in',
  transfer_out: 'Transfer out',
  count_adjust: 'Stock count',
  shopify_sync: 'Shopify sync',
  opening: 'Opening balance',
  manual: 'Manual adjustment',
}

function movementType(type: string) {
  return MOVEMENT_LABEL[type] ?? type
}

function SalesHistoryTab({ product, variants }: { product: Product; variants: ProductVariant[] }) {
  const skus = useMemo(() => new Set([product.sku, ...variants.map((v) => v.sku)].filter(Boolean)), [product.sku, variants])
  const { rows, loading, error } = useAsyncRows(async () => {
    const invoices = await dbApi.getInvoicesWithItems()
    return invoices.flatMap((inv) =>
      (inv.items ?? [])
        .filter((item) => skus.has(item.sku))
        .map((item) => ({
          id: `${inv.id}-${item.sku}-${item.qty}`,
          date: inv.date,
          invoice: inv.number,
          customer: inv.customer,
          variant: variants.find((v) => v.sku === item.sku)?.title || item.sku,
          qty: item.qty,
          amount: Number(item.amount),
        })),
    )
  }, [product.id, [...skus].join('|')])

  return (
    <div>
      <HistoryState loading={loading} error={error} empty={!loading && !error && rows.length === 0} emptyText="No sales recorded for this product." />
      {!loading && !error && rows.length > 0 ? (
        <table className="w-full text-left text-xs">
          <thead className="text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="py-1.5 font-medium">Date</th>
              <th className="py-1.5 font-medium">Invoice</th>
              <th className="py-1.5 font-medium">Customer</th>
              <th className="py-1.5 font-medium">Variant</th>
              <th className="py-1.5 text-right font-medium">Qty</th>
              <th className="py-1.5 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t">
                <td className="py-1.5">{formatDate(row.date)}</td>
                <td className="py-1.5 font-medium">{row.invoice}</td>
                <td className="py-1.5">{row.customer}</td>
                <td className="py-1.5">{row.variant}</td>
                <td className="py-1.5 text-right tabular-nums">{row.qty}</td>
                <td className="py-1.5 text-right tabular-nums">{formatCurrency(row.amount, { decimals: true })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  )
}

function PurchaseHistoryTab({ product, variants }: { product: Product; variants: ProductVariant[] }) {
  const skuKey = [product.sku, ...variants.map((v) => v.sku)].join('|')
  const { rows, loading, error } = useAsyncRows(async () => {
    const invoices = await dbApi.getPurchaseInvoices()
    const details = await Promise.all(invoices.slice(0, 80).map((inv) => dbApi.getPurchaseInvoiceWithItems(inv.id).catch(() => null)))
    const skus = new Set([product.sku, ...variants.map((v) => v.sku)])
    return details.flatMap((inv) => {
      if (!inv) return []
      return (inv.lines ?? [])
        .filter((line) => line.productId === product.id || skus.has(line.sku))
        .map((line) => ({
          id: `${inv.id}-${line.id ?? line.sku}`,
          date: inv.date,
          invoice: inv.number,
          supplier: inv.supplier,
          variant: variants.find((v) => v.id === line.variantId || v.sku === line.sku)?.title || line.sku,
          qty: line.qty,
          amount: Number(line.amount),
        }))
    })
  }, [product.id, skuKey])

  return (
    <div>
      <HistoryState loading={loading} error={error} empty={!loading && !error && rows.length === 0} emptyText="No purchases recorded for this product." />
      {!loading && !error && rows.length > 0 ? (
        <table className="w-full text-left text-xs">
          <thead className="text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="py-1.5 font-medium">Date</th>
              <th className="py-1.5 font-medium">Invoice</th>
              <th className="py-1.5 font-medium">Supplier</th>
              <th className="py-1.5 font-medium">Variant</th>
              <th className="py-1.5 text-right font-medium">Qty</th>
              <th className="py-1.5 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t">
                <td className="py-1.5">{formatDate(row.date)}</td>
                <td className="py-1.5 font-medium">{row.invoice}</td>
                <td className="py-1.5">{row.supplier}</td>
                <td className="py-1.5">{row.variant}</td>
                <td className="py-1.5 text-right tabular-nums">{row.qty}</td>
                <td className="py-1.5 text-right tabular-nums">{formatCurrency(row.amount, { decimals: true })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  )
}

function AuditHistoryTab({ product }: { product: Product }) {
  const { rows, loading, error } = useAsyncRows(async () => {
    const [audit, activity] = await Promise.all([
      dbApi.getAuditLogs().catch(() => []),
      dbApi.getActivityLogs().catch(() => []),
    ])
    const needle = [product.sku, product.name, product.id].map((v) => v.toLowerCase())
    const matches = (text: string) => needle.some((n) => n && text.toLowerCase().includes(n))
    const fromAudit = audit
      .filter((row) => matches(`${row.entity} ${row.changes} ${row.action}`))
      .map((row) => ({ id: `a-${row.id}`, date: row.timestamp, user: row.user, event: row.changes || row.action }))
    const fromActivity = activity
      .filter((row) => matches(`${row.entity} ${row.details ?? ''} ${row.action}`))
      .map((row) => ({ id: `c-${row.id}`, date: row.timestamp, user: row.user, event: row.details || row.action }))
    return [...fromAudit, ...fromActivity].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 50)
  }, [product.id, product.sku, product.name])

  return (
    <div>
      <HistoryState loading={loading} error={error} empty={!loading && !error && rows.length === 0} emptyText="No audit events reference this product." />
      {!loading && !error && rows.length > 0 ? (
        <table className="w-full text-left text-xs">
          <thead className="text-[10px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="py-1.5 font-medium">Date</th>
              <th className="py-1.5 font-medium">User</th>
              <th className="py-1.5 font-medium">Event</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t">
                <td className="py-1.5 whitespace-nowrap">{formatDateTime(row.date)}</td>
                <td className="py-1.5">{row.user}</td>
                <td className="py-1.5">{row.event}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  )
}
