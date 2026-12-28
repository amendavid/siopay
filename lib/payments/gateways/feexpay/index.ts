import * as Sentry from '@sentry/nextjs'
import { z } from 'zod'
import { maskPersonalData } from '@/lib/observability/safe-error'
import { createServerClient } from '@/lib/db/client'
import { decryptJson, fromBytea } from '@/lib/crypto/encrypt'
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
import { logAttemptAnomaly, logGatewayAnomaly } from '@/lib/payments/gateway-journal'
import type { GatewayRefusal, NormalizedStatus, PaymentGateway, ReferenceSearch, SingleCallParams } from '@/lib/payments/gateway'
import type { FailureReason, Money } from '@/lib/payments/types'
import {
  FEEXPAY_API_BASE_URL,
  FEEXPAY_FAILURE_CODES,
  FEEXPAY_LIVE_KEY_PREFIX,
  FEEXPAY_METHOD_PATTERN,
  FEEXPAY_READ_TIMEOUT_MS,
  FEEXPAY_REQUEST_TIMEOUT_MS,
  FEEXPAY_STATUS_MAP,
  FEEXPAY_SUPPORTED_CURRENCY,
} from './config'

const GATEWAY_NAME = 'feexpay'
const CODE = /^[A-Z][A-Z0-9_]{0,99}$/

export class FeexPayApiError extends Error {
  name = 'FeexPayApiError'
  /** What FeexPay said, masked — test page only. Not enumerable, never logged. */
  declare readonly refusal: GatewayRefusal | null
  constructor(
    message: string,
    readonly status?: number,
    refusal: GatewayRefusal | null = null,
  ) {
    super(message)
    Object.defineProperty(this, 'refusal', { value: refusal, enumerable: false })
  }
}

/** Refused here, before any request: nothing can have reached the phone. */
function notSent(message: string): Error {
  return Object.assign(new FeexPayApiError(message), { notSent: true })
}

// Live keys only: a test key (test_...) does not start with fp_.
const CredentialsSchema = z.object({
  api_key: z.string().startsWith(FEEXPAY_LIVE_KEY_PREFIX).min(FEEXPAY_LIVE_KEY_PREFIX.length + 1),
  shop_id: z.string().min(1),
})
export type FeexPayCredentials = z.infer<typeof CredentialsSchema>

// Shapes seen live on 24 Dec 2026 for MTN Benin (__tests__/fixtures). Only what
// is used. callback_info is not echoed by every method (docs): checked when
// present, never required.
const RequestSchema = z.object({ reference: z.string().trim().min(1), callback_info: z.unknown().optional() })
const PaymentSchema = z.object({
  reference: z.string().trim().min(1),
  amount: z.number(),
  // Optional HERE so that a missing one is reported as such, then refused.
  currency: z.string().nullish(),
  shop: z.string().nullish(),
  callback_info: z.unknown().optional(),
  status: z.string(),
  reason: z.string().nullish(),
})
type Payment = z.infer<typeof PaymentSchema>

export function normalizeFeexPayFailureReason(rawCode: string): FailureReason {
  const mapped = FEEXPAY_FAILURE_CODES[rawCode]
  if (mapped) return mapped
  // A free text could quote the buyer: only code-shaped values are repeated.
  Sentry.captureMessage(`Unmapped FeexPay failure code: ${CODE.test(rawCode) ? rawCode : '(not a code)'}`, { level: 'warning' })
  return 'unknown'
}

/** "No special characters", 40 characters at most (docs): accents removed, letters, digits and spaces kept. */
function plainDescription(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
    .slice(0, 40)
    .trim()
}

