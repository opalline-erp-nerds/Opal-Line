import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { FolderTree, Layers, Loader2, Lock, Pencil, Plus, Search, Tags } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Select } from '@/components/ui/select'
import { AppDialog } from '@/components/ui/app-dialog'
import { DialogFooter } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/components/ui/confirm'
import { useAuth } from '@/auth/auth-context'
import { dbApi } from '@/lib/api'
import { categoryCode } from '@/lib/productCodes'
import { cn } from '@/lib/utils'
import type { ProductCategory, ProductCollection } from '@/types'

type CategoryDialogState =
  | { mode: 'create' }
  | { mode: 'edit'; category: ProductCategory }
  | null

const PRICING_LABEL: Record<string, string> = {
  silver: 'Silver rate pricing',
  fixed: 'Fixed price',
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * Inventory → Collections & Categories.
 *
 * Manages the pricing collections and their categories only:
 *   • Silver Jewels keeps its silver-rate pricing and immutable name.
 *   • Other Products is the independent fixed-price group; its display name can
 *     be changed at any time, while its stable id never changes.
 *
 * Product prices, SKUs, sales and Shopify are untouched by everything here —
 * the page defines how the catalogue is grouped for the pricing work that
 * follows.
 */
export default function InventoryCollectionsPage() {
  const { hasPagePermission } = useAuth()
  const canCreate = hasPagePermission('/products/collections', 'create')
  const canEdit = hasPagePermission('/products/collections', 'edit')

  const [collections, setCollections] = useState<ProductCollection[]>([])
  const [categories, setCategories] = useState<ProductCategory[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(true)
  const [categoriesLoading, setCategoriesLoading] = useState(false)
  const [query, setQuery] = useState('')

  // Rename dialog (only non-system collections can be renamed).
  const [renameTarget, setRenameTarget] = useState<ProductCollection | null>(null)
  const [renameName, setRenameName] = useState('')
  const [savingRename, setSavingRename] = useState(false)

  // Create / edit category dialog.
  const [categoryDialog, setCategoryDialog] = useState<CategoryDialogState>(null)
  const [categoryForm, setCategoryForm] = useState({ name: '', prefix: '', collectionId: '' })
  const [prefixTouched, setPrefixTouched] = useState(false)
  const [savingCategory, setSavingCategory] = useState(false)
  const [categoryError, setCategoryError] = useState('')

  const loadCollections = useCallback(() => {
    setLoading(true)
    dbApi
      .getCollections()
      .then((rows) => {
        setCollections(rows)
        setSelectedId((current) => {
          if (current && rows.some((c) => c.id === current)) return current
          // The fixed-price collection is the one this page is primarily for.
          return rows.find((c) => c.pricingType === 'fixed')?.id ?? rows[0]?.id ?? ''
        })
      })
      .catch(() => toast.error('Could not load collections'))
      .finally(() => setLoading(false))
  }, [])

  const loadCategories = useCallback((collectionId: string) => {
    if (!collectionId) {
      setCategories([])
      return
    }
    setCategoriesLoading(true)
    dbApi
      .getProductCategories(collectionId)
      .then(setCategories)
      .catch(() => toast.error('Could not load categories'))
      .finally(() => setCategoriesLoading(false))
  }, [])

  useEffect(() => {
    queueMicrotask(loadCollections)
  }, [loadCollections])

  useEffect(() => {
    if (!selectedId) return
    queueMicrotask(() => loadCategories(selectedId))
  }, [selectedId, loadCategories])

  const selected = useMemo(
    () => collections.find((c) => c.id === selectedId) ?? null,
    [collections, selectedId],
  )

  // Every total comes from the database counts returned by the collections API.
  const totals = useMemo(
    () => ({
      collections: collections.length,
      categories: collections.reduce((sum, c) => sum + (c.categoryCount ?? 0), 0),
      products: collections.reduce((sum, c) => sum + (c.productCount ?? 0), 0),
    }),
    [collections],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return categories
    return categories.filter(
      (c) => c.name.toLowerCase().includes(q) || c.prefix.toLowerCase().includes(q),
    )
  }, [categories, query])

  const openRename = (collection: ProductCollection) => {
    setRenameTarget(collection)
    setRenameName(collection.name)
  }

  const submitRename = async () => {
    if (!renameTarget) return
    const name = renameName.trim()
    if (!name) {
      toast.error('Give the collection a name')
      return
    }
    setSavingRename(true)
    try {
      await dbApi.renameCollection(renameTarget.id, name)
      toast.success(`Collection renamed to “${name}” — its ID stays ${renameTarget.id}`)
      setRenameTarget(null)
      loadCollections()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not rename the collection')
    } finally {
      setSavingRename(false)
    }
  }

  const openCreateCategory = () => {
    if (!selectedId) {
      toast.error('Choose a collection first')
      return
    }
    setCategoryError('')
    setPrefixTouched(false)
    setCategoryForm({ name: '', prefix: '', collectionId: selectedId })
    setCategoryDialog({ mode: 'create' })
  }

  const openEditCategory = useCallback((category: ProductCategory) => {
    setCategoryError('')
    setPrefixTouched(true)
    setCategoryForm({ name: category.name, prefix: category.prefix, collectionId: category.collectionId })
    setCategoryDialog({ mode: 'edit', category })
  }, [])

  const setCategoryName = (value: string) => {
    setCategoryForm((f) => {
      // Suggest the prefix from the name until the user edits it by hand.
      const nextPrefix = prefixTouched ? f.prefix : value.trim() ? categoryCode(value) : ''
      return { ...f, name: value, prefix: nextPrefix }
    })
  }

  const submitCategory = async () => {
    const name = categoryForm.name.trim()
    const prefix = categoryForm.prefix.trim().toUpperCase()
    if (!name) {
      setCategoryError('Category name is required')
      return
    }
    if (!/^[A-Z]{2,5}$/.test(prefix)) {
      setCategoryError('SKU prefix must be 2–5 letters (A–Z), e.g. BAG')
      return
    }
    if (!categoryForm.collectionId) {
      setCategoryError('Choose the collection this category belongs to')
      return
    }
    setSavingCategory(true)
    setCategoryError('')
    try {
      if (categoryDialog?.mode === 'edit') {
        const res = await dbApi.updateProductCategory(categoryDialog.category.id, {
          name,
          prefix,
          collectionId: categoryForm.collectionId,
        })
        toast.success(
          res.productsUpdated > 0
            ? `Category updated — ${res.productsUpdated} product(s) relabelled`
            : 'Category updated',
        )
      } else {
        await dbApi.createProductCategory({ name, prefix, collectionId: categoryForm.collectionId })
        toast.success(`Category “${name}” created`)
      }
      setCategoryDialog(null)
      loadCollections()
      // Follow the category into its collection; reload in place when the
      // collection did not change (the effect only fires on a new id).
      if (categoryForm.collectionId !== selectedId) {
        setSelectedId(categoryForm.collectionId)
      } else {
        loadCategories(categoryForm.collectionId)
      }
    } catch (err) {
      setCategoryError(err instanceof Error ? err.message : 'Could not save the category')
    } finally {
      setSavingCategory(false)
    }
  }

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[1600px] flex-col gap-5 overflow-hidden px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        className="shrink-0"
        title="Collections & Categories"
        subtitle="Group the catalogue for pricing and manage its categories."
        actions={
          canCreate ? (
            <Button size="sm" onClick={openCreateCategory} disabled={!selectedId}>
              <Plus className="h-4 w-4" /> New category
            </Button>
          ) : null
        }
      />

      {/* Database counts across every collection */}
      <div className="grid shrink-0 gap-3 sm:grid-cols-3">
        <SummaryTile icon={<Layers className="h-4 w-4" />} label="Collections" value={totals.collections} hint="Pricing groups" />
        <SummaryTile icon={<FolderTree className="h-4 w-4" />} label="Categories" value={totals.categories} hint="Across all collections" />
        <SummaryTile icon={<Tags className="h-4 w-4" />} label="Products" value={totals.products} hint="Assigned to categories" />
      </div>

      <div className="grid min-h-0 min-w-0 flex-1 items-stretch gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
        {/* Collections */}
        <Card className="flex min-h-0 flex-col overflow-hidden">
          <CardContent className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
            <div className="shrink-0">
              <h2 className="text-sm font-semibold text-foreground">Collections</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">Choose a collection to see its categories.</p>
            </div>

            {loading ? (
              <div className="space-y-2">
                <Skeleton className="h-24 w-full rounded-lg" />
                <Skeleton className="h-24 w-full rounded-lg" />
              </div>
            ) : collections.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">
                No collections are configured. Restart the server so the collection foundation is seeded.
              </p>
            ) : (
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
                {collections.map((collection) => {
                  const active = collection.id === selectedId
                  const isFixed = collection.pricingType === 'fixed'
                  return (
                    <div
                      key={collection.id}
                      className={cn(
                        'rounded-xl border bg-card p-3.5 transition-colors',
                        active
                          ? 'border-2 border-[#1f6e5c] bg-white'
                          : 'border border-border hover:border-primary-200',
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setSelectedId(collection.id)}
                          aria-current={active ? 'true' : undefined}
                          className="min-w-0 flex-1 text-left text-foreground"
                        >
                          <span className="block truncate text-sm font-semibold text-foreground">{collection.name}</span>
                          <span className="mt-2 flex flex-wrap items-center gap-1.5">
                            <Badge
                              variant="brand"
                              dot
                              className={cn(
                                'text-xs',
                                isFixed && 'border-amber-300 bg-amber-100 text-amber-900 before:bg-amber-600',
                              )}
                            >
                              {PRICING_LABEL[collection.pricingType] ?? collection.pricingType}
                            </Badge>
                            {collection.isSystem ? (
                              <Badge variant="muted" className="gap-1 text-xs">
                                <Lock className="h-3 w-3" /> System
                              </Badge>
                            ) : null}
                          </span>
                          <span className="mt-2.5 block text-xs text-muted-foreground">
                            {plural(collection.categoryCount ?? 0, 'category', 'categories')} ·{' '}
                            {plural(collection.productCount ?? 0, 'product')}
                          </span>
                          <span className="mt-1 block truncate font-mono text-[11px] text-muted-foreground/80">
                            ID {collection.id}
                          </span>
                        </button>
                        {canEdit && !collection.isSystem ? (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => openRename(collection)}
                            aria-label={`Rename ${collection.name}`}
                            title={`Rename ${collection.name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Categories in the selected collection */}
        <Card className="flex min-h-0 flex-col overflow-hidden">
          <CardContent className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden p-4 sm:p-5">
            <div className="flex shrink-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-foreground">
                    {selected ? selected.name : 'Categories'}
                  </h2>
                  {selected ? (
                    <Badge variant={selected.pricingType === 'fixed' ? 'info' : 'brand'} dot className="text-xs">
                      {PRICING_LABEL[selected.pricingType] ?? selected.pricingType}
                    </Badge>
                  ) : null}
                </div>
                <p className="mt-1 text-sm text-muted-foreground">
                  {selected
                    ? `${plural(categories.length, 'category', 'categories')} · ${plural(selected.productCount ?? 0, 'product')} in this collection`
                    : 'Choose a collection to view its categories.'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  SKU prefixes are unique across every collection, for example BAG for Bags or RNG for Rings.
                </p>
              </div>
              <div className="relative w-full sm:w-72">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  placeholder="Search categories or prefixes..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="pl-9"
                  aria-label="Search categories"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {categoriesLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-14 w-full rounded-lg" />
                  <Skeleton className="h-14 w-full rounded-lg" />
                  <Skeleton className="h-14 w-full rounded-lg" />
                </div>
              ) : filtered.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
                  <FolderTree className="mx-auto h-8 w-8 text-muted-foreground/50" />
                  <p className="mt-2 text-sm font-medium text-foreground">
                    {query.trim() ? 'No categories match your search' : 'No categories in this collection yet'}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {query.trim()
                      ? 'Try a different name or prefix.'
                      : canCreate
                        ? 'Use New category to add the first one.'
                        : 'A user with add permission can create categories here.'}
                  </p>
                </div>
              ) : (
                <div
                  role="table"
                  aria-label="Categories"
                  className="divide-y divide-border overflow-hidden rounded-xl border border-border"
                >
                  {filtered.map((category) => (
                    <div
                      key={category.id}
                      role="row"
                      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-3 transition-colors hover:bg-muted/40 sm:flex-nowrap"
                    >
                      <div role="cell" className="flex min-w-0 flex-1 items-center gap-3">
                        <div
                          aria-hidden="true"
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-primary-700 dark:bg-primary-50/60 dark:text-primary-300"
                        >
                          <FolderTree className="h-4 w-4" />
                        </div>
                        <p className="truncate text-sm font-semibold text-foreground">{category.name}</p>
                      </div>
                      <div role="cell" className="inline-flex">
                        <Badge variant="outline" className="gap-1 font-mono text-xs">
                          <Tags aria-hidden="true" className="h-3 w-3" /> {category.prefix}
                        </Badge>
                      </div>
                      <div role="cell" className="inline-flex">
                        <Badge variant={category.productCount > 0 ? 'success' : 'muted'} className="text-xs">
                          {plural(category.productCount ?? 0, 'product')}
                        </Badge>
                      </div>
                      {canEdit ? (
                        <div role="cell" className="inline-flex">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openEditCategory(category)}
                            aria-label={`Edit ${category.name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" /> Edit
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <p className="flex shrink-0 items-start gap-2 text-xs text-muted-foreground">
              <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              Existing products keep their category labels, SKUs and prices. Renaming a category relabels the products that use it. It never changes a code or a price.
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Rename collection */}
      <AppDialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
        size="sm"
        isDirty={renameTarget !== null && renameName !== renameTarget.name}
        title="Rename collection"
        description="The display name changes. The collection's stable ID, and every category in it, stays the same."
        footer={
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameTarget(null)} disabled={savingRename}>
              Cancel
            </Button>
            <Button onClick={() => void submitRename()} disabled={savingRename || !renameName.trim()}>
              {savingRename ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save name
            </Button>
          </DialogFooter>
        }
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="collection-name">Display name</Label>
            <Input
              id="collection-name"
              value={renameName}
              onChange={(e) => setRenameName(e.target.value)}
              placeholder="e.g. Other Products"
              autoFocus
            />
          </div>
          {renameTarget ? (
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              Stable ID <span className="font-mono text-foreground">{renameTarget.id}</span> ·{' '}
              {PRICING_LABEL[renameTarget.pricingType] ?? renameTarget.pricingType}
            </p>
          ) : null}
        </div>
      </AppDialog>

      {/* Create / edit category */}
      <AppDialog
        open={categoryDialog !== null}
        onOpenChange={(open) => {
          if (!open) setCategoryDialog(null)
        }}
        size="md"
        title={categoryDialog?.mode === 'edit' ? 'Edit category' : 'New category'}
        description={
          categoryDialog?.mode === 'edit'
            ? 'Update the category, its SKU prefix or the collection it belongs to. Saved SKUs and prices are not touched.'
            : 'Add a category to a pricing collection. Its prefix becomes the SKU segment for new products.'
        }
        footer={
          <DialogFooter>
            <Button variant="outline" onClick={() => setCategoryDialog(null)} disabled={savingCategory}>
              Cancel
            </Button>
            <Button onClick={() => void submitCategory()} disabled={savingCategory}>
              {savingCategory ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {categoryDialog?.mode === 'edit' ? 'Save changes' : 'Create category'}
            </Button>
          </DialogFooter>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="category-name">Category name</Label>
            <Input
              id="category-name"
              value={categoryForm.name}
              onChange={(e) => setCategoryName(e.target.value)}
              placeholder="e.g. Bags"
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="category-prefix">SKU prefix</Label>
            <Input
              id="category-prefix"
              value={categoryForm.prefix}
              onChange={(e) => {
                setPrefixTouched(true)
                setCategoryForm((f) => ({ ...f, prefix: e.target.value.toUpperCase() }))
              }}
              placeholder="BAG"
              maxLength={5}
              className="font-mono uppercase"
            />
            <p className="text-xs text-muted-foreground">2–5 letters, unique across all collections.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="category-collection">Collection</Label>
            <Select
              id="category-collection"
              options={collections.map((c) => ({
                value: c.id,
                label: `${c.name} · ${PRICING_LABEL[c.pricingType] ?? c.pricingType}`,
              }))}
              value={categoryForm.collectionId}
              onValueChange={(value) => setCategoryForm((f) => ({ ...f, collectionId: value }))}
              placeholder="Choose a collection"
            />
          </div>
        </div>

        {categoryError ? (
          <p className="mt-3 rounded-md border border-red-200 bg-red-50/60 px-3 py-2 text-sm text-red-700 dark:border-red-500/30">
            {categoryError}
          </p>
        ) : null}
      </AppDialog>
    </div>
  )
}

function SummaryTile({ icon, label, value, hint }: { icon: ReactNode; label: string; value: number; hint: string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-primary-100 bg-card p-4 shadow-card dark:border-primary-900/40">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-primary-700 dark:bg-primary-50/60 dark:text-primary-300">
        {icon}
      </div>
      <div className="min-w-0">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
        <p className="text-xl font-bold leading-tight tabular-nums text-foreground">{value}</p>
        <p className="truncate text-xs text-muted-foreground">{hint}</p>
      </div>
    </div>
  )
}
