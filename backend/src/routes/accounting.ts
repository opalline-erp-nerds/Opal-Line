import { Router, type Request, type Response } from 'express'
import { and, desc, eq, gte, inArray, isNotNull, lte, sql, type SQL } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { db, schema } from '../db/client'
import { accounts, journalEntries, journalEntryLines, salesInvoices } from '../db/schema'
import { requireAuth } from '../sessions'
import { requirePermission } from '../rbac'
import { logger } from '../logger'
import { routeParam } from '../lib/routeParams'
import { normalizeReportDate } from '../lib/reportDate'
import { ensureDefaultAccounts, postJournalEntry, toIsoDate } from '../accounting/journal'
import { postSalesInvoiceJournal } from '../accounting/postings'
import {
  accountingDashboardReport,
  balanceSheetReport,
  bankBalanceReport,
  payablesReport,
  profitAndLossReport,
  trialBalanceReport,
} from '../accounting/reports'
import { reconcileAccountingJournals } from '../accounting/recovery'
import { receivableSummary } from '../outstanding'

const router = Router()
const round2 = (value: number) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100

// Report classification depends on the type, so an unknown one would drop an
// account out of every statement while still appearing in the trial balance.
const ACCOUNT_TYPES = new Set(['asset', 'liability', 'equity', 'revenue', 'expense'])

// Automated postings own these reference types. A manual entry reusing one
// could add a second "invoice" journal beside the real one (manual entries are
// inserts, not upserts) and double the revenue in every report.
const RESERVED_REFERENCE_TYPES = new Set([
  'invoice', 'invoice-cogs', 'payment', 'payment-refund', 'refund',
  'sales-return', 'sales-return-cogs', 'purchase-invoice', 'purchase-return',
  'supplier-payment', 'expense',
])

const entrySource = (entry: { source?: string | null; reference?: string | null; referenceType?: string | null; isAuto?: boolean | null }) => {
  const stored = String(entry.source ?? '').toLowerCase()
  if (stored === 'shopify' || stored === 'erp' || stored === 'manual' || stored === 'system') return stored
  return String(entry.reference ?? '').startsWith('#') || String(entry.referenceType ?? '').includes('shopify')
    ? 'shopify'
    : entry.isAuto ? 'erp' : 'manual'
}

const entrySourceSql = () => sql<string>`case
  when lower(coalesce(${journalEntries.source}, '')) in ('shopify', 'erp', 'manual', 'system') then lower(coalesce(${journalEntries.source}, ''))
  when coalesce(${journalEntries.reference}, '') like '#%' or lower(coalesce(${journalEntries.referenceType}, '')) like '%shopify%' then 'shopify'
  when ${journalEntries.isAuto} then 'erp'
  else 'manual'
end`

const sourceCondition = (source?: string) => {
  if (!source || source === 'all') return undefined
  return sql`${entrySourceSql()} = ${source}`
}

const dateConditions = (column: any, dateFrom?: string, dateTo?: string) => {
  const conditions = []
  // Clamp impossible month-end dates ("2026-11-31") to the real last day —
  // Postgres rejects them with 22008, which would fail the whole request.
  const from = normalizeReportDate(dateFrom)
  const to = normalizeReportDate(dateTo)
  if (from) conditions.push(gte(column, from))
  if (to) conditions.push(lte(column, to))
  return conditions.length > 0 ? and(...conditions) : undefined
}

router.get('/', requireAuth, requirePermission('accounts', 'view'), async (_req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    await ensureDefaultAccounts()
    res.json(await db.select().from(accounts).orderBy(accounts.code))
  } catch (err) {
    logger.error({ err }, 'Failed to list accounts')
    res.status(500).json({ error: 'Failed to fetch accounts' })
  }
})