/** Any link in an answer, whatever its field: a direct payment is not supposed to have one. */
function carriesUrl(body: unknown): boolean {
  return !!body && typeof body === 'object' && Object.values(body).some((v) => typeof v === 'string' && /^\s*https?:\/\//i.test(v))
}

interface CreateOptions {
  credentialId: string
  credentials: FeexPayCredentials
  fetch?: typeof fetch
}

export function createFeexPayGateway({ credentialId, credentials, fetch: fetchImpl = fetch }: CreateOptions): PaymentGateway {
  function refusalFrom(status: number, body: unknown): GatewayRefusal {
    const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    // Validation errors: `message` can be an array of strings (docs).
    const words = (Array.isArray(b.message) ? b.message : [b.message]).filter((m): m is string => typeof m === 'string').join(' ; ')
    const masked = maskPersonalData(words.split(credentials.api_key).join('[clé]').split(credentials.shop_id).join('[boutique]'))
    return {
      httpStatus: status,
      code: typeof b.code === 'string' && CODE.test(b.code) ? b.code : null,
      message: masked ? masked.slice(0, 300) : null,
      fields: [],
    }
  }

  async function request(label: string, path: string, init: RequestInit): Promise<{ httpStatus: number; body: unknown }> {
    const headers = new Headers({ Authorization: `Bearer ${credentials.api_key}`, Accept: 'application/json' })
    if (init.body) headers.set('Content-Type', 'application/json')
    // Never follow a redirect: it could send a payment request twice.
    const res = await fetchImpl(`${FEEXPAY_API_BASE_URL}${path}`, { ...init, headers, redirect: 'error' })
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null)
      throw new FeexPayApiError(`FeexPay ${label} failed: HTTP ${res.status}`, res.status, refusalFrom(res.status, body))
    }
    return { httpStatus: res.status, body: await res.json() }
  }

  async function readPayment(label: string, path: string): Promise<Payment> {
    const { httpStatus, body } = await request(label, path, { method: 'GET', signal: AbortSignal.timeout(FEEXPAY_READ_TIMEOUT_MS) })
    const parsed = PaymentSchema.safeParse(body)
    if (!parsed.success) throw new FeexPayApiError(`Unexpected FeexPay ${label} response shape`, httpStatus)
    return parsed.data
  }

  /** Names of the checks that failed: amount (as requested, never debited), currency (mandatory) and the vendor's shop. */
  function differences(payment: Payment, expected: Money): string[] {
    return [
      ...(payment.amount === expected.amount ? [] : ['amount']),
      ...(payment.currency ? (payment.currency === expected.currency ? [] : ['currency']) : ['currency_missing']),
      ...(payment.shop === credentials.shop_id ? [] : ['shop']),
    ]
  }

  return {
    name: GATEWAY_NAME,
    publicKey: null, // no widget

    // FeexPay has no separate creation and capture: one call does both.
    async initiatePayment() {
      throw notSent('FeexPay has no separate payment creation')
    },
    async captureDirect() {
      throw notSent('FeexPay has no separate capture')
    },

    singleCall: {
      async requestPayment({ transactionId, money, description, gatewayMethodCode, phone }: SingleCallParams): Promise<{ externalId: string }> {
        if (money.currency !== FEEXPAY_SUPPORTED_CURRENCY) throw notSent('FeexPay payment refused locally: currency not supported')
        if (!FEEXPAY_METHOD_PATTERN.test(gatewayMethodCode)) throw notSent('FeexPay payment refused locally: invalid method identifier')
        if (!/^[0-9]+$/.test(phone.number)) throw notSent('FeexPay payment refused locally: malformed phone number')

        const plain = plainDescription(description)
        const { httpStatus, body } = await request('payment request', `/transactions/public/requesttopay/${gatewayMethodCode}`, {
          method: 'POST',
          signal: AbortSignal.timeout(FEEXPAY_REQUEST_TIMEOUT_MS),
          body: JSON.stringify({
            shop: credentials.shop_id,
            amount: money.amount,
            phoneNumber: phone.number,
            ...(plain ? { description: plain } : {}),
            callback_info: transactionId,
          }),
        })
        const parsed = RequestSchema.safeParse(body)
        // A link means this method expects a redirection, not a direct payment:
        // never followed nor sent to the browser, but journaled — without the
        // link, which can name the shop or the buyer (28 Dec).
        if (carriesUrl(body)) {
          const externalId = parsed.success ? parsed.data.reference : null
          logGatewayAnomaly('unexpected_payment_url', { gateway: GATEWAY_NAME, method: gatewayMethodCode, httpStatus, gatewayErrorCode: null, transactionId, externalId })
          Sentry.captureMessage('FeexPay direct payment answered with a link', { level: 'warning', extra: { method: gatewayMethodCode, httpStatus, transactionId, externalId } })
        }
        // A 2xx status on these errors: uncertain, the phone may be ringing.
        if (!parsed.success) throw new FeexPayApiError('Unexpected FeexPay payment request response shape', httpStatus)
        const echoed = parsed.data.callback_info
        if (echoed != null && echoed !== transactionId) throw new FeexPayApiError('FeexPay echoed an unexpected callback_info', httpStatus)
        return { externalId: parsed.data.reference }
      },

      async findReference({ transactionId, money }): Promise<ReferenceSearch> {
        let payment: Payment
        try {
          payment = await readPayment('search', `/transactions/public/single/status/${encodeURIComponent(transactionId)}?by=callback_info`)
        } catch (err) {
          // Only this exact answer means "nothing exists"; anything else is unknown.
          if (err instanceof FeexPayApiError && err.status === 404 && err.refusal?.code === 'NOT_FOUND') return { result: 'none' }
          throw err
        }
        const different = [...(payment.callback_info === transactionId ? [] : ['callback_info']), ...differences(payment, money)]
        if (different.length > 0) {
          Sentry.captureMessage('FeexPay payment found but not attached: it does not match the attempt', {
            level: 'error',
            extra: { transactionId, externalId: payment.reference, different },
          })
          await logAttemptAnomaly('status_unreadable', { gateway: GATEWAY_NAME, httpStatus: 200, gatewayErrorCode: null, fields: different, transactionId, externalId: payment.reference })
          return { result: 'mismatch' }
        }
        return { result: 'found', externalId: payment.reference }
      },
    },

    async getTransactionStatus(externalId: string): Promise<NormalizedStatus | null> {
      // Expected amount, scoped to this credential. Unknown → no outbound call.
      const local = await findTransactionByExternalId(externalId, credentialId)
      if (!local) return null

      const anomaly = { gateway: GATEWAY_NAME, httpStatus: 200, transactionId: local.id, externalId }
      const payment = await readPayment('status', `/transactions/public/single/status/${encodeURIComponent(externalId)}`)
      const expected: Money = { amount: Number(local.amount), currency: local.currency }
      const different = [...(payment.reference === externalId ? [] : ['reference']), ...differences(payment, expected)]
      if (different.length > 0) {
        Sentry.captureMessage('FeexPay payment mismatch — status not applied', {
          level: 'error',
          extra: { transactionId: local.id, externalId, different },
        })
        await logAttemptAnomaly('status_unreadable', { ...anomaly, gatewayErrorCode: null, fields: different })
        return null
      }

      const status = FEEXPAY_STATUS_MAP[payment.status]
      if (!status) {
        Sentry.captureMessage('Unexpected FeexPay status — not applied', {
          level: 'error',
          extra: { transactionId: local.id, externalId, status: maskPersonalData(payment.status).slice(0, 50) },
        })
        await logAttemptAnomaly('status_unreadable', { ...anomaly, gatewayErrorCode: payment.status, fields: ['status'] })
        return null
      }
      if (status === 'failed') {
        if (payment.reason && !FEEXPAY_FAILURE_CODES[payment.reason]) {
          await logAttemptAnomaly('unknown_failure_code', { ...anomaly, gatewayErrorCode: payment.reason })
        }
        return { status, money: expected, failureReason: payment.reason ? normalizeFeexPayFailureReason(payment.reason) : 'unknown' }
      }
      return { status, money: expected }
    },

    normalizeFailureReason: normalizeFeexPayFailureReason,
  }
}

/** Builds a FeexPay gateway from a gateway_credentials row — never from an env var. */
export async function loadFeexPayGateway(gatewayCredentialId: string, opts: { fetch?: typeof fetch } = {}): Promise<PaymentGateway> {
  const db = createServerClient()
  const { data, error } = await db
    .from('gateway_credentials')
    .select('id, gateway, status, credentials_encrypted')
    .eq('id', gatewayCredentialId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new Error(`gateway_credentials ${gatewayCredentialId} not found`)
  if (data.gateway !== GATEWAY_NAME) throw new Error(`gateway_credentials ${gatewayCredentialId} is not a FeexPay credential`)
  if (data.status !== 'active') throw new Error(`gateway_credentials ${gatewayCredentialId} is not active`)

  const credentials = CredentialsSchema.safeParse(await decryptJson(fromBytea(data.credentials_encrypted)))
  // Never the values, nor zod's message.
  if (!credentials.success) throw new Error(`gateway_credentials ${gatewayCredentialId} has invalid FeexPay credentials (shape, or not a live key)`)
  return createFeexPayGateway({ credentialId: gatewayCredentialId, credentials: credentials.data, fetch: opts.fetch })
}
