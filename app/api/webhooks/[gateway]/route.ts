import * as Sentry from '@sentry/nextjs'
import { handleGatewayWebhook, type WebhookOutcome } from '@/lib/payments/webhook'
import { logEvent } from '@/lib/analytics/events'
import { checkRateLimit } from '@/lib/rate-limit'
import { TransactionStatus } from '@/lib/payments/types'

// Rate limit: 60 webhook calls per minute per IP on this endpoint.
const RATE_LIMIT = { windowMs: 60_000, max: 60 }
const GATEWAY_CODE = /^[a-z0-9_]{1,32}$/

type Decision = Pick<WebhookOutcome, 'decision' | 'externalId' | 'eventName' | 'errorName'> & { reason?: 'rate_limit' }

/**
 * Decision of 21-22 Dec: ONE line per webhook received — gateway, gateway id,
 * event name, decision (and the error NAME only). Never the payload, never
 * personal data: the event name and the id are the only body fields copied.
 */
function logDecision(gateway: string, d: Decision): void {
  const line = JSON.stringify({
    event: 'webhook_decision',
    gateway: GATEWAY_CODE.test(gateway) ? gateway : 'invalid',
    externalId: d.externalId,
    eventName: d.eventName,
    decision: d.decision,
    ...(d.errorName ? { errorName: d.errorName } : {}),
    ...(d.reason ? { reason: d.reason } : {}),
  })
  if (d.decision === 'error') console.warn(line)
  else console.info(line)
}

/**
 * Incoming gateway webhook — a "you may verify" signal, never a source of
 * truth: no signature check, no status read from the body. The reference is
 * extracted and verified by an authenticated GET (handleGatewayWebhook).
 * Always 200 (except rate limiting): the sender learns nothing and does not
 * retry-storm us. Every webhook leaves one webhook_decision line.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ gateway: string }> },
) {
  const { gateway } = await params
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!checkRateLimit(`webhook:${ip}`, RATE_LIMIT)) {
    logDecision(gateway, { decision: 'throttled', externalId: null, eventName: null, reason: 'rate_limit' })
    return new Response(null, { status: 429 })
  }

  // Any JSON parse failure → 200 (noise, not our problem).
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    logDecision(gateway, { decision: 'ignored_unknown', externalId: null, eventName: null })
    return new Response(null, { status: 200 })
  }

  let result: WebhookOutcome
  try {
    result = await handleGatewayWebhook(gateway, rawBody)
  } catch (err) {
    Sentry.captureException(err)
    logDecision(gateway, { decision: 'error', errorName: err instanceof Error ? err.name : 'UnknownError', externalId: null, eventName: null })
    return new Response(null, { status: 200 })
  }
  logDecision(gateway, result)

  if (result.decision !== 'status_written') return new Response(null, { status: 200 })

  // Emit the analytics event for a VERIFIED outcome only.
  const { transaction, newStatus } = result
  try {
    if (newStatus === TransactionStatus.succeeded) {
      await logEvent({
        type: 'payment_succeeded',
        space_id: transaction.space_id,
        session_id: transaction.session_id,
        transaction_id: transaction.id,
      })
    } else if (newStatus === TransactionStatus.failed) {
      await logEvent({
        type: 'payment_failed',
        space_id: transaction.space_id,
        session_id: transaction.session_id,
        transaction_id: transaction.id,
      })
    }
  } catch (err) {
    Sentry.captureException(err)
    // logEvent failure must never turn a 200 into a 5xx —
    // the transaction is already updated.
  }

  return new Response(null, { status: 200 })
}