router.post('/', requireAuth, requirePermission('accounts', 'edit'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { code, name, type, subType, parentId, isGroup, openingBalance, currency, branchId } = req.body ?? {}
    if (!code || !name || !type) {
      res.status(400).json({ error: 'code, name, and type are required' }); return
    }
    if (!ACCOUNT_TYPES.has(String(type))) {
      res.status(400).json({ error: `type must be one of: ${[...ACCOUNT_TYPES].join(', ')}` }); return
    }
    const trimmedCode = String(code).trim()
    const [duplicate] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.code, trimmedCode)).limit(1)
    if (duplicate) {
      res.status(409).json({ error: `Account code ${trimmedCode} already exists` }); return
    }
    const id = `ACC-${randomBytes(6).toString('hex')}`
    const [row] = await db.insert(accounts).values({
      id,
      code: trimmedCode,
      name: String(name).trim(),
      type: String(type),
      subType: subType ? String(subType) : null,
      parentId: parentId ? String(parentId) : null,
      isGroup: Boolean(isGroup),
      openingBalance: Number(openingBalance) || 0,
      currentBalance: Number(openingBalance) || 0,
      currency: currency ? String(currency) : 'INR',
      branchId: branchId ? String(branchId) : null,
      isActive: true,
      createdAt: new Date().toISOString(),
    }).returning()
    res.status(201).json(row)
  } catch (err) {
    logger.error({ err }, 'Failed to create account')
    const message = err instanceof Error ? err.message : ''
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : ''
    if (/unique|duplicate key/i.test(`${message} ${cause}`)) {
      res.status(409).json({ error: 'That account code already exists' }); return
    }
    res.status(500).json({ error: 'Failed to create account' })
  }
})

router.patch('/:id', requireAuth, requirePermission('accounts', 'edit'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const accountId = routeParam(req.params.id)
    const updates: Record<string, unknown> = {}
    const { name, type, subType, parentId, isGroup, isActive, branchId } = req.body ?? {}
    if (name !== undefined) updates.name = String(name).trim()
    if (type !== undefined) {
      if (!ACCOUNT_TYPES.has(String(type))) {
        res.status(400).json({ error: `type must be one of: ${[...ACCOUNT_TYPES].join(', ')}` }); return
      }
      const [posted] = await db
        .select({ id: journalEntryLines.id })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.accountId, accountId))
        .limit(1)
      if (posted) {
        res.status(400).json({ error: 'Cannot change the type of an account that has posted journal entries — reclassify it with a journal entry instead' })
        return
      }
      updates.type = String(type)
    }
    if (subType !== undefined) updates.subType = String(subType)
    if (parentId !== undefined) updates.parentId = String(parentId)
    if (isGroup !== undefined) updates.isGroup = Boolean(isGroup)
    if (isActive !== undefined) updates.isActive = Boolean(isActive)
    if (branchId !== undefined) updates.branchId = String(branchId)
    if (Object.keys(updates).length === 0) {
      res.status(400).json({ error: 'No fields to update' }); return
    }
    const [row] = await db.update(accounts).set(updates).where(eq(accounts.id, accountId)).returning()
    if (!row) { res.status(404).json({ error: 'Account not found' }); return }
    res.json(row)
  } catch (err) {
    logger.error({ err }, 'Failed to update account')
    res.status(500).json({ error: 'Failed to update account' })
  }
})

router.get('/journal-entries', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo, referenceType, source } = req.query as Record<string, string | undefined>
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 1000)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const conditions: SQL[] = []
    const dateFilter = dateConditions(journalEntries.date, dateFrom, dateTo)
    const sourceFilter = sourceCondition(source)
    if (dateFilter) conditions.push(dateFilter)
    if (sourceFilter) conditions.push(sourceFilter)
    if (referenceType) conditions.push(eq(journalEntries.referenceType, referenceType))
    const rows = await db
      .select()
      .from(journalEntries)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(journalEntries.date), desc(journalEntries.id))
      .limit(limit)
      .offset(offset)
    res.json(rows)
  } catch (err) {
    logger.error({ err }, 'Failed to list journal entries')
    res.status(500).json({ error: 'Failed to fetch journal entries' })
  }
})

router.post('/journal-entries', requireAuth, requirePermission('accounts', 'edit'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { date, description, reference, referenceType, referenceId, lines } = req.body ?? {}
    if (!date || !Array.isArray(lines) || lines.length < 2) {
      res.status(400).json({ error: 'date and at least 2 lines are required' }); return
    }
    if (referenceType && RESERVED_REFERENCE_TYPES.has(String(referenceType).toLowerCase())) {
      res.status(400).json({ error: `referenceType '${referenceType}' is reserved for automatic postings` }); return
    }
    const result = await postJournalEntry({
      date: toIsoDate(date),
      description: description ? String(description) : null,
      reference: reference ? String(reference) : null,
      referenceType: referenceType ? String(referenceType) : 'manual',
      referenceId: referenceId ? String(referenceId) : `manual-${randomBytes(6).toString('hex')}`,
      source: 'manual',
      createdBy: req.userId ?? null,
      isAuto: false,
      lines: lines.map((line: any) => ({
        accountCode: line.accountCode,
        accountId: line.accountId,
        debit: Number(line.debit) || 0,
        credit: Number(line.credit) || 0,
        description: line.description ? String(line.description) : undefined,
      })),
    })
    res.status(result.created ? 201 : 200).json(result)
  } catch (err) {
    logger.error({ err }, 'Failed to create journal entry')
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create journal entry' })
  }
})

