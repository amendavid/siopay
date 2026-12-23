import { createHash, timingSafeEqual } from 'node:crypto'
import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { pollDueAttempts } from '@/lib/payments/polling'

// Called every minute by pg_cron + pg_net (Supabase), Inngest in S10. The
// check-in lets Sentry Crons alert when a scheduled run never arrives. ONE
// monitor in total (Sentry free quota: 1), slug "poll-payments", production
// only; the future session expiry will run through this same endpoint and
// monitor rather than adding one.
const MONITOR_SLUG = 'poll-payments'
const MONITOR = {
  schedule: { type: 'crontab' as const, value: '* * * * *' },
  checkinMargin: 2,
  maxRuntime: 5,
  timezone: 'Etc/UTC',
}

/**
 * Bearer secret from the CRON_SECRET server env var. Both sides are hashed to
 * fixed-length digests so timingSafeEqual never leaks the secret's length or
 * content through timing; an unset or empty secret refuses everyone.
 */
function isAuthorized(request: Request): boolean {
  const configured = process.env.CRON_SECRET
  if (!configured) {
    Sentry.captureMessage('CRON_SECRET is not configured: payment polling endpoint refuses every call', { level: 'error' })
    return false
  }
  const header = request.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ')) return false
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(header.slice('Bearer '.length)), digest(configured))
}

// withMonitor only QUEUES its closing check-in ("ok" / "error"). The SDK's
// flush-after-response is added to route handlers by its webpack loader, which
// a Turbopack build (Next 16's default) does not run; Vercel then suspends the
// function once the response is sent and the closing check-in never leaves —
// every check-in stayed "in_progress" (23 Dec). Flushed before answering,
// bounded so the answer is never held for long.
const CHECKIN_FLUSH_TIMEOUT_MS = 2_000

export async function POST(request: Request) {
  if (!isAuthorized(request)) return Response.json({ error: 'unauthorized' }, { status: 401 })

  // Only the production deployment checks in: a local server, a preview or
  // a test must never create or feed the monitor.
  const production = process.env.VERCEL_ENV === 'production'
  try {
    const summary = production ? await Sentry.withMonitor(MONITOR_SLUG, () => pollDueAttempts(), MONITOR) : await pollDueAttempts()
    return Response.json(summary)
  } catch (err) {
    Sentry.captureException(safeError(err))
    return Response.json({ error: 'polling_failed' }, { status: 500 })
  } finally {
    if (production) await Sentry.flush(CHECKIN_FLUSH_TIMEOUT_MS)
  }
}
