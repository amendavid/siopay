import { z } from 'zod'
import { reopenPayment } from '@/lib/payments/checkout-payment'
import { paymentErrorResponse, paymentResponse } from '@/lib/payments/checkout-response'
import { checkRateLimit } from '@/lib/rate-limit'

const RATE_LIMIT = { windowMs: 60_000, max: 20 }
const SessionId = z.uuid()

/**
 * REOPEN the current attempt of a checkout session (e.g. page reload). Never
 * creates an attempt. The request body is never read: amount, description and
 * status come from our database and the gateway, never from the browser.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!checkRateLimit(`checkout-reopen:${ip}`, RATE_LIMIT)) return new Response(null, { status: 429 })

  const parsed = SessionId.safeParse((await params).sessionId)
  if (!parsed.success) return Response.json({ error: 'invalid_session' }, { status: 400 })

  try {
    return paymentResponse(await reopenPayment(parsed.data))
  } catch (err) {
    return paymentErrorResponse(err)
  }
}
