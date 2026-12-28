import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// /system/connections used to render the Shopify credentials TWICE — the top
// "Shopify Configuration" card and the env-backed "Shopify & Webhooks" group —
// with two different save buttons writing the same fields. These pins hold the
// consolidated layout: one card per integration, one save each, and the
// webhook / Flow blocks untouched.

const read = (relative: string) =>
  readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1

test('Shopify credentials exist in exactly one card with one save', () => {
  const src = read('./Connections.tsx')

  // One set of inputs — the env-backed panel no longer repeats them.
  assert.equal(count(src, 'label="Store URL (subdomain)"'), 1, 'a single Store domain input')
  assert.equal(count(src, 'label="Access Token"'), 1, 'a single Access Token input')
  assert.ok(!src.includes("groups={['shopify']}"), 'the env panel does not own the Shopify group')

  // Scoped env panel: only what has no dedicated card.
  assert.ok(
    src.includes("groups={['notifications', 'payments', 'server']}"),
    'the env panel is scoped to notifications / payments / server',
  )

  // One save per card; the old global button that also wrote Shopify is gone.
  assert.ok(!src.includes('Save Connections'), 'the conflicting global save button is gone')
  assert.equal(count(src, 'void saveShopify()'), 1, 'the Shopify card saves itself')
  assert.equal(count(src, 'void saveDatabase()'), 1, 'the database card saves itself')

  // The unified Shopify card carries the webhook registration URL too.
  assert.ok(src.includes('label="Public Base URL (webhooks)"'), 'Public Base URL lives with the credentials')
})

test('webhooks, the Flow endpoint and the other integrations stay intact', () => {
  const src = read('./Connections.tsx')

  assert.ok(src.includes('WebhookTopicList'), 'the per-topic list still renders')
  assert.ok(src.includes('Verify & Repair Webhooks'), 'the repair action is intact')
  assert.ok(src.includes('Shopify Flow endpoint (PII recovery)'), 'the Flow endpoint block is intact')

  // Each remaining integration owns one card with its badge, fields and Save.
  for (const group of ['email', 'whatsapp', 'backup']) {
    assert.ok(src.includes(`groups={['${group}']}`), `${group} has its own unified card`)
  }
  assert.ok(src.includes('Mailbox ready'), 'the email status badge is still shown')
  assert.ok(src.includes('Test Bucket'), 'the off-site test button is still shown')
})

test('the env panel keeps Email Notifications and Razorpay Payments', () => {
  const env = read('../components/EnvConfigSection.tsx')
  assert.ok(env.includes("notifications: 'Email Notifications'"), 'Email Notifications kept')
  assert.ok(env.includes("payments: 'Razorpay Payments'"), 'Razorpay Payments kept')
  // Scoping must not rewrite another card's settings.
  assert.ok(
    env.includes('const ownedKeys = new Set(visibleDefs.map((d) => d.key))'),
    'a scoped card only saves the keys it owns',
  )
})
