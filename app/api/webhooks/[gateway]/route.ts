import * as Sentry from '@sentry/nextjs'
import { handleGatewayWebhook, type WebhookOutcome } from '@/lib/payments/webhook'
import { logEvent } from '@/lib/analytics/events'
import { consumeRateLimit } from '@/lib/rate-limit'
import { parseIncomingWebhook } from '@/lib/payments/webhook-schemas'
// Registers every gateway's webhook schema (also used before any verification).
import '@/lib/payments/gateways'
import { TransactionStatus } from '@/lib/payments/types'

// Rate limit (decision of 22 Dec): 600 webhooks per minute per IP. In
// production the webhooks of ALL vendors come from the same FedaPay IPs, so a
// per-IP cap is a global cap — set far above the expected volume. Over it the
// webhook is NOT processed (no GET) but still answered 200: a 429 would make
// FedaPay resend it up to 9 times. Polling takes over; the per-transaction
// anti-rafale stays the main protection.
const RATE_LIMIT = { windowMs: 60_000, max: 600 }
const GATEWAY_CODE = /^[a-z0-9_]{1,32}$/

type Decision = Pick<WebhookOutcome, 'externalId' | 'eventName' | 'errorName'> & { decision: WebhookOutcome['decision'] | 'rate_limited' }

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
  })
  if (d.decision === 'error') console.warn(line)
  else console.info(line)
}

/**
 * Incoming gateway webhook — a "you may verify" signal, never a source of
 * truth: no signature check, no status read from the body. The reference is
 * extracted and verified by an authenticated GET (handleGatewayWebhook).
 * Always 200, rate limiting included (decision of 22 Dec): the sender learns
 * nothing and never resends. Every webhook leaves one webhook_decision line.
 * Correct whatever events the vendor ticked (decision of 22 Dec): the event
 * name is never read to decide.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ gateway: string }> },
) {
  const { gateway } = await params

  // Any JSON parse failure → 200 (noise, not our problem).
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    logDecision(gateway, { decision: 'ignored_unknown', externalId: null, eventName: null })
    return new Response(null, { status: 200 })
  }

  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  const limit = consumeRateLimit(`webhook:${ip}`, RATE_LIMIT)
  if (!limit.allowed) {
    // Not processed: no DB read, no GET. The ids come from the body only.
    const ref = parseIncomingWebhook(gateway, rawBody)
    const ids = { externalId: ref?.externalId ?? null, eventName: ref?.eventName ?? null }
    logDecision(gateway, { decision: 'rate_limited', ...ids })
    if (limit.count === RATE_LIMIT.max + 1) {
      Sentry.captureMessage('Webhook rate limit exceeded: webhooks not processed, polling takes over', {
        level: 'warning',
        extra: { gateway: GATEWAY_CODE.test(gateway) ? gateway : 'invalid', externalId: ids.externalId, count: limit.count, max: RATE_LIMIT.max, windowMs: RATE_LIMIT.windowMs },
      })
    }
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
