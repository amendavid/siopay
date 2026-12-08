import * as Sentry from '@sentry/nextjs'
import { handleGatewayWebhook } from '@/lib/payments/webhook'
import { logEvent } from '@/lib/analytics/events'
import { checkRateLimit } from '@/lib/rate-limit'
import { TransactionStatus } from '@/lib/payments/types'

// Rate limit: 60 webhook calls per minute per IP on this endpoint.
const RATE_LIMIT = { windowMs: 60_000, max: 60 }

/**
 * Incoming gateway webhook — a "you may verify" signal, never a source of
 * truth: no signature check, no status read from the body. The reference is
 * extracted and verified by an authenticated GET (handleGatewayWebhook).
 * Always 200 (except rate limiting): the sender learns nothing and does not
 * retry-storm us.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ gateway: string }> },
) {
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!checkRateLimit(`webhook:${ip}`, RATE_LIMIT)) {
    return new Response(null, { status: 429 })
  }

  const { gateway } = await params

  // Any JSON parse failure → 200 (noise, not our problem).
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return new Response(null, { status: 200 })
  }

  let result
  try {
    result = await handleGatewayWebhook(gateway, rawBody)
  } catch (err) {
    Sentry.captureException(err)
    return new Response(null, { status: 200 })
  }

  if (!result) return new Response(null, { status: 200 })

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
