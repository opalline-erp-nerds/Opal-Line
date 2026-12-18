import assert from 'node:assert/strict'
import test from 'node:test'

// Fresh-install account seeding race (the `/accounts/accounting` 500 that
// failed e2e/ui.spec.ts on the desktop-e2e-gate runner):
//
//   bootstrap's migration seeds part of the chart, the full-chart seed is then
//   skipped, and the accounting dashboard resolves accounts through
//   Promise.all — so two `ensureDefaultAccounts()` runs insert the SAME
//   canonical (id, code) tuple concurrently. `ON CONFLICT (code)` still raised
//   `accounts_pkey` for the loser, aborting the request with a 500.
//
// This pins the hardened behaviour: concurrent runs never throw, every code
// ends up existing, and no duplicate ids are left behind.
//
// Same scratch-DB contract as shopifyStatus.test.ts.
const testUrl = process.env.DASHBOARD_TEST_DATABASE_URL?.trim() ?? ''
const shouldProvision = Boolean(testUrl) && process.env.DASHBOARD_TEST_CREATE === '1'

async function ready(): Promise<void> {
  process.env.DATABASE_URL = testUrl
  if (!shouldProvision) return
  const pool = (await import('postgres')).default
  const admin = pool(testUrl.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), { max: 1 })
  try {
    const dbName = testUrl.match(/\/([^/?]+)(?:[?#]|$)/)?.[1] as string
    const [present] = await admin.unsafe('select 1 from pg_database where datname = $1', [dbName])
    if (!present) await admin.unsafe(`create database "${dbName.replace(/"/g, '""')}"`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  const { bootstrapDatabase } = await import('../db/bootstrap')
  await bootstrapDatabase()
}

test(
  'concurrent ensureDefaultAccounts never collide on accounts_pkey',
  { skip: testUrl ? false : 'DASHBOARD_TEST_DATABASE_URL is not set' },
  async () => {
    await ready()
    const { db, schema: s } = await import('../db/client')
    assert.ok(db, 'scratch database must be connected')
    const { eq, inArray } = await import('drizzle-orm')
    const { ACCOUNT_DEFS, ensureDefaultAccounts } = await import('./journal')

    const marker = `race-${Date.now()}`
    const parkedId = `ACC1001`
    const fallbackPrefix = `${parkedId}-`

    // Recreate the fresh-install collision exactly: the canonical id is taken
    // by a row with a DIFFERENT code, so code '1001' is missing.
    const [parked] = await db
      .select()
      .from(s.accounts)
      .where(eq(s.accounts.id, parkedId))
      .limit(1)
    const originalCode = parked?.code ?? null
    let insertedParked = false
    if (parked && String(parked.code) === '1001') {
      await db.update(s.accounts).set({ code: `${marker}-parked` }).where(eq(s.accounts.id, parkedId))
    } else if (!parked) {
      insertedParked = true
      await db.insert(s.accounts).values({
        id: parkedId,
        code: `${marker}-parked`,
        name: 'Race Fixture',
        type: 'asset',
        openingBalance: 0,
        currentBalance: 0,
        currency: 'INR',
        isActive: true,
        createdAt: new Date().toISOString(),
      })
    }

    let fallbackId: string | null = null
    try {
      // The dashboard's Promise.all shape: several runs at once.
      await Promise.all([ensureDefaultAccounts(), ensureDefaultAccounts(), ensureDefaultAccounts()])
      await ensureDefaultAccounts() // and one more, sequentially (idempotent)

      const rows = await db.select().from(s.accounts)
      const codes = new Set(rows.map((row) => String(row.code)))
      for (const def of ACCOUNT_DEFS) {
        assert.ok(codes.has(def.code), `account code ${def.code} (${def.name}) exists after the race`)
      }

      const ids = rows.map((row) => String(row.id))
      assert.equal(new Set(ids).size, ids.length, 'no duplicate account ids')

      // The taken canonical id was resolved: either a racing run owned the
      // code already, or the fallback id below was used.
      const owners = rows.filter((row) => String(row.code) === '1001')
      assert.equal(owners.length, 1, 'exactly one row owns code 1001')
      if (parked || insertedParked) {
        assert.notEqual(owners[0]!.id, parkedId, 'the fallback id was used for the taken canonical id')
        fallbackId = String(owners[0]!.id)
        assert.ok(
          fallbackId.startsWith(fallbackPrefix),
          `the fallback id keeps the canonical prefix: ${fallbackId}`,
        )
      }

      // Idempotent: another run adds nothing.
      const before = rows.length
      await ensureDefaultAccounts()
      const after = await db.select().from(s.accounts)
      assert.equal(after.length, before, 'a repeat run is a no-op')
    } finally {
      // Restore the exact pre-test state for the rest of the suite.
      if (fallbackId) {
        await db
          .delete(s.journalEntryLines)
          .where(inArray(s.journalEntryLines.accountId, [fallbackId]))
          .catch(() => undefined)
        await db.delete(s.accounts).where(eq(s.accounts.id, fallbackId)).catch(() => undefined)
      }
      if (insertedParked) {
        await db.delete(s.accounts).where(eq(s.accounts.id, parkedId)).catch(() => undefined)
      } else if (parked && originalCode) {
        await db.update(s.accounts).set({ code: originalCode }).where(eq(s.accounts.id, parkedId))
      }
    }
  },
)
