import * as Sentry from '@sentry/nextjs'
import { maskPersonalData, safeError } from '@/lib/observability/safe-error'
import { z } from 'zod'
import { createServerClient } from '@/lib/db/client'
import { decryptJson, fromBytea } from '@/lib/crypto/encrypt'
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
import { logAttemptAnomaly } from '@/lib/payments/gateway-journal'
import type { DirectCaptureParams, GatewayRefusal, InitiateParams, NormalizedStatus, PaymentGateway, PaymentInitResult } from '@/lib/payments/gateway'
import type { FailureReason, Money } from '@/lib/payments/types'
import {
  FEDAPAY_API_BASE_URL,
  FEDAPAY_CAPTURE_TIMEOUT_MS,
  FEDAPAY_FAILURE_CODES,
  FEDAPAY_MODE_PATTERN,
  FEDAPAY_NOT_A_FAILURE_CODE,
  FEDAPAY_RESOURCES_NOT_MODES,
  FEDAPAY_SANDBOX_KEY_PREFIXES,
  FEDAPAY_STATUS_MAP,
  FEDAPAY_SUPPORTED_CURRENCY_DIV,
} from './config'

const GATEWAY_NAME = 'fedapay'

export class UnexpectedGatewayStatusError extends Error {
  name = 'UnexpectedGatewayStatusError'
}

export class FedaPayApiError extends Error {
  name = 'FedaPayApiError'
  /**
   * What FedaPay said, keys and token masked — for the test page only
   * (decision of 21 Dec). Not enumerable: it never reaches a serialized error,
   * a log or Sentry, since its messages may quote buyer data.
   */
  declare readonly refusal: GatewayRefusal | null
  constructor(
    message: string,
    readonly status?: number,
    /** Names of the fields FedaPay rejected — never their values. */
    readonly errorFields: readonly string[] = [],
    refusal: GatewayRefusal | null = null,
  ) {
    super(message)
    Object.defineProperty(this, 'refusal', { value: refusal, enumerable: false })
  }
}

const MASK = '[masqué]'
const KEY_PATTERN = /\b[ps]k_[A-Za-z0-9]+_[A-Za-z0-9_-]+/g
const MAX_TEXT = 300
const MAX_FIELDS = 20

/** Gateway text with every known secret and anything key-shaped masked. */
function masked(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) if (secret) out = out.split(secret).join(MASK)
  // The gateway's words may quote the buyer (phone, e-mail): masked too (22 Dec).
  return maskPersonalData(out.replace(KEY_PATTERN, MASK)).slice(0, MAX_TEXT)
}

/** FedaPay error body → diagnostic. The body shape is not documented: only `message`, `error_code`/`code` and `errors` are read. */
function refusalFrom(status: number, body: unknown, secrets: readonly string[]): GatewayRefusal {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const code = [b.error_code, b.code].find((v): v is string => typeof v === 'string') ?? null
  const errors = b.errors && typeof b.errors === 'object' ? (b.errors as Record<string, unknown>) : {}
  const fields = Object.entries(errors)
    .slice(0, MAX_FIELDS)
    .map(([name, value]) => ({
      name,
      messages: (Array.isArray(value) ? value : [value]).filter((m): m is string => typeof m === 'string').map((m) => masked(m, secrets)),
    }))
  return {
    httpStatus: status,
    code: code === null ? null : masked(code, secrets),
    message: typeof b.message === 'string' ? masked(b.message, secrets) : null,
    fields,
  }
}

// FedaPay answers HTTP 400 with errors.merchant_reference when the reference
// was already used on this account (confirmed live, 8 Dec 2026). Classified so
// the caller never retries with the same reference and never records a row.
export class DuplicateMerchantReferenceError extends FedaPayApiError {
  name = 'DuplicateMerchantReferenceError'
}

export class UnsupportedCurrencyDivisorError extends Error {
  name = 'UnsupportedCurrencyDivisorError'
}

