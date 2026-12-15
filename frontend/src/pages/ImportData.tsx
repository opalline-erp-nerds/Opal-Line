import { useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, FileSpreadsheet, FileUp, Loader2, Upload, UserPlus } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useAuth } from '@/auth/auth-context'
import { dbApi, backupApi } from '@/lib/api'
import { parseCsv } from '@/lib/csv'

type ImportKind = 'products' | 'customers'
type ImportResult = { created?: number; imported?: number; updated: number; errors: string[] }
type Result = { ok: boolean; lines: string[] }

const configs: Record<ImportKind, {
  title: string
  description: string
  noun: string
  importRows: (rows: Record<string, string>[]) => Promise<ImportResult>
}> = {
  products: {
    title: 'Bulk Import Products (CSV)',
    description: 'Headers are auto-mapped: name, sku, category, purity, net weight, making charge, price, stock, huid. Existing SKUs are updated, new ones created.',
    noun: 'product',
    importRows: (rows) => dbApi.bulkImportProducts(rows),
  },
  customers: {
    title: 'Bulk Import Customers (CSV)',
    description: 'Columns: name, email, phone, city, province, etc. Existing customers are matched by email or phone and updated.',
    noun: 'customer',
    importRows: (rows) => backupApi.importCustomersCSV(rows),
  },
}

export default function ImportDataPage() {
  const { hasPermission } = useAuth()
  // Product import lives with the catalogue; inventory edit is accepted too so a
  // role saved before the split keeps its access.
  const canImportProducts = hasPermission('products', 'edit') || hasPermission('inventory', 'edit')
  const canImportCustomers = hasPermission('system', 'edit')

  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title="Import Data"
        subtitle="Bulk import products and customers from CSV files"
        icon={<FileUp className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />}
        iconTileClassName="bg-primary text-primary-foreground ring-primary dark:bg-primary dark:text-primary-foreground dark:ring-primary"
      />
      {!canImportProducts && !canImportCustomers ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          Ask an administrator for inventory or system edit access to import data.
        </Card>
      ) : (
        <Tabs defaultValue={canImportProducts ? 'products' : 'customers'}>
          <TabsList>
            {canImportProducts && <TabsTrigger value="products"><FileSpreadsheet className="h-4 w-4" /> Products</TabsTrigger>}
            {canImportCustomers && <TabsTrigger value="customers"><UserPlus className="h-4 w-4" /> Customers</TabsTrigger>}
          </TabsList>
          {canImportProducts && <TabsContent value="products"><ImportTab kind="products" /></TabsContent>}
          {canImportCustomers && <TabsContent value="customers"><ImportTab kind="customers" /></TabsContent>}
        </Tabs>
      )}
    </div>
  )
}

function ImportTab({ kind }: { kind: ImportKind }) {
  const config = configs[kind]
  const fileInput = useRef<HTMLInputElement>(null)
  const inFlight = useRef(false)
  const [csvText, setCsvText] = useState('')
  const [headers, setHeaders] = useState<string[]>([])
  const [preview, setPreview] = useState<Record<string, string>[]>([])
  const [rowCount, setRowCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Result | null>(null)

  const handleFile = async (file: File) => {
    try {
      const text = await file.text()
      const parsed = parseCsv(text)
      setCsvText(text)
      setHeaders(parsed.headers)
      setPreview(parsed.rows.slice(0, 5))
      setRowCount(parsed.rows.length)
      setError(parsed.rows.length === 0 ? 'No data rows found — include a header row and at least one record.' : '')
      setResult(null)
    } catch (err) {
      setCsvText('')
      setHeaders([])
      setPreview([])
      setRowCount(0)
      setError(err instanceof Error ? err.message : 'Could not read this file')
      setResult(null)
    }
  }

  const runImport = async () => {
    if (inFlight.current) return
    const rows = parseCsv(csvText).rows
    if (rows.length === 0) {
      setError('No CSV rows found — include a header row and at least one record.')
      return
    }
    inFlight.current = true
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const response = await config.importRows(rows)
      const added = response.created ?? response.imported ?? 0
      const lines = [`Imported ${added} new ${config.noun}${added === 1 ? '' : 's'}, updated ${response.updated}.`]
      for (const issue of response.errors.slice(0, 10)) lines.push(`Issue: ${issue}`)
      if (response.errors.length > 10) lines.push(`… and ${response.errors.length - 10} more issues`)
      setResult({ ok: response.errors.length === 0, lines })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">{config.title}</CardTitle>
        <CardDescription>{config.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <input
          ref={fileInput}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          onChange={(event) => { const file = event.target.files?.[0]; if (file) void handleFile(file) }}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
            <Upload className="h-3.5 w-3.5" /> Choose CSV File
          </Button>
          {headers.map((header) => (
            <Badge key={header} variant="outline" className="text-[10px]">{header}</Badge>
          ))}
        </div>

        {error ? (
          <div className="flex items-start gap-2 rounded-md border border-red-300 bg-red-50/60 p-3 text-xs text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
          </div>
        ) : null}

        {preview.length > 0 ? (
          <div className="rounded-md border overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>{headers.map((header) => <TableHead key={header} className="whitespace-nowrap text-[11px]">{header}</TableHead>)}</TableRow>
              </TableHeader>
              <TableBody>
                {preview.map((row, index) => (
                  <TableRow key={index}>
                    {headers.map((header) => <TableCell key={header} className="whitespace-nowrap text-xs">{row[header] || '—'}</TableCell>)}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className="border-t px-3 py-2 text-[11px] text-muted-foreground">Showing first 5 rows of {rowCount} total</p>
          </div>
        ) : !error ? (
          <p className="rounded-md border border-dashed p-6 text-center text-xs text-muted-foreground">Choose a CSV file to preview its rows.</p>
        ) : null}

        {result ? (
          <div className={`space-y-1 rounded-md border p-3 text-xs ${result.ok ? 'border-emerald-500/30 bg-emerald-500/10' : 'border-amber-500/30 bg-amber-500/10'}`}>
            {result.lines.map((line, index) => (
              <p key={index} className="flex items-start gap-1.5">
                {result.ok ? <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" /> : <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500 dark:text-amber-400" />}
                <span>{line}</span>
              </p>
            ))}
          </div>
        ) : null}

        <Button size="sm" onClick={runImport} disabled={busy || rowCount === 0}>
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Import {rowCount} {config.noun}{rowCount === 1 ? '' : 's'}
        </Button>
      </CardContent>
    </Card>
  )
}
