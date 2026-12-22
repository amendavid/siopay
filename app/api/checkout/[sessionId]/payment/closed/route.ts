import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { z } from 'zod'
import { onWidgetClosed } from '@/lib/payments/checkout-payment'
import { checkRateLimit } from '@/lib/rate-limit'

const RATE_LIMIT = { windowMs: 60_000, max: 20 }
const SessionId = z.uuid()

/**
 * Trigger sent by the browser when the payment widget closes. The onComplete
 * payload is never read: it is client-controlled and carries personal data
 * (metadata.paid_customer). The server re-checks by GET and decides alone.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!checkRateLimit(`checkout-payment-closed:${ip}`, RATE_LIMIT)) return new Response(null, { status: 429 })

  const parsed = SessionId.safeParse((await params).sessionId)
  if (!parsed.success) return Response.json({ error: 'invalid_session' }, { status: 400 })

  try {
    await onWidgetClosed(parsed.data)
    return new Response(null, { status: 204 })
  } catch (err) {
    Sentry.captureException(safeError(err))
    return Response.json({ error: 'verification_failed' }, { status: 500 })
  }
}