router.get('/trial-balance', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo } = req.query as Record<string, string | undefined>
    res.json(await trialBalanceReport({ dateFrom, dateTo }))
  } catch (err) {
    logger.error({ err }, 'Failed to generate trial balance')
    res.status(500).json({ error: 'Failed to generate trial balance' })
  }
})

router.get('/profit-and-loss', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo } = req.query as Record<string, string | undefined>
    res.json(await profitAndLossReport({ dateFrom, dateTo }))
  } catch (err) {
    logger.error({ err }, 'Failed to generate P&L')
    res.status(500).json({ error: 'Failed to generate profit and loss statement' })
  }
})

router.get('/balance-sheet', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo } = req.query as Record<string, string | undefined>
    res.json(await balanceSheetReport({ dateFrom, dateTo }))
  } catch (err) {
    logger.error({ err }, 'Failed to generate balance sheet')
    res.status(500).json({ error: 'Failed to generate balance sheet' })
  }
})

router.post('/journal-entries/post/:id', requireAuth, requirePermission('accounts', 'edit'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const invoiceId = routeParam(req.params.id)
    const [invoice] = await db.select().from(salesInvoices).where(eq(salesInvoices.id, invoiceId)).limit(1)
    if (!invoice) { res.status(404).json({ error: 'Invoice not found' }); return }
    const result = await postSalesInvoiceJournal(invoiceId, req.userId ?? null)
    res.status(result?.created ? 201 : 200).json(result ?? { created: false })
  } catch (err) {
    logger.error({ err }, 'Failed to post invoice to journal')
    res.status(500).json({ error: 'Failed to post invoice to journal' })
  }
})

router.get('/ledger', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo, source, search, accountId } = req.query as Record<string, string | undefined>
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 1000)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const conditions: SQL[] = []
    const dateFilter = dateConditions(journalEntries.date, dateFrom, dateTo)
    const sourceFilter = sourceCondition(source)
    if (dateFilter) conditions.push(dateFilter)
    if (sourceFilter) conditions.push(sourceFilter)
    if (accountId) {
      conditions.push(sql`exists (
        select 1 from ${journalEntryLines}
        where ${eq(journalEntryLines.journalEntryId, journalEntries.id)}
          and ${eq(journalEntryLines.accountId, accountId)}
      )`)
    }
    if (search) {
      const pattern = `%${search.toLowerCase()}%`
      conditions.push(sql`(
        lower(coalesce(${journalEntries.entryNumber}, '')) like ${pattern}
        or lower(coalesce(${journalEntries.reference}, '')) like ${pattern}
        or lower(coalesce(${journalEntries.description}, '')) like ${pattern}
        or lower(coalesce(${journalEntries.referenceType}, '')) like ${pattern}
        or exists (
          select 1 from journal_entry_lines ledger_search_line
          left join accounts ledger_search_account on ledger_search_account.id = ledger_search_line.account_id
          where ledger_search_line.journal_entry_id = ${journalEntries.id}
            and (lower(coalesce(ledger_search_account.code, '')) like ${pattern} or lower(coalesce(ledger_search_account.name, '')) like ${pattern})
        )
      )`)
    }
    const entries = await db
      .select()
      .from(journalEntries)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(journalEntries.date), desc(journalEntries.id))
      .limit(limit)
      .offset(offset)
    const ids = entries.map((entry) => entry.id)
    const lines = ids.length > 0
      ? await db
        .select({
          id: journalEntryLines.id,
          journalEntryId: journalEntryLines.journalEntryId,
          accountId: journalEntryLines.accountId,
          accountCode: accounts.code,
          accountName: accounts.name,
          debit: journalEntryLines.debit,
          credit: journalEntryLines.credit,
          description: journalEntryLines.description,
        })
        .from(journalEntryLines)
        .leftJoin(accounts, eq(accounts.id, journalEntryLines.accountId))
        .where(inArray(journalEntryLines.journalEntryId, ids))
      : []
    const linesByEntry = new Map<string, typeof lines>()
    for (const line of lines) {
      const list = linesByEntry.get(line.journalEntryId) ?? []
      list.push(line)
      linesByEntry.set(line.journalEntryId, list)
    }
    let rows = entries.map((entry) => {
      const entryLines = linesByEntry.get(entry.id) ?? []
      return {
        id: entry.id,
        entryNumber: entry.entryNumber,
        date: entry.date,
        description: entry.description,
        reference: entry.reference,
        referenceType: entry.referenceType,
        referenceId: entry.referenceId,
        isAuto: entry.isAuto,
        source: entrySource(entry),
        lines: entryLines,
        totalDebit: round2(entryLines.reduce((sum, line) => sum + Number(line.debit ?? 0), 0)),
        totalCredit: round2(entryLines.reduce((sum, line) => sum + Number(line.credit ?? 0), 0)),
      }
    })
    res.json(rows)
  } catch (err) {
    logger.error({ err }, 'Failed to fetch ledger')
    res.status(500).json({ error: 'Failed to fetch ledger' })
  }
})

