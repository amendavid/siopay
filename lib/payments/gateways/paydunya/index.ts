import * as Sentry from '@sentry/nextjs'
import { z } from 'zod'
import { createServerClient } from '@/lib/db/client'
import { decryptJson, fromBytea } from '@/lib/crypto/encrypt'
import { codeOrFingerprint } from '@/lib/observability/reference-fingerprint'
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
import { logAttemptAnomaly, logGatewayAnomaly } from '@/lib/payments/gateway-journal'
import type { DirectCaptureParams, GatewayLinks, GatewayRefusal, InitiateParams, NormalizedStatus, PaymentGateway, PaymentInitResult } from '@/lib/payments/gateway'
import type { FailureReason, Money } from '@/lib/payments/types'
import {
  PAYDUNYA_API_BASE_URL,
  PAYDUNYA_CAPTURE_TIMEOUT_MS,
  PAYDUNYA_CODES,
  PAYDUNYA_CREATE_TIMEOUT_MS,
  PAYDUNYA_KEYS_REFUSED,
  PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX,
  PAYDUNYA_METHODS,
  PAYDUNYA_MIN_AMOUNT,
  PAYDUNYA_OK,
  PAYDUNYA_READ_TIMEOUT_MS,
  PAYDUNYA_STATUS_MAP,
  PAYDUNYA_SUPPORTED_CURRENCY,
} from './config'

const GATEWAY_NAME = 'paydunya'
const STORE_NAME = 'SioPay' // mandatory; PayDunya's page shows the vendor's own account name

export class PayDunyaApiError extends Error {
  name = 'PayDunyaApiError'
  /** Status and named code of a refusal, never PayDunya's words. Not enumerable. */
  declare readonly refusal: GatewayRefusal | null
  /** PayDunya says it with HTTP 200 (see isKeyRefusal). */
  readonly keysRefused: boolean
  constructor(message: string, readonly status?: number, refusal: (GatewayRefusal & { keysRefused: boolean }) | null = null) {
    super(message)
    this.keysRefused = refusal?.keysRefused ?? false
    Object.defineProperty(this, 'refusal', { value: refusal && { httpStatus: refusal.httpStatus, code: refusal.code, fields: refusal.fields }, enumerable: false })
  }
}

/** Refused here, before any request. */
function notSent(message: string): Error {
  return Object.assign(new PayDunyaApiError(`PayDunya payment refused locally: ${message}`), { notSent: true })
}

// Live keys only: a test key (test_private_...) does not have this prefix.
const CredentialsSchema = z.object({
  master_key: z.string().min(1),
  private_key: z.string().startsWith(PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX).min(PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX.length + 1),
  token: z.string().min(1),
})
export type PayDunyaCredentials = z.infer<typeof CredentialsSchema>

const TOKEN = /^[A-Za-z0-9_-]{1,100}$/

// Shapes seen live on 31 Dec 2026 (__tests__/fixtures). Only what is used: the
// answers also carry a `hash` derived from the master key and the buyer's
// details, dropped here and never kept anywhere.
const InvoiceCreatedSchema = z.object({ response_text: z.string(), token: z.string().regex(TOKEN) })
const CaptureSchema = z.object({
  success: z.boolean(),
  url: z.string().nullish(),
  other_url: z.object({ om_url: z.string().nullish(), maxit_url: z.string().nullish() }).nullish().catch(null),
})
const InvoiceSchema = z.object({
  // Optional HERE so that what is missing is reported as such, then refused.
  invoice: z.object({ token: z.string().nullish(), total_amount_without_fees: z.unknown().optional() }),
  custom_data: z.unknown().optional(),
  mode: z.string().nullish(),
  status: z.string(),
  fail_reason: z.string().nullish().catch(null),
  // Filled once the buyer picked a method; not in the documentation.
  customer: z.object({ payment_method: z.string().nullish() }).nullish().catch(null),
})

