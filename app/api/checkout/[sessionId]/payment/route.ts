import * as Sentry from '@sentry/nextjs'
import { z } from 'zod'
import {
  openPayment,
  PaymentUnavailableError,
  SessionClosedError,
  SessionNotFoundError,
} from '@/lib/payments/checkout-payment'
import { checkRateLimit } from '@/lib/rate-limit'

const RATE_LIMIT = { windowMs: 60_000, max: 20 }
const SessionId = z.uuid()

/**
 * "Open the payment" for a checkout session. The request body is never read:
 * amount, description and status all come from our database and the gateway,
 * never from the browser.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!checkRateLimit(`checkout-payment:${ip}`, RATE_LIMIT)) return new Response(null, { status: 429 })

  const parsed = SessionId.safeParse((await params).sessionId)
  if (!parsed.success) return Response.json({ error: 'invalid_session' }, { status: 400 })

  try {
    const result = await openPayment(parsed.data)
    if (result.kind === 'already_paid') return Response.json({ alreadyPaid: true })
    // Exactly these two fields reach the browser: the widget is opened with
    // the gateway transaction id alone (an amount would make FedaPay create
    // its own transaction), with the vendor's public key.
    return Response.json({ transactionId: result.transactionId, publicKey: result.publicKey })
  } catch (err) {
    if (err instanceof SessionNotFoundError) return Response.json({ error: 'session_not_found' }, { status: 404 })
    if (err instanceof SessionClosedError) return Response.json({ error: 'session_closed' }, { status: 409 })
    if (err instanceof PaymentUnavailableError) return Response.json({ error: 'payment_unavailable' }, { status: 503 })
    Sentry.captureException(err)
    return Response.json({ error: 'payment_unavailable' }, { status: 500 })
  }
}