router.get('/ledger/:id', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const id = routeParam(req.params.id)
    const [entry] = await db.select().from(journalEntries).where(eq(journalEntries.id, id)).limit(1)
    if (!entry) { res.status(404).json({ error: 'Journal entry not found' }); return }
    const lines = await db
      .select({
        id: journalEntryLines.id,
        accountId: journalEntryLines.accountId,
        accountCode: accounts.code,
        accountName: accounts.name,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        description: journalEntryLines.description,
      })
      .from(journalEntryLines)
      .leftJoin(accounts, eq(accounts.id, journalEntryLines.accountId))
      .where(eq(journalEntryLines.journalEntryId, id))
    res.json({
      ...entry,
      source: entrySource(entry),
      lines,
      totalDebit: round2(lines.reduce((sum, line) => sum + Number(line.debit ?? 0), 0)),
      totalCredit: round2(lines.reduce((sum, line) => sum + Number(line.credit ?? 0), 0)),
    })
  } catch (err) {
    logger.error({ err }, 'Failed to fetch journal entry')
    res.status(500).json({ error: 'Failed to fetch journal entry' })
  }
})

router.get('/bank-balance', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo } = req.query as Record<string, string | undefined>
    res.json(await bankBalanceReport({ dateFrom, dateTo }))
  } catch (err) {
    logger.error({ err }, 'Failed to fetch bank balance')
    res.status(500).json({ error: 'Failed to fetch bank balance' })
  }
})

router.get('/dashboard', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo } = req.query as Record<string, string | undefined>
    res.json(await accountingDashboardReport({ dateFrom, dateTo }))
  } catch (err) {
    logger.error({ err }, 'Failed to fetch accounting dashboard')
    res.status(500).json({ error: 'Failed to fetch accounting dashboard' })
  }
})

router.get('/receivables', requireAuth, requirePermission('accounts', 'view'), async (_req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    res.json(await receivableSummary())
  } catch (err) {
    logger.error({ err }, 'Failed to fetch receivables')
    res.status(500).json({ error: 'Failed to fetch receivables' })
  }
})

router.get('/payables', requireAuth, requirePermission('accounts', 'view'), async (_req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    res.json(await payablesReport())
  } catch (err) {
    logger.error({ err }, 'Failed to fetch payables')
    res.status(500).json({ error: 'Failed to fetch payables' })
  }
})