// ---------------------------------------------------------------------------
// Credentials — decrypted JSON block from gateway_credentials.credentials_encrypted
// ---------------------------------------------------------------------------
// Live keys only (decision of 21 Dec). A field stored by an earlier version
// of the keys form is ignored (zod drops unknown keys).
const isTestModeKey = (key: string) => FEDAPAY_SANDBOX_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
const FedaPayCredentialsSchema = z.object({
  secret_key: z.string().min(1).refine((key) => !isTestModeKey(key)),
  public_key: z.string().min(1).refine((key) => !isTestModeKey(key)).optional(),
})
export type FedaPayCredentials = z.infer<typeof FedaPayCredentialsSchema>

// ---------------------------------------------------------------------------
// Response shape — confirmed against the live API (GET /v1/transactions/{id}
// and POST /v1/transactions). The currency is only an id (`currency_id`)
// unless `?include=currency` is passed, which embeds `currency.iso`.
// ---------------------------------------------------------------------------
const FedaPayTransactionSchema = z.object({
  id: z.number().int(),
  status: z.string(),
  amount: z.number(),
  last_error_code: z.string().nullable(),
  merchant_reference: z.string().nullable(),
  payment_token: z.string().nullable(),
  payment_url: z.string().nullable(),
  // Method the buyer actually used, as FedaPay names it (e.g. mtn_open).
  mode: z.string().nullable().optional(),
})

const TransactionEnvelopeSchema = z.object({ 'v1/transaction': FedaPayTransactionSchema })

const TransactionWithCurrencyEnvelopeSchema = z.object({
  'v1/transaction': FedaPayTransactionSchema.extend({
    currency: z.object({ iso: z.string(), div: z.number() }),
  }),
})

