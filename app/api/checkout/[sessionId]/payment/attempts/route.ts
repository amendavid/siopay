import { z } from 'zod'
import { startNewAttempt } from '@/lib/payments/checkout-payment'
import { paymentErrorResponse, paymentResponse } from '@/lib/payments/checkout-response'
import { checkRateLimit } from '@/lib/rate-limit'

const RATE_LIMIT = { windowMs: 60_000, max: 20 }
const SessionId = z.uuid()
// Only the click's intent key is read from the body; anything else the
// browser sends (amount, status, ids) is ignored.
const Body = z.object({ attemptKey: z.uuid() })

/**
 * NEW ATTEMPT for one "Pay" click. The browser generates attemptKey per click
 * and resends the same value if that click is sent twice.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!checkRateLimit(`checkout-attempt:${ip}`, RATE_LIMIT)) return new Response(null, { status: 429 })

  const sessionId = SessionId.safeParse((await params).sessionId)
  if (!sessionId.success) return Response.json({ error: 'invalid_session' }, { status: 400 })

  const body = Body.safeParse(await request.json().catch(() => null))
  if (!body.success) return Response.json({ error: 'invalid_attempt_key' }, { status: 400 })

  try {
    return paymentResponse(await startNewAttempt(sessionId.data, body.data.attemptKey))
  } catch (err) {
    return paymentErrorResponse(err)
  }
}