router.get('/unified-transactions', requireAuth, requirePermission('accounts', 'view'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { source = 'all', dateFrom, dateTo } = req.query as Record<string, string | undefined>
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500)
    const [invoices, purchases, expenses, payments, orders, refunds, salesReturns, purchaseReturns] = await Promise.all([
      db.select().from(schema.salesInvoices).where(dateConditions(schema.salesInvoices.date, dateFrom, dateTo)).orderBy(desc(schema.salesInvoices.date)).limit(limit),
      db.select().from(schema.purchaseInvoices).where(dateConditions(schema.purchaseInvoices.date, dateFrom, dateTo)).orderBy(desc(schema.purchaseInvoices.date)).limit(limit),
      db.select().from(schema.expenses).where(dateConditions(schema.expenses.date, dateFrom, dateTo)).orderBy(desc(schema.expenses.date)).limit(limit),
      db.select().from(schema.payments).where(dateConditions(schema.payments.date, dateFrom, dateTo)).orderBy(desc(schema.payments.date)).limit(limit),
      db.select().from(schema.salesOrders).where(and(isNotNull(schema.salesOrders.shopifyId), dateConditions(schema.salesOrders.date, dateFrom, dateTo))).orderBy(desc(schema.salesOrders.date)).limit(limit),
      db.select().from(schema.refunds).where(dateConditions(schema.refunds.createdAt, dateFrom, dateTo)).orderBy(desc(schema.refunds.createdAt)).limit(limit),
      db.select().from(schema.salesReturns).where(dateConditions(schema.salesReturns.date, dateFrom, dateTo)).orderBy(desc(schema.salesReturns.date)).limit(limit),
      db.select().from(schema.purchaseReturns).where(dateConditions(schema.purchaseReturns.date, dateFrom, dateTo)).orderBy(desc(schema.purchaseReturns.date)).limit(limit),
    ])
    const invoiceByNumber = new Map(invoices.map((invoice) => [String(invoice.number), invoice]))
    const allInvoices = invoiceByNumber.size > 0
      ? await db.select().from(schema.salesInvoices).where(inArray(schema.salesInvoices.number, [...invoiceByNumber.keys()]))
      : []
    const shopifyInvoices = new Map(allInvoices.filter((invoice) => invoice.shopifyOrder).map((invoice) => [String(invoice.number), true]))
    const allRefIds = [...new Set([
      ...invoices.map((row) => row.id),
      ...purchases.map((row) => row.id),
      ...expenses.map((row) => row.id),
      ...payments.map((row) => row.id),
      ...refunds.map((row) => row.id),
      ...salesReturns.map((row) => row.id),
      ...purchaseReturns.map((row) => row.id),
    ].filter(Boolean))]
    const journals = allRefIds.length > 0
      ? await db
        .select({ referenceType: journalEntries.referenceType, referenceId: journalEntries.referenceId, id: journalEntries.id })
        .from(journalEntries)
        .where(inArray(journalEntries.referenceId, allRefIds))
      : []
    const journaled = new Set(journals.map((entry) => `${entry.referenceType}:${entry.referenceId}`))
    const hasJournal = (type: string, id: string) => journaled.has(`${type}:${id}`)
    const out: any[] = []
    for (const row of invoices) out.push({ id: row.id, date: row.date, type: 'Sales Invoice', ref: row.number, party: row.customer, amount: round2(Number(row.grandTotal ?? 0) + Number(row.tdsAmount ?? 0)), status: row.paymentStatus || row.status, source: row.shopifyOrder ? 'shopify' : 'erp', journalPosted: hasJournal('invoice', row.id) })
    for (const row of purchases) out.push({ id: row.id, date: row.date, type: 'Purchase Invoice', ref: row.number, party: row.supplier, amount: round2(Number(row.total ?? 0) + Number(row.tcsAmount ?? 0)), tcsAmount: round2(Number(row.tcsAmount ?? 0)), status: row.status, source: 'erp', journalPosted: hasJournal('purchase-invoice', row.id) })
    for (const row of expenses) out.push({ id: row.id, date: row.date, type: 'Expense', ref: row.category, party: row.by, amount: round2(Number(row.amount ?? 0)), status: row.status, source: 'erp', journalPosted: hasJournal('expense', row.id) })
    for (const row of payments) {
      const shopify = shopifyInvoices.has(String(row.invoice ?? '')) || String(row.ref ?? '').startsWith('#')
      out.push({ id: row.id, date: row.date, type: 'Payment', ref: row.ref || row.invoice, party: row.customer, amount: round2(Number(row.amount ?? 0)), status: row.status, source: shopify ? 'shopify' : 'erp', journalPosted: hasJournal('payment', row.id) || hasJournal('payment-refund', row.id) })
    }
    for (const row of orders) out.push({ id: row.id, date: row.date, type: 'Shopify Order', ref: row.shopifyId, party: row.customer, amount: round2(Number(row.value ?? 0)), status: row.shopifyFinancialStatus || row.payment, source: 'shopify', journalPosted: false })
    for (const row of refunds) out.push({ id: row.id, date: row.processedAt || row.createdAt, type: row.source === 'shopify' ? 'Shopify Refund' : 'Refund', ref: row.shopifyRefundId || row.number, party: row.customer, amount: round2(Number(row.refundedAmount ?? row.amount ?? 0)), status: row.status, source: row.source === 'shopify' ? 'shopify' : 'erp', journalPosted: hasJournal('refund', row.id) })
    for (const row of salesReturns) out.push({ id: row.id, date: row.date ?? row.requestedAt, type: row.source === 'shopify' ? 'Shopify Sales Return' : 'Sales Return', ref: row.creditNoteNumber || row.number, party: row.customer, amount: round2(Number(row.amount ?? 0)), status: row.status, source: row.source === 'shopify' || String(row.order ?? '').startsWith('#') ? 'shopify' : 'erp', journalPosted: hasJournal('sales-return', row.id) })
    for (const row of purchaseReturns) out.push({ id: row.id, date: row.date, type: 'Purchase Return', ref: row.number, party: row.supplier, amount: round2(Number(row.amount ?? 0)), status: row.status, source: 'erp', journalPosted: hasJournal('purchase-return', row.id) })
    const filtered = source === 'all' ? out : out.filter((row) => row.source === source)
    filtered.sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
    res.json(filtered.slice(0, limit))
  } catch (err) {
    logger.error({ err }, 'Failed to fetch unified transactions')
    res.status(500).json({ error: 'Failed to fetch unified transactions' })
  }
})

