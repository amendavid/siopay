import * as Sentry from '@sentry/nextjs'
import {
  CaptureFailedError,
  PaymentUnavailableError,
  SessionClosedError,
  SessionNotFoundError,
  type PaymentResult,
} from './checkout-payment'

/** HTTP answer for a reopen / new-attempt result. */
export function paymentResponse(result: PaymentResult): Response {
  if (result.kind === 'already_paid') return Response.json({ alreadyPaid: true })
  if (result.kind === 'new_attempt_required') return Response.json({ error: 'new_attempt_required' }, { status: 409 })
  // Direct capture: the buyer confirms on the phone; nothing else to send.
  if (result.kind === 'awaiting_confirmation') return Response.json({ awaitingConfirmation: true })
  // Exactly these three fields reach the browser: the widget is opened with
  // the gateway transaction id alone (an amount would make FedaPay create its
  // own transaction), the vendor's public key, and the environment decided
  // server-side from the vendor's credentials.
  return Response.json({ transactionId: result.transactionId, publicKey: result.publicKey, environment: result.environment })
}

/** Generic error codes only: messages may carry ids, never meant for the browser. */
export function paymentErrorResponse(err: unknown): Response {
  if (err instanceof SessionNotFoundError) return Response.json({ error: 'session_not_found' }, { status: 404 })
  if (err instanceof SessionClosedError) return Response.json({ error: 'session_closed' }, { status: 409 })
  if (err instanceof PaymentUnavailableError) return Response.json({ error: 'payment_unavailable' }, { status: 503 })
  // Already reported to Sentry with its ids where it happened; never retried.
  if (err instanceof CaptureFailedError) return Response.json({ error: 'capture_failed' }, { status: 502 })
  Sentry.captureException(err)
  return Response.json({ error: 'payment_unavailable' }, { status: 500 })
}
