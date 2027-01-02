import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { handleGatewayWebhook, type WebhookOutcome } from '@/lib/payments/webhook'
import { consumeRateLimit } from '@/lib/rate-limit'
import { parseIncomingWebhook } from '@/lib/payments/webhook-schemas'
// Registers every gateway's webhook schema (also used before any verification).
import '@/lib/payments/gateways'
import { emitPaymentEvent, loggedReference, logWebhookDecision as logDecision } from '@/lib/payments/webhook-journal'

// Rate limit (decision of 22 Dec): 600 webhooks per minute per IP. In
// production the webhooks of ALL vendors come from the same FedaPay IPs, so a
// per-IP cap is a global cap — set far above the expected volume. Over it the
// webhook is NOT processed (no GET) but still answered 200: a 429 would make
// FedaPay resend it up to 9 times. Polling takes over; the per-transaction
// anti-rafale stays the main protection.
const RATE_LIMIT = { windowMs: 60_000, max: 600 }
const GATEWAY_CODE = /^[a-z0-9_]{1,32}$/

/** Far above a gateway notification: past it, the body is not read any further. */
const MAX_FORM_BYTES = 64 * 1024

const isForm = (request: Request) => /^application\/x-www-form-urlencoded\b/i.test(request.headers.get('content-type') ?? '')

/** Form body (PayDunya, 31 Dec), read piece by piece so that its size is bounded whatever it announces. Throws past the limit. */
async function readForm(request: Request): Promise<Record<string, string>> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > MAX_FORM_BYTES) {
      await reader?.cancel()
      throw new Error('Form body too large')
    }
    chunks.push(part.value)
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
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

  // Any unreadable body → 200 (noise, not our problem).
  let rawBody: unknown
  try {
    rawBody = isForm(request) ? { form: await readForm(request) } : await request.json()
  } catch {
    logDecision(gateway, { decision: 'ignored_unknown', externalId: null, eventName: null })
    return new Response(null, { status: 200 })
  }

  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  const limit = consumeRateLimit(`webhook:${ip}`, RATE_LIMIT)
  if (!limit.allowed) {
    // Not processed: no DB read, no GET. The reference was never looked up:
    // fingerprint only (decision of 29 Dec).
    const ref = parseIncomingWebhook(gateway, rawBody)
    const ids = { externalId: ref?.externalId ?? null, eventName: ref?.eventName ?? null }
    logDecision(gateway, { decision: 'rate_limited', ...ids })
    if (limit.count === RATE_LIMIT.max + 1) {
      Sentry.captureMessage('Webhook rate limit exceeded: webhooks not processed, polling takes over', {
        level: 'warning',
        extra: { gateway: GATEWAY_CODE.test(gateway) ? gateway : 'invalid', ...loggedReference('rate_limited', ids.externalId), count: limit.count, max: RATE_LIMIT.max, windowMs: RATE_LIMIT.windowMs },
      })
    }
    return new Response(null, { status: 200 })
  }

  let result: WebhookOutcome
  try {
    result = await handleGatewayWebhook(gateway, rawBody)
  } catch (err) {
    Sentry.captureException(safeError(err))
    logDecision(gateway, { decision: 'error', errorName: err instanceof Error ? err.name : 'UnknownError', externalId: null, eventName: null })
    return new Response(null, { status: 200 })
  }
  logDecision(gateway, result)

  // Analytics event for a VERIFIED outcome only (never turns the 200 into an error).
  if (result.decision === 'status_written') await emitPaymentEvent(result)
  return new Response(null, { status: 200 })
}