router.post('/reconcile/shopify', requireAuth, requirePermission('accounts', 'edit'), async (req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    const { dateFrom, dateTo } = req.body ?? {}
    const range = dateConditions(schema.salesOrders.date, dateFrom ? String(dateFrom) : undefined, dateTo ? String(dateTo) : undefined)
    const orders = await db.select().from(schema.salesOrders).where(and(isNotNull(schema.salesOrders.shopifyId), range))
    const invoices = await db.select().from(schema.salesInvoices).where(sql`${schema.salesInvoices.shopifyOrder} is not null`)
    const refunds = await db.select().from(schema.refunds)
    const journals = await db.select({ referenceId: journalEntries.referenceId }).from(journalEntries).where(eq(journalEntries.referenceType, 'invoice'))
    const journaledInvoiceIds = new Set(journals.map((entry) => String(entry.referenceId ?? '')))
    const invoicesByOrder = new Map(invoices.map((invoice) => [String(invoice.shopifyOrder), invoice]))
    const orderRefs = new Set(orders.map((order) => String(order.shopifyId ?? '')))
    let matched = 0, missingInvoice = 0, mismatched = 0, refunded = 0, missingJournal = 0
    const unmatchedRefunds = refunds.filter((refund) => refund.source === 'shopify' && refund.shopifyOrder && !orderRefs.has(String(refund.shopifyOrder))).length
    for (const order of orders) {
      const invoice = invoicesByOrder.get(String(order.shopifyId))
      if (!invoice) { missingInvoice++; continue }
      const orderRefunds = refunds.filter((refund) => String(refund.shopifyOrder) === String(order.shopifyId) && refund.status === 'completed')
      if (orderRefunds.some((refund) => Number(refund.refundedAmount ?? refund.amount ?? 0) > 0)) refunded++
      const diff = Math.abs(round2(Number(invoice.grandTotal ?? 0)) - round2(Number(order.value ?? 0)))
      const hasJournal = journaledInvoiceIds.has(String(invoice.id))
      if (!hasJournal) missingJournal++
      if (diff > 1) mismatched++
      else if (hasJournal) matched++
    }
    res.json({ totalShopifyOrders: orders.length, matched, missingInvoice, mismatched, ordersWithRefunds: refunded, missingJournal, unmatchedRefunds })
  } catch (err) {
    logger.error({ err }, 'Failed to reconcile shopify')
    res.status(500).json({ error: 'Failed to reconcile shopify' })
  }
})

router.post('/reconcile/journals', requireAuth, requirePermission('accounts', 'edit'), async (_req: Request, res: Response) => {
  if (!db) { res.status(503).json({ error: 'Database unavailable' }); return }
  try {
    res.json(await reconcileAccountingJournals())
  } catch (err) {
    logger.error({ err }, 'Failed to reconcile journals')
    res.status(500).json({ error: 'Failed to reconcile journals' })
  }
})

export default router
