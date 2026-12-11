import test from 'node:test'
import assert from 'node:assert/strict'

const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim()

test(
  'bank opening balance and payment journal status stay synchronized',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    process.env.DATABASE_URL = testUrl as string
    const { db, schema, getRawClient } = await import('../db/client')
    const { and, eq, inArray } = await import('drizzle-orm')
    const { ensureDefaultAccounts, syncBankOpeningBalance } = await import('./journal')
    const { postPaymentJournal, removePaymentJournal } = await import('./postings')
    const { bankBalanceReport } = await import('./reports')
    assert.ok(db, 'test database client did not initialize')
    await ensureDefaultAccounts(db)

    const marker = `bank-sync-${Date.now()}`
    const bankAccountId = `${marker}-account`
    const settledId = `${marker}-settled`
    const pendingId = `${marker}-pending`
    const refundId = `${marker}-refund`
    const paymentIds = [settledId, pendingId, refundId]
    const linesFor = async (referenceType: string, referenceId: string) => db!
      .select({ code: schema.accounts.code, debit: schema.journalEntryLines.debit, credit: schema.journalEntryLines.credit })
      .from(schema.journalEntries)
      .innerJoin(schema.journalEntryLines, eq(schema.journalEntryLines.journalEntryId, schema.journalEntries.id))
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalEntryLines.accountId))
      .where(and(
        eq(schema.journalEntries.referenceType, referenceType),
        eq(schema.journalEntries.referenceId, referenceId),
      ))
    const bankMovement = (lines: Array<{ code: string; debit: unknown; credit: unknown }>) => lines
      .filter((line) => line.code === '1002')
      .reduce((sum, line) => sum + Number(line.debit ?? 0) - Number(line.credit ?? 0), 0)

    try {
      await db.insert(schema.bankAccounts).values({
        id: bankAccountId,
        name: `${marker} Account`,
        bank: 'Test Bank',
        balance: 1000,
      } as any)
      await syncBankOpeningBalance(db)
      const [bankAccount] = await db
        .select({ openingBalance: schema.accounts.openingBalance })
        .from(schema.accounts)
        .where(eq(schema.accounts.code, '1002'))
        .limit(1)
      assert.ok(Number(bankAccount?.openingBalance ?? 0) >= 1000)

      await db.insert(schema.payments).values([
        { id: settledId, ref: settledId, amount: 250, method: 'UPI', status: 'settled', date: new Date().toISOString() },
        { id: pendingId, ref: pendingId, amount: 400, method: 'UPI', status: 'pending', date: new Date().toISOString() },
        { id: refundId, ref: refundId, amount: 300, method: 'UPI', status: 'refunded', date: new Date().toISOString() },
      ] as any)
      await postPaymentJournal(settledId)
      await postPaymentJournal(pendingId)
      await postPaymentJournal(refundId)

      assert.equal(bankMovement(await linesFor('payment', settledId)), 250)
      assert.equal((await linesFor('payment', pendingId)).length, 0)
      assert.equal(bankMovement(await linesFor('payment-refund', refundId)), -300)

      const summary = await bankBalanceReport()
      assert.equal(summary.accountCode, '1002')
      assert.equal(summary.openingBalance, Number(bankAccount?.openingBalance ?? 0))
    } finally {
      for (const id of paymentIds) await removePaymentJournal(id, 'test').catch(() => undefined)
      await db.delete(schema.payments).where(inArray(schema.payments.id, paymentIds))
      await db.delete(schema.bankAccounts).where(eq(schema.bankAccounts.id, bankAccountId))
      await syncBankOpeningBalance(db)
      try { await getRawClient()?.end({ timeout: 5 }) } catch {}
    }
  },
)