/** An amount sent as a number (200) or as text ("200.00"): its exact value, null when unreadable. */
function exactAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  return typeof value === 'string' && /^\d{1,15}(\.\d{1,4})?$/.test(value.trim()) ? Number(value) : null
}

/** The refusal in an answer, whatever its HTTP status. An unknown code is split in pairs: bare digits are never repeated in our journal. */
function refusalFrom(httpStatus: number, body: unknown): GatewayRefusal & { keysRefused: boolean } {
  const raw = body && typeof body === 'object' ? (body as { response_code?: unknown }).response_code : null
  const code = typeof raw === 'string' && /^\d{2,4}$/.test(raw) ? (PAYDUNYA_CODES[raw] ?? `CODE_${raw.match(/\d{1,2}/g)!.join('_')}`) : null
  return { httpStatus, code, fields: [], keysRefused: raw === PAYDUNYA_KEYS_REFUSED }
}

/** Mobile Money failures come without a cause (documentation: `fail_reason` is for cards only). */
export function normalizePayDunyaFailureReason(rawCode: string): FailureReason {
  Sentry.captureMessage(`Unmapped PayDunya failure code: ${codeOrFingerprint(rawCode)}`, { level: 'warning' })
  return 'unknown'
}

interface CreateOptions {
  credentialId: string
  credentials: PayDunyaCredentials
  fetch?: typeof fetch
}

