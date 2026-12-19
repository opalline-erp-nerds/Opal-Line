import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  WEBHOOK_TOPICS,
  describeWebhookFailure,
  flattenShopifyErrors,
  registerShopifyWebhooks,
  webhookScopeForTopic,
  type WebhookRegistrationDeps,
} from './webhookRegistration'

// "Verify & Repair Webhooks" reported a refused topic as `{ topic, status }`
// only. A 403 on fulfillments/create / fulfillments/update is nearly always
// the missing `read_fulfillments` scope, and an admin staring at a bare badge
// had no way to know that. The reason must travel all the way to the page.

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Admin API fake: empty webhook list, every POST answered with `postStatus`. */
function fakeAdmin(postStatus: number, postBody: unknown): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET' && url.includes('/webhooks.json')) return json(200, { webhooks: [] })
    if (method === 'POST' && url.includes('/webhooks.json')) return json(postStatus, postBody)
    if (method === 'PUT' && /\/webhooks\/\d+\.json/.test(url)) return json(postStatus, postBody)
    return json(404, { errors: 'unexpected' })
  }) as typeof fetch
}

function deps(fetchImpl: typeof fetch): WebhookRegistrationDeps {
  return {
    fetchImpl,
    env: { PUBLIC_BASE_URL: 'https://erp.example.com' } as NodeJS.ProcessEnv,
    shop: 'opal-line',
    token: 'shpat_test',
    apiVersion: '2025-10',
    sleep: async () => {},
  }
}

describe('webhookScopeForTopic', () => {
  test('maps each topic family to the Admin API scope it needs', () => {
    assert.equal(webhookScopeForTopic('fulfillments/create'), 'read_fulfillments')
    assert.equal(webhookScopeForTopic('fulfillments/update'), 'read_fulfillments')
    assert.equal(webhookScopeForTopic('orders/create'), 'read_orders')
    assert.equal(webhookScopeForTopic('refunds/create'), 'read_orders')
    assert.equal(webhookScopeForTopic('products/update'), 'read_products')
    assert.equal(webhookScopeForTopic('customers/create'), 'read_customers')
    assert.equal(webhookScopeForTopic('invented/topic'), null)
  })
})

describe('flattenShopifyErrors', () => {
  test('reads every shape Shopify answers errors in', () => {
    assert.deepEqual(flattenShopifyErrors('Access token does not have the required scopes'), [
      'Access token does not have the required scopes',
    ])
    assert.deepEqual(flattenShopifyErrors({ errors: { topic: ['has already been taken'] } }), ['has already been taken'])
    assert.deepEqual(flattenShopifyErrors({ errors: [{ message: 'Field missing' }] }), ['Field missing'])
    assert.deepEqual(flattenShopifyErrors(null), [])
    assert.deepEqual(flattenShopifyErrors(undefined), [])
  })
})

describe('describeWebhookFailure', () => {
  test('a 403 on a fulfillment topic names read_fulfillments and where to grant it', () => {
    const reason = describeWebhookFailure('fulfillments/create', 403, {
      errors: 'Access token does not have the required scopes',
    })
    assert.match(reason, /Access token does not have the required scopes/, "Shopify's own words are kept")
    assert.match(reason, /read_fulfillments/, 'the exact scope to add')
    assert.match(reason, /Settings → Apps and sales channels/, 'the Shopify Admin path to change it')
    assert.match(reason, /reinstall the app/, 'the step that applies a new scope')

    const update = describeWebhookFailure('fulfillments/update', 403, { errors: 'forbidden' })
    assert.match(update, /read_fulfillments/)
  })

  test('other topics name their own scope', () => {
    assert.match(describeWebhookFailure('products/update', 403, { errors: 'forbidden' }), /read_products/)
    assert.match(describeWebhookFailure('orders/create', 403, {}), /read_orders/)
    assert.match(describeWebhookFailure('made-up/topic', 403, {}), /Admin API access scopes/, 'still says where to look')
  })

  test('a non-scope refusal keeps Shopify\'s text without inventing a scope hint', () => {
    const reason = describeWebhookFailure('orders/create', 422, {
      errors: { orders: ['Address for webhook is invalid'] },
    })
    assert.match(reason, /Address for webhook is invalid/)
    assert.doesNotMatch(reason, /reinstall the app/, 'a validation error is not a scope problem')
  })

  test('a failure with no body still says what happened', () => {
    const reason = describeWebhookFailure('orders/create', 500, null)
    assert.match(reason, /Shopify answered HTTP 500/)
  })
})

describe('registerShopifyWebhooks reports the reason per topic', () => {
  test('a 403 while registering fulfillments/* carries the scope hint', async () => {
    const report = await registerShopifyWebhooks(
      deps(fakeAdmin(403, { errors: 'Access token does not have the required scopes' })),
    )

    assert.equal(report.failed.length, WEBHOOK_TOPICS.length, 'every topic was refused')
    const failed = report.failed.find((f) => f.topic === 'fulfillments/create')
    assert.ok(failed, 'the fulfillment failure is reported')
    assert.equal(failed.status, 403)
    assert.match(failed.reason, /read_fulfillments/, 'the reason tells the admin what to grant')

    const update = report.failed.find((f) => f.topic === 'fulfillments/update')
    assert.ok(update, 'the second fulfillment topic is reported too')
    assert.match(update.reason, /read_fulfillments/)

    for (const f of report.failed) {
      assert.ok(f.reason.trim().length > 0, `every failure carries a reason: ${f.topic}`)
    }
  })

  test('a successful registration reports no failure at all', async () => {
    const report = await registerShopifyWebhooks(deps(fakeAdmin(201, { webhook: { id: 1 } })))
    assert.equal(report.failed.length, 0)
    assert.equal(report.registered.length, WEBHOOK_TOPICS.length)
  })
})

/**
 * Read a source file with line endings normalised to `\n`.
 *
 * `core.autocrlf=true` checks these files out as CRLF on Windows while git
 * stores (and Linux CI reads) LF, so any assertion that embeds a newline must
 * be made against one canonical form — otherwise a test can pass on Windows
 * and fail on CI for reasons that have nothing to do with the code.
 */
function readSource(relative: string): string {
  return readFileSync(join(__dirname, relative), 'utf8').replace(/\r\n/g, '\n')
}

test('the repair endpoint hands the per-topic reasons to the UI', () => {
  const source = readSource('index.ts')
  const start = source.indexOf("app.post('/api/v1/settings/webhook-health/repair'")
  assert.ok(start > 0, 'the repair route exists')
  const end = source.indexOf('\napp.', start + 10)
  const handler = source.slice(start, end > 0 ? end : start + 900)

  // The report is captured…
  assert.match(handler, /\bconst\s+report\s*=\s*await\s+registerShopifyWebhooks\(/, 'the report is captured')
  // …and explicitly handed back to the UI.
  assert.match(handler, /\bfailures:\s*report\.failed\b/, 'the per-topic reasons are returned as `failures`')

  // A bare, unassigned call would await the report and drop it. Line-anchored
  // (and evaluated on the normalised text) so `const report = await …` passes
  // while `    await registerShopifyWebhooks()` fails on Windows AND Linux —
  // the old `includes('…()\n')` probe only worked on CRLF checkouts.
  assert.doesNotMatch(
    handler,
    /^[ \t]*await\s+registerShopifyWebhooks\(/m,
    'nothing else runs it and drops the result',
  )
})