function reported(mode: string | null | undefined): { reportedMethod?: string } {
  return mode ? { reportedMethod: mode } : {}
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------
export function mapFedaPayStatus(raw: string): NormalizedStatus['status'] {
  const mapped = FEDAPAY_STATUS_MAP[raw]
  if (!mapped) throw new UnexpectedGatewayStatusError(`Unexpected FedaPay status: ${raw}`)
  return mapped
}

/**
 * `last_error_code` first, the failed status as fallback. API_ERROR is not a
 * failure code (FedaPay sends it on every transaction): treated as absent.
 */
export function normalizeFedaPayFailureReason(lastErrorCode: string | null, status?: string): FailureReason {
  const code = lastErrorCode && lastErrorCode !== FEDAPAY_NOT_A_FAILURE_CODE ? lastErrorCode : status
  if (!code) return 'unknown'
  const mapped = FEDAPAY_FAILURE_CODES[code]
  if (mapped) return mapped
  Sentry.captureMessage(`Unmapped FedaPay failure code: ${code}`, { level: 'warning' })
  return 'unknown'
}

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------
interface CreateOptions {
  credentialId: string
  credentials: FedaPayCredentials
  fetch?: typeof fetch
}

export function createFedaPayGateway({ credentialId, credentials, fetch: fetchImpl = fetch }: CreateOptions): PaymentGateway {
  async function request(path: string, init: RequestInit = {}, secrets: readonly string[] = []): Promise<unknown> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${credentials.secret_key}`)
    headers.set('Accept', 'application/json')
    if (init.body) headers.set('Content-Type', 'application/json')

    const res = await fetchImpl(`${FEDAPAY_API_BASE_URL}${path}`, { ...init, headers })
    if (!res.ok) {
      // The message and the enumerable fields carry the status and the
      // rejected field NAMES only — the body may echo payment tokens or
      // customer data. What FedaPay said goes to `refusal` (not enumerable),
      // masked, for the test page.
      const body: unknown = await res.json().catch(() => null)
      const refusal = refusalFrom(res.status, body, [credentials.secret_key, credentials.public_key ?? '', ...secrets])
      throw new FedaPayApiError(
        `FedaPay ${init.method ?? 'GET'} ${path.split('?')[0]} failed: HTTP ${res.status}`,
        res.status,
        refusal.fields.map((field) => field.name),
        refusal,
      )
    }
    return res.json()
  }

  return {
    name: GATEWAY_NAME,
    publicKey: credentials.public_key ?? null,

    async initiatePayment(params: InitiateParams): Promise<PaymentInitResult> {
      const { email, firstName, lastName, phone } = params.customer
      let body: unknown
      try {
        body = await request('/transactions', {
          method: 'POST',
          body: JSON.stringify({
            // Amount and description come from our database only: the widget is
            // opened with transaction.id alone, so these are what the buyer sees.
            description: params.description,
            amount: params.money.amount,
            currency: { iso: params.money.currency },
            ...(params.callbackUrl ? { callback_url: params.callbackUrl } : {}),
            // Our transactions.id — echoed back on create and GET, and unique
            // per FedaPay account (a reused value is rejected with HTTP 400), so
            // a retried initiation can never open a second payment for one attempt.
            merchant_reference: params.transactionId,
            // Prefilled in the widget (8 Dec 2026): e-mail and phone are shown
            // and editable, names are no longer asked when provided.
            customer: {
              email,
              ...(firstName ? { firstname: firstName } : {}),
              ...(lastName ? { lastname: lastName } : {}),
              ...(phone ? { phone_number: { number: phone.number, country: phone.country } } : {}),
            },
          }),
        })
      } catch (err) {
        if (err instanceof FedaPayApiError && err.status === 400 && err.errorFields.includes('merchant_reference')) {
          throw new DuplicateMerchantReferenceError(
            'FedaPay rejected a merchant_reference already used on this account (HTTP 400)',
            400,
            err.errorFields,
            err.refusal,
          )
        }
        throw err
      }

      const parsed = TransactionEnvelopeSchema.safeParse(body)
      if (!parsed.success) throw new FedaPayApiError('Unexpected FedaPay create-transaction response shape')

      const tx = parsed.data['v1/transaction']
      if (tx.merchant_reference !== params.transactionId) {
        throw new FedaPayApiError('FedaPay create-transaction echoed an unexpected merchant_reference')
      }
      // payment_token is only ever returned here (the GET answers null): it is
      // handed to the caller in memory and must go no further.
      return {
        externalId: String(tx.id),
        paymentUrl: tx.payment_url,
        paymentToken: tx.payment_token,
      }
    },

    async captureDirect({ paymentToken, gatewayMethodCode, phone }: DirectCaptureParams): Promise<void> {
      // FedaPay guide "Gestion des collectes" (payment without redirection):
      // POST /v1/{mode} with the creation token (see config.ts). Errors keep
      // field names only (request()), so the token never leaks; no retry here
      // or upstream — a second call would ring the phone again.
      const isResource = (FEDAPAY_RESOURCES_NOT_MODES as readonly string[]).includes(gatewayMethodCode)
      if (!FEDAPAY_MODE_PATTERN.test(gatewayMethodCode) || isResource) {
        // Nothing was sent: classified as a clear refusal (notSent).
        throw Object.assign(new FedaPayApiError('FedaPay direct capture refused locally: invalid payment mode identifier'), { notSent: true })
      }
      await request(
        `/${gatewayMethodCode}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(FEDAPAY_CAPTURE_TIMEOUT_MS),
          body: JSON.stringify({
            token: paymentToken,
            ...(phone ? { phone_number: { number: phone.number, country: phone.country.toLowerCase() } } : {}),
          }),
        },
        [paymentToken],
      )
    },

    async getTransactionStatus(externalId: string): Promise<NormalizedStatus | null> {
      // Expected amount, scoped to this credential. Unknown → no outbound call.
      const local = await findTransactionByExternalId(externalId, credentialId)
      if (!local) return null

      const body = await request(`/transactions/${encodeURIComponent(externalId)}?include=currency`)
      const parsed = TransactionWithCurrencyEnvelopeSchema.safeParse(body)
      if (!parsed.success) throw new FedaPayApiError('Unexpected FedaPay transaction response shape')

      const tx = parsed.data['v1/transaction']

      // Only div = 1 is handled — deliberately, not an omission. FedaPay
      // exposes a per-currency divisor (`div`) between `amount` and the major
      // unit; it was confirmed to be 1 for XOF (the only currency seeded so
      // far) via ?include=currency. With div = 1, `amount` is already in the
      // unit stored on transactions.amount, so the comparison below is
      // direct. Any other divisor must fail loudly rather than compare
      // amounts expressed in different units. Supporting it means converting
      // here AND in initiatePayment (which sends amounts in major units).
      if (tx.currency.div !== FEDAPAY_SUPPORTED_CURRENCY_DIV) {
        throw new UnsupportedCurrencyDivisorError(
          `FedaPay currency ${tx.currency.iso} has div=${tx.currency.div}; only div=${FEDAPAY_SUPPORTED_CURRENCY_DIV} is supported`,
        )
      }

      // `amount` is the product price; the buyer is debited amount + fees
      // (amount_debited). SioPay neither computes nor shows fees, so the price
      // is checked against `amount` only — never amount_debited.
      const anomaly = { gateway: GATEWAY_NAME, httpStatus: 200, transactionId: local.id, externalId }
      const money: Money = { amount: tx.amount, currency: tx.currency.iso }
      const expected: Money = { amount: Number(local.amount), currency: local.currency }

      if (money.amount !== expected.amount || money.currency !== expected.currency) {
        Sentry.captureMessage('FedaPay amount mismatch — status not applied', {
          level: 'error',
          extra: { transactionId: local.id, externalId, expected, reported: money },
        })
        await logAttemptAnomaly('status_unreadable', { ...anomaly, gatewayErrorCode: null, fields: ['amount_or_currency'] })
        return null
      }

      let status: NormalizedStatus['status']
      try {
        status = mapFedaPayStatus(tx.status)
      } catch (err) {
        Sentry.captureException(safeError(err), { extra: { transactionId: local.id, externalId } })
        await logAttemptAnomaly('status_unreadable', { ...anomaly, gatewayErrorCode: tx.status, fields: ['status'] })
        return null
      }

      // last_error_code is read only on failure: FedaPay leaves "API_ERROR" on
      // approved transactions (seen live, 8 Dec 2026).
      if (status === 'failed') {
        const code = tx.last_error_code && tx.last_error_code !== FEDAPAY_NOT_A_FAILURE_CODE ? tx.last_error_code : null
        if (code && !FEDAPAY_FAILURE_CODES[code]) await logAttemptAnomaly('unknown_failure_code', { ...anomaly, gatewayErrorCode: code })
        return { status, money, failureReason: normalizeFedaPayFailureReason(tx.last_error_code, tx.status), ...reported(tx.mode) }
      }
      return { status, money, ...reported(tx.mode) }
    },

    normalizeFailureReason: normalizeFedaPayFailureReason,
  }
}

