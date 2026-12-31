import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Tag, Search, AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Badge } from '@/components/ui/badge'
import { Select } from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/components/ui/confirm'
import { formatCurrency } from '@/lib/format'
import { dbApi, backupApi, shopifyApi } from '@/lib/api'
import { mergeShopifyProducts } from '@/lib/mergeShopifyProducts'
import {
  buildLabelSheet,
  computeGrid,
  configFromPreset,
  expandLabels,
  labelBrandText,
  labelDesignFor,
  MM_TO_PX,
  PAGE_SIZES,
  clamp,
  tagStem,
  type LabelConfig,
  type LabelProduct,
} from '@/lib/labelSheet'
import {
  FALLBACK_LABEL_PRESETS,
  validateReferenceLabelPresets,
  type LabelPreset,
} from '@/lib/labelPresets'
import {
  choosePrintMode,
  exportHtmlPdf,
  openHtmlPreview,
  printHtmlToPrinter,
} from '@/lib/printTemplate'
import type { Product } from '@/types'
import type { SyncProduct } from '@/types/shopify'

const CONFIG_STORAGE_KEY = 'opal-line.barcodeLabelConfig'

function loadConfig(): LabelConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LabelConfig>
      if (parsed && typeof parsed === 'object' && typeof parsed.widthMm === 'number') {
        const base = configFromPreset(parsed.presetKey ?? 'label-50x40')
        return { ...base, ...parsed, labelType: parsed.labelType ?? base.labelType }
      }
    }
  } catch {
    // fall through to defaults
  }
  return configFromPreset('label-50x40')
}

function toLabelProduct(p: Product): LabelProduct {
  return {
    id: p.id,
    name: p.name,
    sku: p.sku,
    barcode: p.barcode ?? undefined,
    price: p.sellingPrice ?? 0,
    weight: p.netWeight || undefined,
    purity: p.purity,
    category: p.category,
    collection: p.collection || undefined,
    huid: p.huid || undefined,
  }
}

interface NumberFieldProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  onChange: (value: number) => void
}

function NumberField({ label, value, min, max, step = 0.5, onChange }: NumberFieldProps) {
  return (
    <div>
      <label className="text-[11px] font-medium text-muted-foreground">{label}</label>
      <Input
        type="number"
        value={value}
        min={min}
        max={max}
        step={step}
        className="mt-1 h-8 text-sm"
        onChange={(e) => {
          const v = parseFloat(e.target.value)
          if (!Number.isNaN(v)) onChange(v)
        }}
        onBlur={(e) => {
          const v = parseFloat(e.target.value)
          onChange(Number.isNaN(v) ? min : clamp(v, min, max))
        }}
      />
    </div>
  )
}

function ContentCheck({
  label,
  checked,
  disabled,
  title,
  onCheckedChange,
}: {
  label: string
  checked: boolean
  disabled?: boolean
  title?: string
  onCheckedChange: (v: boolean) => void
}) {
  return (
    <label className={`flex items-center gap-2 text-xs text-foreground ${disabled ? 'opacity-50' : 'cursor-pointer'}`} title={title}>
      <input
        type="checkbox"
        className="h-3.5 w-3.5 accent-[var(--primary)]"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onCheckedChange(e.target.checked)}
      />
      {label}
    </label>
  )
}

