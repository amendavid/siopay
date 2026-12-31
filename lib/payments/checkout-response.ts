import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import {
  CaptureRejectedError,
  InitiationRejectedError,
  InvalidPhoneError,
  PaymentMethodUnavailableError,
  PaymentUnavailableError,
  SessionClosedError,
  SessionNotFoundError,
  type PaymentResult,
} from './checkout-payment'
import type { TestDiagnostic } from './gateway'

/** HTTP answer for a reopen / new-attempt result. */
export function paymentResponse(result: PaymentResult): Response {
  if (result.kind === 'already_paid') return Response.json({ alreadyPaid: true })
  // Nothing was sent (31 Dec). Not an error: an error would invite the buyer to pay again.
  if (result.kind === 'verification_in_progress') return Response.json({ verificationInProgress: true })
  // The normalised cause of a failed attempt goes with it (decision of 22 Dec) — never the gateway's text.
  if (result.kind === 'new_attempt_required') {
    return Response.json({ error: 'new_attempt_required', ...(result.failureReason ? { failureReason: result.failureReason } : {}) }, { status: 409 })
  }
  // Direct capture: the buyer confirms on the phone; nothing else to send.
  if (result.kind === 'awaiting_confirmation') return Response.json({ awaitingConfirmation: true })
  // Redirection (31 Dec): the checked links only. The browser opens the one that suits the device.
  if (result.kind === 'redirect') return Response.json({ redirect: { url: result.links.url, mobileUrl: result.links.mobileUrl } })
  // Exactly these three fields reach the browser: the widget is opened with
  // the gateway transaction id alone (an amount would make FedaPay create its
  // own transaction), the vendor's public key, and the environment — always
  // live, fixed by the server (decision of 21 Dec). OUR transaction id never
  // reaches the browser (decision of 24 Dec), hence the explicit name.
  return Response.json({ gatewayTransactionId: result.gatewayTransactionId, publicKey: result.publicKey, environment: result.environment })
}

/** Generic error codes only: messages may carry ids, never meant for the browser. */
export function paymentErrorResponse(err: unknown): Response {
  if (err instanceof SessionNotFoundError) return Response.json({ error: 'session_not_found' }, { status: 404 })
  if (err instanceof SessionClosedError) return Response.json({ error: 'session_closed' }, { status: 409 })
  if (err instanceof PaymentMethodUnavailableError) return Response.json({ error: 'method_unavailable' }, { status: 409 })
  if (err instanceof PaymentUnavailableError) return Response.json({ error: 'payment_unavailable' }, { status: 503 })
  if (err instanceof InvalidPhoneError) return Response.json({ error: 'invalid_phone' }, { status: 400 })
  // Clear refusal: nothing reached the phone, the UI may offer a new attempt
  // at once. Already reported to Sentry with its ids; never retried.
  // The HTTP status and error code are added for TEST sessions only (test page
  // diagnostic, 21 Dec) — never the gateway's words (29 Dec).
  if (err instanceof CaptureRejectedError) return Response.json(withTestDiagnostic('capture_rejected', err.testDiagnostic), { status: 422 })
  // Creation clearly refused: nothing exists at the gateway, a new attempt
  // (new reference) can be offered at once. Already reported to Sentry.
  if (err instanceof InitiationRejectedError) return Response.json(withTestDiagnostic('initiation_rejected', err.testDiagnostic), { status: 422 })
  Sentry.captureException(safeError(err))
  return Response.json({ error: 'payment_unavailable' }, { status: 500 })
}

function withTestDiagnostic(error: string, diagnostic: TestDiagnostic | null): { error: string; gatewayError?: TestDiagnostic } {
  return diagnostic ? { error, gatewayError: diagnostic } : { error }
}
