import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WebhookTopicList, type WebhookFailure } from './webhook-topic-list'

// "Verify & Repair Webhooks" used to swallow the reason Shopify gave: a 403
// on fulfillments/create (missing `read_fulfillments`) rendered as a bare red
// `missing` badge with nothing to act on. The repair report now carries a
// per-topic reason and this pins it being shown inline.

const FULFILLMENT_FAILURE: WebhookFailure = {
  topic: 'fulfillments/create',
  status: 403,
  reason:
    'Access token does not have the required scopes. — Add the read_fulfillments scope under Shopify Admin → Settings → Apps and sales channels → your app → Configuration → Admin API access scopes, then reinstall the app.',
}

/** The markup belonging to one topic row (the rows carry a data attribute). */
function row(html: string, topic: string): string {
  const start = html.indexOf(`data-webhook-topic="${topic}"`)
  assert.ok(start > 0, `row for ${topic} rendered`)
  const next = html.indexOf('data-webhook-topic="', start + 10)
  return html.slice(start, next === -1 ? undefined : next)
}

test('a failed registration shows its reason inline, next to the red badge', () => {
  const html = renderToStaticMarkup(
    <WebhookTopicList
      entries={[
        { topic: 'fulfillments/create', status: 'missing' },
        { topic: 'orders/create', status: 'registered' },
      ]}
      failures={[FULFILLMENT_FAILURE]}
    />,
  )

  const failed = row(html, 'fulfillments/create')
  assert.ok(failed.includes('missing'), 'the red badge is still there')
  assert.ok(failed.includes('read_fulfillments'), 'the scope to grant is named inline')
  assert.ok(failed.includes('Admin API access scopes'), 'and the Shopify Admin setting to change')
  assert.ok(failed.includes('data-webhook-failure="fulfillments/create"'), 'the reason is attached to its topic')

  const healthy = row(html, 'orders/create')
  assert.ok(healthy.includes('registered'), 'a healthy topic keeps its green badge')
  assert.ok(!healthy.includes('read_fulfillments'), 'no reason is shown for a topic that did not fail')
})

test('without a repair report the list is only topics and badges', () => {
  const html = renderToStaticMarkup(
    <WebhookTopicList entries={[{ topic: 'fulfillments/update', status: 'missing' }]} />,
  )
  assert.ok(html.includes('missing'))
  assert.ok(!html.includes('data-webhook-failure'), 'nothing to say until a repair run reports a reason')
  assert.ok(!html.includes('read_fulfillments'))
})

test('a stale topic also gets its reason when the repair failed to re-point it', () => {
  const html = renderToStaticMarkup(
    <WebhookTopicList
      entries={[{ topic: 'products/update', status: 'stale' }]}
      failures={[
        {
          topic: 'products/update',
          status: 403,
          reason: 'Shopify answered 403 — Add the read_products scope under Shopify Admin → Settings → Apps and sales channels.',
        },
      ]}
    />,
  )
  const failed = row(html, 'products/update')
  assert.ok(failed.includes('stale'), 'the stale badge is preserved')
  assert.ok(failed.includes('read_products'))
})

test('the Connections page renders the list with the reasons it collected', () => {
  // Structural pin: the page must pass the repair report through, not drop it.
  const source = readFileSync(new URL('../../pages/Connections.tsx', import.meta.url), 'utf8')
  assert.ok(source.includes('<WebhookTopicList entries={hooks.entries} failures={hookFailures} />'), 'reasons reach the list')
  assert.ok(source.includes('setHookFailures(res.failures ?? [])'), 'the repair report keeps its failures')
})
