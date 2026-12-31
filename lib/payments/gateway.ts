import { maskPersonalData } from '@/lib/observability/safe-error'
import type { FailureReason, Money } from './types'

// Contract every payment gateway implements (PRD §4 "Abstraction des
// passerelles"). Business code receives a PaymentGateway, never imports an
// implementation directly. Two ways to start a payment (decision of 24 Dec),
// declared as DATA per gateway and strategy (gateway_strategies, 0040):
//   create_then_capture: initiatePayment, then the widget, the gateway's hosted
//     page, or captureDirect;
//   single_call: one request does everything (`singleCall`).
//
// No verifyWebhookSignature / parseWebhookPayload here, unlike the first draft
// in PLAN.md S4: since S3 the webhook is only a trigger, never a source of
// truth. Reference extraction lives in webhook-schemas.ts; the real status
// always comes from getTransactionStatus().

export interface InitiateParams {
  /** Our transactions.id — sent to the gateway so the payment is traceable. */
  transactionId: string
  money: Money
  description: string
  customer: {
    email: string
    firstName?: string
    lastName?: string
    /** As typed by the buyer, for a gateway that requires it. Never stored nor logged. */
    fullName?: string
    phone?: { number: string; country: string }
  }
  /** Where the gateway sends the buyer back after payment (redirect strategy only). */
  callbackUrl?: string
  /** What the buyer may pay with, as gateway identifiers: the method chosen, or every one offered on the hosted page. */
  gatewayMethodCodes?: string[]
  /** No method was chosen: the buyer picks one on the gateway's hosted page. */
  onHostedPage?: boolean
  /** Our webhook address, for a gateway that takes it with each payment. Null when this deployment does not know its own address. */
  webhookUrl?: string | null
  /** Our page the buyer comes back to; it believes nothing from its URL. */
  returnUrl?: string | null
}

export interface PaymentInitResult {
  /** Gateway-side reference, stored as transactions.external_id. */
  externalId: string
  /** Hosted payment page. Read for the redirect strategy only: null there means that captureDirect gives the link. */
  paymentUrl: string | null
  // Bearer-like secret for this one payment: lives only in the request that
  // created it — never stored, logged, or sent to the browser.
  paymentToken: string | null
}

/**
 * `reportedMethod`: the payment method identifier the gateway reports, raw
 * (FedaPay: `mode`). Informational only — never used to validate a payment.
 */
export type NormalizedStatus =
  | { status: 'processing'; money: Money; reportedMethod?: string }
  | { status: 'succeeded'; money: Money; reportedMethod?: string }
  | { status: 'failed'; money: Money; failureReason: FailureReason; reportedMethod?: string }

/**
 * Where the buyer goes to pay, as the gateway sent it: checked by
 * acceptPaymentLinks before anything reaches the browser. `mobileUrl` opens an
 * application on the phone; `url` then suits a computer (e.g. a QR code).
 */
export interface GatewayLinks {
  url: string | null
  mobileUrl?: string | null
}

export interface DirectCaptureParams {
  externalId: string
  /** From initiatePayment, in memory within the same request — never stored. */
  paymentToken: string
  /** The method's identifier at the gateway (gateway_methods.gateway_method_code). */
  gatewayMethodCode: string
  phone?: { number: string; country: string }
  /** For a gateway that requires them at capture. Never logged. */
  customer?: { name: string; email: string }
}

/**
 * What is kept of a gateway's refusal (4xx). Never its free text (decision of
 * 29 Dec): a sentence can quote the buyer in any form, and no mask catches
 * them all (an 8-digit number, a name, our own transaction id).
 */
export interface GatewayRefusal {
  httpStatus: number
  /** The gateway's own error code, when it sends one. */
  code: string | null
  /** NAMES of the refused fields, for the journal. */
  fields: string[]
}

/** The only two facts of a refusal the TEST PAGE receives (decision of 29 Dec) — never the real checkout. */
export type TestDiagnostic = Pick<GatewayRefusal, 'httpStatus' | 'code'>

export function testDiagnosticOf(err: unknown): TestDiagnostic | null {
  const refusal = gatewayRefusalOf(err)
  return refusal && { httpStatus: refusal.httpStatus, code: refusal.code }
}

const ERROR_CODE = /^[A-Za-z]+(?:_[A-Za-z0-9]+)*$/

/** An error code sent by a gateway, or null if it is not shaped like one (sentence, number, key, UUID). */
export function errorCode(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 100 || !ERROR_CODE.test(value)) return null
  return /\d{4}/.test(value) || maskPersonalData(value) !== value ? null : value
}

/** The refusal a gateway error carries, if any (gateway errors expose it as `refusal`). */
export function gatewayRefusalOf(err: unknown): GatewayRefusal | null {
  if (!err || typeof err !== 'object' || !('refusal' in err)) return null
  const refusal = err.refusal
  return refusal && typeof refusal === 'object' && 'httpStatus' in refusal ? (refusal as GatewayRefusal) : null
}

/** One request that creates the payment AND rings the buyer's phone. */
export interface SingleCallParams {
  /** Our transactions.id: sent along, the only way back to a payment whose reference was lost. */
  transactionId: string
  money: Money
  description: string
  /** The method's identifier at the gateway (gateway_methods.gateway_method_code). */
  gatewayMethodCode: string
  phone: { number: string; country: string }
}

/**
 * - `found`: a payment carries our id and matches the attempt in every respect
 *   (our id, amount, currency, vendor account); `status` is what the SAME
 *   authenticated answer says of it, null when it is not a known status;
 * - `none`: the gateway states that no payment carries our id;
 * - `mismatch`: one carries our id but differs (already alerted): never attached.
 */
export type ReferenceSearch = { result: 'found'; externalId: string; status: NormalizedStatus['status'] | null } | { result: 'none' } | { result: 'mismatch' }

export interface SingleCallPayments {
  /** Rings a real phone — called once per attempt, never resent, whatever the outcome. */
  requestPayment(params: SingleCallParams): Promise<{ externalId: string }>
  /** Authenticated search by our id. Throws when the gateway gives no clear answer. */
  findReference(params: { transactionId: string; money: Money }): Promise<ReferenceSearch>
}

export interface PaymentGateway {
  /** Registry key, matches gateways.code and the [gateway] URL segment. */
  readonly name: string
  /** The vendor's own browser-safe key for the widget, from its credentials; null if absent. */
  readonly publicKey: string | null
  initiatePayment(params: InitiateParams): Promise<PaymentInitResult>
  /**
   * Direct capture: asks the buyer's phone to confirm the payment. Sends a
   * real prompt — called once per attempt, never retried, never on reopen.
   * With the redirect strategy, the same single call gives the link(s) to open
   * instead; nothing is returned otherwise.
   */
  captureDirect(params: DirectCaptureParams): Promise<GatewayLinks | void>
  /** Only for a gateway declared `single_call` for at least one strategy. */
  readonly singleCall?: SingleCallPayments
  /**
   * Authenticated status lookup — the same call serves webhook and polling.
   * Returns null when no trustworthy status can be produced (unknown reference,
   * unexpected gateway status, amount mismatch) — always alongside a Sentry
   * alert, never silently.
   */
  getTransactionStatus(externalId: string): Promise<NormalizedStatus | null>
  normalizeFailureReason(rawCode: string): FailureReason
}
