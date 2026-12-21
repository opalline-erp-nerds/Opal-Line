import { Badge } from '@/components/ui/badge'

/** One per-topic registration failure returned by "Verify & Repair Webhooks". */
export interface WebhookFailure {
  topic: string
  status: number
  /** What Shopify said plus the scope/setting the admin must fix. */
  reason: string
}

/**
 * The Shopify webhook topic list, with each registration failure spelled out
 * beside its badge.
 *
 * A red `missing` badge alone told an admin that something was wrong but not
 * what to change in Shopify Admin (a 403 on `fulfillments/create` is almost
 * always the missing `read_fulfillments` scope). Kept out of Connections.tsx
 * so the wording can be pinned by a test without pulling the whole page's
 * import graph in.
 */
export function WebhookTopicList({
  entries,
  failures = [],
}: {
  entries: Array<{ topic: string; status: string; address?: string; id?: number }>
  failures?: WebhookFailure[]
}) {
  return (
    <div className="space-y-1.5">
      {entries.map((e) => {
        const failure = failures.find((f) => f.topic === e.topic)
        return (
          <div
            key={e.topic}
            data-webhook-topic={e.topic}
            className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs"
          >
            <span className="font-mono text-foreground">{e.topic}</span>
            <span className="flex flex-wrap items-center justify-end gap-2">
              <Badge variant={e.status === 'registered' ? 'success' : e.status === 'stale' ? 'warning' : 'danger'}>{e.status}</Badge>
              {failure ? (
                <span
                  className="max-w-[34rem] text-right text-[11px] leading-snug text-red-600 dark:text-red-400"
                  data-webhook-failure={failure.topic}
                >
                  {failure.reason}
                </span>
              ) : null}
            </span>
          </div>
        )
      })}
    </div>
  )
}
