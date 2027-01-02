import { z } from 'zod'
import { startNewAttempt, type AttemptChoice } from '@/lib/payments/checkout-payment'
import { paymentErrorResponse, paymentResponse } from '@/lib/payments/checkout-response'
import { checkRateLimit } from '@/lib/rate-limit'
import { timed } from '@/lib/checkout/timing'

const RATE_LIMIT = { windowMs: 60_000, max: 20 }
const SessionId = z.uuid()
// Only these fields are read from the body; anything else the browser sends
// (amount, status, strategy, ids) is ignored. The capture strategy is decided
// server-side (resolveCaptureStrategy), never by the browser.
const Body = z.object({
  attemptKey: z.uuid(),
  paymentMethodId: z.uuid().optional(),
  phone: z
    .object({
      number: z.string().regex(/^\+?[0-9]{6,15}$/),
      country: z.string().regex(/^[A-Za-z]{2}$/),
    })
    .optional(),
  /** Asked for by some gateways. Passed on, never stored nor logged. */
  customerName: z.string().trim().min(2).max(100).optional(),
})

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
  if (!body.success) {
    const keyInvalid = body.error.issues.some((issue) => issue.path.length === 0 || issue.path[0] === 'attemptKey')
    return Response.json({ error: keyInvalid ? 'invalid_attempt_key' : 'invalid_payment_choice' }, { status: 400 })
  }

  const { attemptKey, paymentMethodId, phone, customerName } = body.data
  const choice: AttemptChoice = {
    ...(paymentMethodId ? { paymentMethodId } : {}),
    ...(phone ? { phone } : {}),
    ...(customerName ? { customerName } : {}),
  }

  try {
    return paymentResponse(await timed('payment_attempt', () => startNewAttempt(sessionId.data, attemptKey, {}, choice)))
  } catch (err) {
    return paymentErrorResponse(err)
  }
}
