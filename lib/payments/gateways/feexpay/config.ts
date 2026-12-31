import { FailureReason } from '@/lib/payments/types'
import type { NormalizedStatus } from '@/lib/payments/gateway'

// Live only (decisions of 21 and 24 Dec). Test keys (test_...) are refused.
export const FEEXPAY_API_BASE_URL = 'https://api-v2.feexpay.me/api'
export const FEEXPAY_LIVE_KEY_PREFIX = 'fp_'

// Direct payment: POST /transactions/public/requesttopay/{method}, method =
// gateway_methods.gateway_method_code (mtn, moov, celtiis_bj...).
export const FEEXPAY_METHOD_PATTERN = /^[a-z0-9_]+$/

// V1: XOF only for FeexPay (decision of 24 Dec), checked BEFORE the call —
// the request carries no currency, FeexPay deduces it from the method.
export const FEEXPAY_SUPPORTED_CURRENCY = 'XOF'

// The request answered in 2.6 s live. Past the limit the outcome is uncertain
// (the phone may be ringing): never an endless wait, never a second call.
export const FEEXPAY_REQUEST_TIMEOUT_MS = 20_000
export const FEEXPAY_READ_TIMEOUT_MS = 10_000

// Statuses of the documentation; PENDING and SUCCESSFUL seen live (24 Dec).
// Read ONLY from an HTTP 200 whose reference matches: an unknown reference
// answers HTTP 404 with `status: "FAILED"` in its body, which is no failure.
export const FEEXPAY_STATUS_MAP: Readonly<Record<string, NormalizedStatus['status']>> = {
  PENDING: 'processing',
  'IN PENDING STATE': 'processing',
  SUCCESSFUL: 'succeeded',
  FAILED: 'failed',
}

// `reason` of a failed payment, or `code` of a refused request. Unmapped codes
// fall back to `unknown` and are reported to Sentry, to be added here and to
// the table of AGENTS.md.
export const FEEXPAY_FAILURE_CODES: Readonly<Record<string, FailureReason>> = {
  PAYER_NOT_FOUND: FailureReason.invalid_number, // observed live, 24 Dec 2026 (MTN Benin); mapping decided by Amen
  LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED: FailureReason.insufficient_balance, // observed live, 29 Dec 2026 (MTN Benin, 500 000 F); also covers a reached limit (decision of 29 Dec)
  COULD_NOT_PERFORM_TRANSACTION: FailureReason.unknown, // observed live, 29 Dec 2026 (MTN Benin, refused on the phone); too vague for user_cancelled (decision of 29 Dec)
  ERR_INVALID_PHONE_NUMBER: FailureReason.invalid_number, // docs, not observed
}