/**
 * Builds a FedaPay gateway from a gateway_credentials row. Credentials are
 * read exclusively from credentials_encrypted — never from an env var.
 */
export async function loadFedaPayGateway(
  gatewayCredentialId: string,
  opts: { fetch?: typeof fetch } = {},
): Promise<PaymentGateway> {
  const db = createServerClient()
  const { data, error } = await db
    .from('gateway_credentials')
    .select('id, gateway, status, credentials_encrypted')
    .eq('id', gatewayCredentialId)
    .maybeSingle()

  if (error) throw error
  if (!data) throw new Error(`gateway_credentials ${gatewayCredentialId} not found`)
  if (data.gateway !== GATEWAY_NAME) throw new Error(`gateway_credentials ${gatewayCredentialId} is not a FedaPay credential`)
  if (data.status !== 'active') throw new Error(`gateway_credentials ${gatewayCredentialId} is not active`)

  const decrypted = await decryptJson(fromBytea(data.credentials_encrypted as string))
  const credentials = FedaPayCredentialsSchema.safeParse(decrypted)
  if (!credentials.success) {
    // Field names only — never values. Test-mode (sandbox) keys land here too.
    throw new Error(`gateway_credentials ${gatewayCredentialId} has invalid FedaPay credentials (shape, or not live keys)`)
  }

  return createFedaPayGateway({ credentialId: gatewayCredentialId, credentials: credentials.data, fetch: opts.fetch })
}