export function createPayDunyaGateway({ credentialId, credentials, fetch: fetchImpl = fetch }: CreateOptions): PaymentGateway {
  async function request(label: string, path: string, init: RequestInit): Promise<{ httpStatus: number; body: unknown }> {
    // Never follow a redirect: it could send a payment request twice.
    const res = await fetchImpl(`${PAYDUNYA_API_BASE_URL}${path}`, {
      ...init,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'PAYDUNYA-MASTER-KEY': credentials.master_key,
        'PAYDUNYA-PRIVATE-KEY': credentials.private_key,
        'PAYDUNYA-TOKEN': credentials.token,
      },
    })
    const body: unknown = await res.json().catch(() => null)
    if (!res.ok) throw new PayDunyaApiError(`PayDunya ${label} failed: HTTP ${res.status}`, res.status, refusalFrom(res.status, body))
    const refusal = refusalFrom(res.status, body)
    if (refusal.keysRefused) throw new PayDunyaApiError(`PayDunya ${label} failed: keys refused`, res.status, refusal)
    return { httpStatus: res.status, body }
  }

  /** Same, for the invoice endpoints: anything but response_code "00" is an error, with HTTP 200 too. */
  async function invoiceRequest(label: string, path: string, init: RequestInit): Promise<unknown> {
    const { httpStatus, body } = await request(label, path, init)
    if ((body as { response_code?: unknown } | null)?.response_code !== PAYDUNYA_OK) {
      throw new PayDunyaApiError(`PayDunya ${label} refused`, httpStatus, refusalFrom(httpStatus, body))
    }
    if (httpStatus !== 200) throw new PayDunyaApiError(`Unexpected PayDunya ${label} answer: HTTP ${httpStatus}`, httpStatus)
    return body
  }

  /** Our method for the one PayDunya names, e.g. wave_senegal (decision of 31 Dec). Unknown: a journal line, never an alert. */
  async function reportedMethod(raw: string | null | undefined, transactionId: string, externalId: string): Promise<{ reportedMethod?: string }> {
    if (!raw) return {}
    const code = raw.replaceAll('_', '-')
    if (PAYDUNYA_METHODS.has(code)) return { reportedMethod: code }
    await logAttemptAnomaly('unknown_reported_method', { gateway: GATEWAY_NAME, httpStatus: 200, gatewayErrorCode: raw, transactionId, externalId })
    return {}
  }

  return {
    name: GATEWAY_NAME,
    publicKey: null, // no widget

    async initiatePayment({ transactionId, money, description, customer, gatewayMethodCodes = [], onHostedPage, webhookUrl, returnUrl }: InitiateParams): Promise<PaymentInitResult> {
      if (money.currency !== PAYDUNYA_SUPPORTED_CURRENCY) throw notSent('currency not supported')
      if (money.amount < PAYDUNYA_MIN_AMOUNT) throw notSent('amount below the minimum')
      if (!webhookUrl || !returnUrl) throw notSent('this deployment does not know its own address')
      const methods = gatewayMethodCodes.map((code) => PAYDUNYA_METHODS.get(code))
      if (methods.length === 0 || methods.includes(undefined) || (!onHostedPage && methods.length !== 1)) throw notSent('unknown payment method')
      const onInvoicePage = onHostedPage || methods[0]?.capture === 'invoice_page'
      // Asked for by the capture that follows: an invoice nobody can pay is useless.
      if (!onInvoicePage && !customer.fullName) throw notSent('the name of the buyer is required')

      const body = await invoiceRequest('invoice creation', '/checkout-invoice/create', {
        method: 'POST',
        signal: AbortSignal.timeout(PAYDUNYA_CREATE_TIMEOUT_MS),
        body: JSON.stringify({
          // Always limited to what we offer, whatever the vendor ticked (31 Dec).
          invoice: { total_amount: money.amount, description, channels: gatewayMethodCodes },
          store: { name: STORE_NAME },
          custom_data: { transaction_id: transactionId },
          actions: { callback_url: webhookUrl, return_url: returnUrl, cancel_url: returnUrl },
        }),
      })
      const parsed = InvoiceCreatedSchema.safeParse(body)
      if (!parsed.success) throw new PayDunyaApiError('Unexpected PayDunya invoice creation response shape')
      const { token, response_text } = parsed.data
      // The page is given for a payment made there only: never with a direct
      // capture, which would leave two ways to pay the same invoice.
      return { externalId: token, paymentToken: token, paymentUrl: onInvoicePage ? response_text : null }
    },

    async captureDirect({ externalId, gatewayMethodCode, phone, customer }: DirectCaptureParams): Promise<GatewayLinks | void> {
      const method = PAYDUNYA_METHODS.get(gatewayMethodCode)
      if (method?.capture !== 'softpay') throw notSent('this method has no capture call')
      if (!customer?.name || !phone || !/^[0-9]+$/.test(phone.number)) throw notSent('name or phone missing')

      const { httpStatus, body } = await request('capture', `/softpay/${method.path}`, {
        method: 'POST',
        signal: AbortSignal.timeout(PAYDUNYA_CAPTURE_TIMEOUT_MS),
        body: JSON.stringify(method.body({ name: customer.name, email: customer.email, phone: phone.number, token: externalId })),
      })
      const parsed = CaptureSchema.safeParse(body)
      // A 2xx status on both errors: uncertain, the GET decides (31 Dec).
      if (!parsed.success) throw new PayDunyaApiError('Unexpected PayDunya capture response shape', httpStatus)
      if (!parsed.data.success) throw new PayDunyaApiError('PayDunya capture answered without success', httpStatus, refusalFrom(httpStatus, body))

      const { url, other_url } = parsed.data
      if (method.link) return { url: url ?? null, mobileUrl: other_url?.maxit_url ?? other_url?.om_url ?? null }
      if (url) {
        // Never followed on a direct payment (28 Dec): journaled, without the link.
        logGatewayAnomaly('unexpected_payment_url', { gateway: GATEWAY_NAME, method: gatewayMethodCode, httpStatus, gatewayErrorCode: null, transactionId: null, externalId })
        Sentry.captureMessage('PayDunya direct payment answered with a link', { level: 'warning', extra: { method: gatewayMethodCode, httpStatus, externalId } })
      }
    },

    async getTransactionStatus(externalId: string): Promise<NormalizedStatus | null> {
      // Expected amount, scoped to this credential. Unknown → no outbound call.
      const local = await findTransactionByExternalId(externalId, credentialId)
      if (!local) return null

      const anomaly = { gateway: GATEWAY_NAME, httpStatus: 200, transactionId: local.id, externalId }
      const body = await invoiceRequest('status', `/checkout-invoice/confirm/${encodeURIComponent(externalId)}`, {
        method: 'GET',
        signal: AbortSignal.timeout(PAYDUNYA_READ_TIMEOUT_MS),
      })
      const parsed = InvoiceSchema.safeParse(body)
      if (!parsed.success) throw new PayDunyaApiError('Unexpected PayDunya status response shape', 200)
      const { invoice, custom_data, mode, status: raw, fail_reason, customer } = parsed.data

      // The price is compared with the amount WITHOUT fees (decision of 31 Dec),
      // by value: 200 and "200.00" are the same.
      const expected: Money = { amount: Number(local.amount), currency: local.currency }
      const amount = exactAmount(invoice.total_amount_without_fees)
      const echoed = custom_data && typeof custom_data === 'object' ? (custom_data as { transaction_id?: unknown }).transaction_id : null
      const different = [
        ...(invoice.token === externalId ? [] : ['token']),
        ...(amount === null ? ['amount_unreadable'] : amount === expected.amount ? [] : ['amount']),
        ...(expected.currency === PAYDUNYA_SUPPORTED_CURRENCY ? [] : ['currency']),
        ...(echoed == null || echoed === local.id ? [] : ['custom_data']),
        ...(mode === 'live' ? [] : ['mode']),
      ]
      if (different.length > 0) {
        Sentry.captureMessage('PayDunya payment mismatch — status not applied', { level: 'error', extra: { transactionId: local.id, externalId, different } })
        await logAttemptAnomaly('status_unreadable', { ...anomaly, gatewayErrorCode: null, fields: different })
        return null
      }

      const status = Object.hasOwn(PAYDUNYA_STATUS_MAP, raw) ? PAYDUNYA_STATUS_MAP[raw] : null
      if (!status) {
        Sentry.captureMessage('Unexpected PayDunya status — not applied', { level: 'error', extra: { transactionId: local.id, externalId, status: codeOrFingerprint(raw) } })
        await logAttemptAnomaly('status_unreadable', { ...anomaly, gatewayErrorCode: raw, fields: ['status'] })
        return null
      }
      const method = await reportedMethod(customer?.payment_method, local.id, externalId)
      if (status !== 'failed') return { status, money: expected, ...method }
      if (fail_reason) await logAttemptAnomaly('unknown_failure_code', { ...anomaly, gatewayErrorCode: fail_reason })
      return { status, money: expected, failureReason: fail_reason ? normalizePayDunyaFailureReason(fail_reason) : 'unknown', ...method }
    },

    normalizeFailureReason: normalizePayDunyaFailureReason,
  }
}

/** Builds a PayDunya gateway from a gateway_credentials row — never from an env var. */
export async function loadPayDunyaGateway(gatewayCredentialId: string, opts: { fetch?: typeof fetch } = {}): Promise<PaymentGateway> {
  const db = createServerClient()
  const { data, error } = await db
    .from('gateway_credentials')
    .select('id, gateway, status, credentials_encrypted')
    .eq('id', gatewayCredentialId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new Error(`gateway_credentials ${gatewayCredentialId} not found`)
  if (data.gateway !== GATEWAY_NAME) throw new Error(`gateway_credentials ${gatewayCredentialId} is not a PayDunya credential`)
  if (data.status !== 'active') throw new Error(`gateway_credentials ${gatewayCredentialId} is not active`)

  const credentials = CredentialsSchema.safeParse(await decryptJson(fromBytea(data.credentials_encrypted)))
  // Never the values, nor zod's message.
  if (!credentials.success) throw new Error(`gateway_credentials ${gatewayCredentialId} has invalid PayDunya credentials (shape, or not a live key)`)
  return createPayDunyaGateway({ credentialId: gatewayCredentialId, credentials: credentials.data, fetch: opts.fetch })
}
