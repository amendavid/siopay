import { FailureReason } from '@/lib/payments/types'
import type { NormalizedStatus } from '@/lib/payments/gateway'

// Live only (decision of 21 Dec): SioPay never builds for a gateway test mode.
export const FEDAPAY_API_BASE_URL = 'https://api.fedapay.com/v1'

// Direct capture ("paiement sans redirection", FedaPay guide "Gestion des
// collectes"): POST {FEDAPAY_API_BASE_URL}/{mode}, mode = the method's
// identifier (gateway_methods.gateway_method_code: mtn_open, moov...). NOT
// /transactions/{mode}: that path, shown on the "Send payment" reference page,
// answered HTTP 404 live (21 Dec). A mode is a plain identifier, and never the
// name of another FedaPay resource (above all `payouts`, a debit).
export const FEDAPAY_MODE_PATTERN = /^[a-z0-9_]+$/
export const FEDAPAY_RESOURCES_NOT_MODES = ['transactions', 'payouts', 'customers'] as const

// Key prefixes of FedaPay's test mode, as documented by FedaPay (plugins and
// "API keys" pages: pk_sandbox_..., sk_sandbox_...). Such keys are refused.
export const FEDAPAY_SANDBOX_KEY_PREFIXES = ['pk_sandbox_', 'sk_sandbox_'] as const

// Live key prefixes (decision of 21 Dec: live only). FedaPay documents
// sk_live_ for the live secret key; pk_live_ is the matching public prefix
// given by Amen, seen on his live account.
export const FEDAPAY_LIVE_KEY_PREFIXES = { publicKey: 'pk_live_', secretKey: 'sk_live_' } as const

// Divisor between FedaPay's `amount` and the currency's major unit
// (`currency.div`, returned with ?include=currency). Only 1 is supported —
// confirmed for XOF against the live API (27 Sept 2026). A currency with
// another divisor makes getTransactionStatus throw instead of comparing
// amounts in different units (see index.ts).
export const FEDAPAY_SUPPORTED_CURRENCY_DIV = 1

// Upper bound of the direct capture call. Past it, the outcome is uncertain
// (the prompt may have been sent): never an endless wait, never a retry.
export const FEDAPAY_CAPTURE_TIMEOUT_MS = 20_000

// FedaPay transaction statuses (docs "Collects management"). `refunded` is
// deliberately absent: no refund state in V1 (PRD §4) — it surfaces as an
// UnexpectedGatewayStatusError, never silently mapped.
export const FEDAPAY_STATUS_MAP: Readonly<Record<string, NormalizedStatus['status']>> = {
  pending: 'processing',
  approved: 'succeeded',
  transferred: 'succeeded', // funds moved to the merchant balance, after approved
  declined: 'failed',
  canceled: 'failed',
  expired: 'failed', // definitive at FedaPay: the buyer never completed the payment
}

// Keys are either a `last_error_code` value or, when FedaPay sends none, the
// failed status itself. FedaPay does not publish its last_error_code values:
// unmapped codes fall back to `unknown` and are reported to Sentry so real
// codes (e.g. insufficient balance, from the S4 real-money retry test) can be
// added here.
//
// À CONFIRMER EN RÉEL (session de test avec Amen) : cette correspondance est
// tirée de la doc, elle-même contradictoire (solde insuffisant attribué tantôt
// à canceled, tantôt à declined). Inchangée tant que les statuts et
// last_error_code réels d'un solde insuffisant, d'un refus de PIN, d'une
// demande expirée et d'un numéro invalide n'ont pas été observés.
export const FEDAPAY_FAILURE_CODES: Readonly<Record<string, FailureReason>> = {
  declined: FailureReason.user_cancelled, // docs: voluntary or accidental interruption by the customer
  expired: FailureReason.operator_timeout,
  canceled: FailureReason.unknown, // docs lump insufficient funds with other issues
}