export default function BarcodeLabelsPage() {
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [duplicates, setDuplicates] = useState<Set<string>>(new Set())
  const [printMode, setPrintMode] = useState<'sheet' | 'label'>('label')
  const [cfg, setCfg] = useState<LabelConfig>(loadConfig)
  const [presets, setPresets] = useState<LabelPreset[]>(FALLBACK_LABEL_PRESETS)
  const [generating, setGenerating] = useState(false)

  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('all')
  const [stockFilter, setStockFilter] = useState('all')

  const previewRef = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(1)
  const [fitScale, setFitScale] = useState(1)
  const [searchParams] = useSearchParams()

  useEffect(() => {
    let active = true
    Promise.all([
      Promise.all([
        dbApi.getProducts().catch((error: unknown) => {
          if (active) {
            const message = error instanceof Error ? error.message : 'Could not load products'
            toast.error(message)
          }
          return [] as Product[]
        }),
        shopifyApi.getProducts().then((r) => r.data).catch(() => [] as SyncProduct[]),
      ]).then(([local, shopify]) => {
        if (!active) return
        const data = mergeShopifyProducts(local, shopify)
        setProducts(data)
        const idsParam = (searchParams.get('ids') ?? '').split(',').map((x) => x.trim()).filter(Boolean)
        if (idsParam.length > 0) {
          const available = new Set(data.map((p) => p.id))
          setSelected(new Set(idsParam.filter((id) => available.has(id))))
        }
      }),
      dbApi.getProductDuplicates().then((r) => {
        if (active) setDuplicates(new Set(r.data.map((d) => d.sku.toLowerCase())))
      }).catch((error: unknown) => {
        if (active) toast.error(error instanceof Error ? error.message : 'Could not load duplicate SKU status')
      }),
      backupApi.getLabelPresets().then((list) => {
        if (!Array.isArray(list) || !validateReferenceLabelPresets(list, FALLBACK_LABEL_PRESETS)) {
          throw new Error('The server did not return complete geometry for all six reference templates')
        }
        if (active) {
          setPresets(list)
        }
      }).catch(() => {
        if (active) {
          setPresets(FALLBACK_LABEL_PRESETS)
        }
      }),
      dbApi.getSettings().then((s) => {
        if (active && s?.businessName) setCfg((prev) => ({ ...prev, companyName: prev.companyName || s.businessName }))
      }).catch((error: unknown) => {
        if (active) toast.error(error instanceof Error ? error.message : 'Could not load business name')
      }),
    ]).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [searchParams])

  useEffect(() => {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg))
  }, [cfg])

  const patch = useCallback((partial: Partial<LabelConfig>) => {
    setCfg((prev) => ({ ...prev, ...partial }))
  }, [])

  const patchSize = useCallback((partial: Partial<LabelConfig>) => {
    setCfg((prev) => ({ ...prev, ...partial, presetKey: 'custom' }))
  }, [])

  const applyPreset = useCallback((key: string) => {
    if (key === 'custom') {
      setCfg((prev) => ({ ...prev, presetKey: 'custom' }))
      return
    }
    const next = configFromPreset(key)
    setCfg((prev) => ({
      ...prev,
      presetKey: next.presetKey,
      widthMm: next.widthMm,
      heightMm: next.heightMm,
      marginMm: next.marginMm,
      gapMm: next.gapMm,
      labelType: next.labelType,
    }))
  }, [])

  const categories = useMemo(() => {
    const set = new Set<string>()
    for (const p of products) if (p.category) set.add(p.category)
    return [...set].sort()
  }, [products])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return products.filter((p) => {
      if (q && !(`${p.name} ${p.sku} ${p.barcode ?? ''}`.toLowerCase().includes(q))) return false
      if (category !== 'all' && p.category !== category) return false
      if (stockFilter === 'in' && !(p.stock > 0)) return false
      if (stockFilter === 'out' && p.stock !== 0) return false
      if (stockFilter === 'low' && !(p.stock > 0 && p.stock <= (p.reorderLevel || 0))) return false
      return true
    })
  }, [products, search, category, stockFilter])

  const labelProducts = useMemo(() => {
    const source = selected.size > 0 ? products.filter((p) => selected.has(p.id)) : filtered
    return source.map(toLabelProduct)
  }, [products, filtered, selected])

  const isTagLabel = cfg.labelType === 'tag'
  const grid = useMemo(() => computeGrid(cfg), [cfg])
  // Reference sizes render from the approved transcribed artwork, whose field
  // positions and type sizes are fixed — controls the artwork does not carry
  // are disabled rather than silently ignored.
  const designActive = useMemo(() => !isTagLabel && labelDesignFor(cfg.widthMm, cfg.heightMm) !== null, [cfg.widthMm, cfg.heightMm, isTagLabel])
  const expandedCount = useMemo(() => expandLabels(labelProducts, cfg).length, [labelProducts, cfg])

  // The preview frame is sized from the SAME derivation the sheet/printer
  // HTML uses (labelCellSize), so the iframe can never contradict the paper.
  const stem = tagStem(cfg)
  const previewWidthMm = stem ? stem.overallW : cfg.widthMm
  const previewHeightMm = stem ? stem.overallH : cfg.heightMm
  const previewPageCount = printMode === 'sheet'
    ? Math.max(1, Math.ceil(expandedCount / Math.max(1, grid.labelsPerPage)))
    : Math.max(1, expandedCount)
  const pageSize = printMode === 'sheet'
    ? {
        widthMm: PAGE_SIZES[cfg.page].widthMm,
        heightMm: PAGE_SIZES[cfg.page].heightMm * previewPageCount,
      }
    : {
        widthMm: previewWidthMm,
        heightMm: previewHeightMm * previewPageCount,
      }
  const hasPreview = labelProducts.length > 0

  useEffect(() => {
    const el = previewRef.current
    if (!el || !hasPreview) return
    const update = () => {
      const availableW = el.clientWidth - 32
      const naturalW = pageSize.widthMm * MM_TO_PX
      // Fit the label width so every selected product stays readable; the
      // pane scrolls for the rest instead of shrinking ten labels into one view.
      setFitScale(clamp(availableW / naturalW, 0.1, 4))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [pageSize.widthMm, hasPreview, loading])

  const previewHtml = useMemo(() => {
    if (!hasPreview) return ''
    return buildLabelSheet(labelProducts, cfg, {
      mode: 'preview',
      paper: printMode,
      maxLabels: Math.max(expandedCount, 1),
    }).html
  }, [hasPreview, labelProducts, cfg, printMode, expandedCount])

  const scale = fitScale * zoom
  const pageWidthPx = pageSize.widthMm * MM_TO_PX
  const pageHeightPx = pageSize.heightMm * MM_TO_PX
  const scaledWidth = pageWidthPx * scale
  const scaledHeight = pageHeightPx * scale

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectShown = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const product of filtered) next.add(product.id)
      return next
    })
  }

  const clearSelection = () => setSelected(new Set())

  const openFullPreview = () => {
    if (expandedCount === 0) {
      toast.info('No labels to preview')
      return
    }
    const { html } = buildLabelSheet(labelProducts, cfg, { mode: 'preview', paper: printMode })
    void openHtmlPreview(html, 'Product Labels Preview')
  }

  const testPrint = () => {
    if (expandedCount === 0) {
      toast.info('No labels to print')
      return
    }
    const { html } = buildLabelSheet(labelProducts, cfg, { mode: 'print', paper: printMode })
    void openHtmlPreview(html, 'Test Print')
  }

  const downloadPdf = () => {
    if (expandedCount === 0) {
      toast.info('No labels to download')
      return
    }
    const { html } = buildLabelSheet(labelProducts, cfg, { mode: 'print', paper: printMode })
    void exportHtmlPdf(html, 'product-labels').then((res) => {
      if (!res.ok && !res.cancelled) toast.error(res.error || 'PDF export failed')
      else if (res.ok) toast.success('Labels saved as PDF')
    })
  }

  // Raw ZPL for a Zebra printer (or a ZPL print server): the printer's own
  // language, generated from the same template the preview shows. Impact and
  // sheet printers keep using Print above — the two workflows deliberately do
  // not share a path. The geometry comes from a saved template, so a custom
  // size has no ZPL equivalent and is refused instead of silently printing on
  // the wrong stock.
  const downloadZpl = () => {
    if (expandedCount === 0) {
      toast.info('No labels to export')
      return
    }
    if (cfg.presetKey === 'custom') {
      toast.error('ZPL is generated from a saved label template — pick a template size first')
      return
    }
    const ids = selected.size > 0 ? [...selected] : filtered.map((p) => p.id)
    void backupApi
      .downloadLabelsZpl(ids, {
        preset: cfg.presetKey,
        copies: cfg.copies,
        showPrice: cfg.showPrice,
        showWeight: cfg.showWeight,
        showQR: cfg.showQr,
        showBrand: cfg.showCompany,
        showName: cfg.showName,
        showSku: cfg.showSku,
        showCategory: cfg.showCategory,
        fontScale: cfg.fontScale,
        ...(cfg.showCompany ? { brandName: labelBrandText(cfg) } : {}),
      })
      .then(() => toast.success('ZPL file saved'))
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : 'ZPL export failed'))
  }

  const printLabels = () => {
    if (expandedCount === 0) {
      toast.info('No labels to print')
      return
    }
    if (grid.overflow) {
      toast.error('Label size does not fit the page ... reduce size or margins')
      return
    }
    setGenerating(true)
    const pick = choosePrintMode()
    const sheet = buildLabelSheet(labelProducts, cfg, { mode: 'print', paper: printMode })
    void (async () => {
      try {
        const mode = await pick
        if (mode === 'cancel') return
        if (mode === 'pdf') {
          const res = await exportHtmlPdf(sheet.html, 'product-labels')
          if (!res.ok && !res.cancelled) toast.error(res.error || 'PDF export failed')
          else if (res.ok) toast.success('Labels saved as PDF')
          return
        }
        await printHtmlToPrinter(sheet.html, 'Product Labels', mode)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Printing failed')
      } finally {
        setGenerating(false)
      }
    })()
  }

  const setPrinterMode = (mode: 'thermal' | 'jewellery' | 'sheet') => {
    if (mode === 'thermal') {
      setPrintMode('label')
      patch({ labelType: 'label' })
    } else if (mode === 'jewellery') {
      setPrintMode('label')
      patch({ labelType: 'tag' })
    } else {
      setPrintMode('sheet')
    }
  }

  const activePrinterMode =
    printMode === 'sheet' ? 'sheet' : cfg.labelType === 'tag' ? 'jewellery' : 'thermal'

  if (loading) {
    return (
      <div className="flex h-full flex-col gap-3 p-2">
        <Skeleton className="h-10 w-48" />
        <div className="grid flex-1 grid-cols-3 gap-3">
          <Skeleton className="h-full" />
          <Skeleton className="h-full" />
          <Skeleton className="h-full" />
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-3 overflow-hidden px-2 py-2">
      <PageHeader title="QR Labels" className="shrink-0 space-y-2" />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(240px,280px)_minmax(0,1fr)_minmax(270px,310px)]">
        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/80 bg-card shadow-sm">
          <div className="space-y-2 border-b border-border/70 p-3">
            <h2 className="text-sm font-semibold text-foreground">1. Choose products</h2>
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name or SKU"
                className="h-8 pl-8 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Category</label>
                <Select
                  options={[
                    { value: 'all', label: 'All categories' },
                    ...categories.map((c) => ({ value: c, label: c })),
                  ]}
                  value={category}
                  onValueChange={setCategory}
                  className="mt-1 h-8 text-sm"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Stock</label>
                <Select
                  options={[
                    { value: 'all', label: 'Any stock' },
                    { value: 'in', label: 'In stock' },
                    { value: 'low', label: 'Low stock' },
                    { value: 'out', label: 'Out of stock' },
                  ]}
                  value={stockFilter}
                  onValueChange={setStockFilter}
                  className="mt-1 h-8 text-sm"
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={selectShown}>
                Select shown
              </Button>
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={clearSelection}>
                Clear
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {filtered.length} shown · {selected.size} selected
            </p>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {filtered.length === 0 ? (
              <div className="px-3 py-10 text-center text-sm text-muted-foreground">No products found.</div>
            ) : (
              <div className="divide-y divide-border/70">
                {filtered.map((product) => {
                  const isSelected = selected.has(product.id)
                  const meta = [
                    product.sku,
                    product.netWeight ? `${product.netWeight} g` : null,
                    product.stock !== undefined ? `${product.stock} pcs` : null,
                  ].filter(Boolean).join(' · ')
                  return (
                    <label
                      key={product.id}
                      className={`flex cursor-pointer items-start gap-2.5 px-3 py-2 transition-colors hover:bg-muted/40 ${
                        isSelected ? 'bg-primary-50/70 dark:bg-primary-500/15' : ''
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--primary)]"
                        checked={isSelected}
                        onChange={() => toggleSelect(product.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">{product.name}</p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {meta}
                          {product.sku && duplicates.has(product.sku.toLowerCase()) && (
                            <Badge variant="warning" className="ml-1.5 text-[10px]">
                              Dup SKU
                            </Badge>
                          )}
                        </p>
                      </div>
                      <p className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                        {formatCurrency(product.sellingPrice ?? 0, { decimals: true })}
                      </p>
                    </label>
                  )
                })}
              </div>
            )}
          </div>
        </section>

        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/80 bg-card shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5">
            <h2 className="text-sm font-semibold text-foreground">2. Preview</h2>
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                { key: 'thermal', label: 'Thermal label' },
                { key: 'jewellery', label: 'Jewellery tag' },
                { key: 'sheet', label: 'A4 sheet' },
              ] as const).map((mode) => {
                const active = activePrinterMode === mode.key
                return (
                  <button
                    key={mode.key}
                    type="button"
                    onClick={() => setPrinterMode(mode.key)}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-border bg-card text-foreground hover:bg-muted/50'
                    }`}
                  >
                    {mode.label}
                  </button>
                )
              })}
            </div>
          </div>
          <div
            ref={previewRef}
            className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[#eef1f0] p-4 dark:bg-muted/30"
          >
            {hasPreview ? (
              <div
                className="bg-white shadow-sm"
                style={{
                  width: scaledWidth,
                  height: scaledHeight,
                }}
              >
                <iframe
                  title="Label preview"
                  key={previewHtml}
                  srcDoc={previewHtml}
                  scrolling="no"
                  style={{
                    width: pageWidthPx,
                    height: pageHeightPx,
                    transform: `scale(${scale})`,
                    transformOrigin: 'top left',
                    border: 'none',
                    background: 'transparent',
                    display: 'block',
                  }}
                />
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <Tag className="h-8 w-8 opacity-40" />
                <p>No products match the current filters.</p>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-1.5 border-t border-border/70 px-3 py-2">
            <span className="min-w-10 text-center text-xs text-muted-foreground">
              {expandedCount > 0 ? `${expandedCount} label${expandedCount === 1 ? '' : 's'}` : '0 labels'}
            </span>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setZoom((z) => clamp(z - 0.15, 0.3, 3))}>
              Zoom −
            </Button>
            <span className="min-w-10 text-center text-xs text-muted-foreground">{Math.round(scale * 100)}%</span>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setZoom((z) => clamp(z + 0.15, 0.3, 3))}>
              Zoom +
            </Button>
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={openFullPreview}>
              Full screen
            </Button>
          </div>
        </section>

        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/80 bg-card shadow-sm">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
            <h2 className="text-sm font-semibold text-foreground">3. Label settings</h2>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Preset</label>
                <Select
                  className="mt-1 h-8 text-sm"
                  options={(presets.length ? presets : FALLBACK_LABEL_PRESETS).map((p) => ({ value: p.key, label: p.label }))}
                  value={cfg.presetKey}
                  onValueChange={applyPreset}
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Label type</label>
                <Select
                  className="mt-1 h-8 text-sm"
                  options={[
                    { value: 'label', label: 'Normal label' },
                    { value: 'tag', label: 'Jewellery tag' },
                  ]}
                  value={cfg.labelType}
                  onValueChange={(v) => patch({ labelType: v as 'label' | 'tag' })}
                />
              </div>
              <NumberField label="Width (mm)" value={cfg.widthMm} min={10} max={120} onChange={(v) => patchSize({ widthMm: v })} />
              <NumberField label="Height (mm)" value={cfg.heightMm} min={6} max={120} onChange={(v) => patchSize({ heightMm: v })} />
              <NumberField label="Page margin (mm)" value={cfg.marginMm} min={0} max={40} onChange={(v) => patchSize({ marginMm: v })} />
              <NumberField label="Gap (mm)" value={cfg.gapMm} min={0} max={20} onChange={(v) => patchSize({ gapMm: v })} />
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Paper</label>
                <Select
                  className="mt-1 h-8 text-sm"
                  options={Object.entries(PAGE_SIZES).map(([key, v]) => ({ value: key, label: v.label }))}
                  value={cfg.page}
                  onValueChange={(v) => patchSize({ page: v as LabelConfig['page'] })}
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Copies / product</label>
                <Input
                  type="number"
                  className="mt-1 h-8 text-sm"
                  min={1}
                  max={99}
                  value={cfg.copies}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10)
                    if (!Number.isNaN(v)) patch({ copies: clamp(v, 1, 99) })
                  }}
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-medium text-muted-foreground">Text size</label>
                <span className="text-[11px] text-muted-foreground">{Math.round(cfg.fontScale * 100)}%</span>
              </div>
              <input
                type="range"
                min={0.7}
                max={1.5}
                step={0.05}
                value={cfg.fontScale}
                onChange={(e) => patch({ fontScale: parseFloat(e.target.value) })}
                className="mt-2 w-full accent-[var(--primary)]"
              />
            </div>

            <p className="text-[11px] text-muted-foreground">
              Grid {grid.columns} × {grid.rows} · {grid.labelsPerPage} label / page · {cfg.widthMm} × {cfg.heightMm} mm
              {isTagLabel ? ` · Overall ${previewWidthMm} × ${previewHeightMm} mm` : ''}
            </p>

            {grid.overflow && (
              <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Label + margins exceed the page. Reduce size or margins.
              </div>
            )}

            <div className="space-y-2 border-t border-border/70 pt-3">
              <h3 className="text-sm font-semibold text-foreground">Label content</h3>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                <ContentCheck label="Product name" checked={cfg.showName} onCheckedChange={(v) => patch({ showName: v })} />
                <ContentCheck label="SKU" checked={cfg.showSku} onCheckedChange={(v) => patch({ showSku: v })} />
                <ContentCheck label="Price" checked={cfg.showPrice} onCheckedChange={(v) => patch({ showPrice: v })} />
                <ContentCheck label="Net weight" checked={cfg.showWeight} onCheckedChange={(v) => patch({ showWeight: v })} />
                <ContentCheck
                  label="HUID"
                  checked={cfg.showHuid}
                  disabled={designActive}
                  title={designActive ? 'The approved reference templates have no HUID field' : undefined}
                  onCheckedChange={(v) => patch({ showHuid: v })}
                />
                <ContentCheck label="Category" checked={cfg.showCategory} onCheckedChange={(v) => patch({ showCategory: v })} />
                <ContentCheck label="QR code (SKU)" checked={cfg.showQr} onCheckedChange={(v) => patch({ showQr: v })} />
                <ContentCheck
                  label="Border"
                  checked={cfg.showBorder}
                  disabled={designActive}
                  title={designActive ? 'Reference labels print without borders' : undefined}
                  onCheckedChange={(v) => patch({ showBorder: v })}
                />
                <ContentCheck label="Company name" checked={cfg.showCompany} onCheckedChange={(v) => patch({ showCompany: v })} />
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Company name text</label>
                <Input
                  value={cfg.companyName}
                  onChange={(e) => patch({ companyName: e.target.value })}
                  placeholder="Company name"
                  className="mt-1 h-8 text-sm"
                />
              </div>
              {designActive && (
                <p className="text-[11px] text-muted-foreground">
                  Reference template active. Field positions come from the approved layout. The content ticks decide which fields print.
                </p>
              )}
            </div>
          </div>
        </section>
      </div>

      <div className="flex shrink-0 flex-col gap-2 rounded-xl border border-border/80 bg-card px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          <span className="font-medium text-foreground">{labelProducts.length}</span> product
          {labelProducts.length === 1 ? '' : 's'} ·{' '}
          <span className="font-medium text-foreground">{cfg.copies}</span> cop
          {cfg.copies === 1 ? 'y' : 'ies'} each ·{' '}
          <span className="font-medium text-foreground">{expandedCount}</span> label
          {expandedCount === 1 ? '' : 's'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={openFullPreview}>
            Preview
          </Button>
          <Button variant="outline" size="sm" onClick={testPrint}>
            Test print
          </Button>
          <Button variant="outline" size="sm" onClick={downloadPdf}>
            Export PDF
          </Button>
          <Button variant="outline" size="sm" onClick={downloadZpl}>
            Download ZPL
          </Button>
          <Button size="sm" onClick={printLabels} disabled={generating}>
            {generating ? 'Preparing...' : `Print Selected (${expandedCount})`}
          </Button>
        </div>
      </div>
    </div>
  )
}
