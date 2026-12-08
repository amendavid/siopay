import * as Sentry from '@sentry/nextjs'
import { z } from 'zod'
import { createServerClient } from '@/lib/db/client'
import { decryptJson, fromBytea } from '@/lib/crypto/encrypt'
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
import type { InitiateParams, NormalizedStatus, PaymentGateway, PaymentInitResult } from '@/lib/payments/gateway'
import type { FailureReason, Money } from '@/lib/payments/types'
import {
  FEDAPAY_API_BASE_URLS,
  FEDAPAY_FAILURE_CODES,
  FEDAPAY_STATUS_MAP,
  FEDAPAY_SUPPORTED_CURRENCY_DIV,
} from './config'

const GATEWAY_NAME = 'fedapay'

export class UnexpectedGatewayStatusError extends Error {
  name = 'UnexpectedGatewayStatusError'
}

export class FedaPayApiError extends Error {
  name = 'FedaPayApiError'
}

export class UnsupportedCurrencyDivisorError extends Error {
  name = 'UnsupportedCurrencyDivisorError'
}

// ---------------------------------------------------------------------------
// Credentials — decrypted JSON block from gateway_credentials.credentials_encrypted
// ---------------------------------------------------------------------------
const FedaPayCredentialsSchema = z.object({
  secret_key: z.string().min(1),
  public_key: z.string().min(1).optional(),
  environment: z.enum(['live', 'sandbox']),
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
})

const TransactionEnvelopeSchema = z.object({ 'v1/transaction': FedaPayTransactionSchema })

const TransactionWithCurrencyEnvelopeSchema = z.object({
  'v1/transaction': FedaPayTransactionSchema.extend({
    currency: z.object({ iso: z.string(), div: z.number() }),
  }),
})

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------
export function mapFedaPayStatus(raw: string): NormalizedStatus['status'] {
  const mapped = FEDAPAY_STATUS_MAP[raw]
  if (!mapped) throw new UnexpectedGatewayStatusError(`Unexpected FedaPay status: ${raw}`)
  return mapped
}

export function normalizeFedaPayFailureReason(rawCode: string): FailureReason {
  const mapped = FEDAPAY_FAILURE_CODES[rawCode]
  if (mapped) return mapped
  Sentry.captureMessage(`Unmapped FedaPay failure code: ${rawCode}`, { level: 'warning' })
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
  const baseUrl = FEDAPAY_API_BASE_URLS[credentials.environment]

  async function request(path: string, init: RequestInit = {}): Promise<unknown> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${credentials.secret_key}`)
    headers.set('Accept', 'application/json')
    if (init.body) headers.set('Content-Type', 'application/json')

    const res = await fetchImpl(`${baseUrl}${path}`, { ...init, headers })
    if (!res.ok) {
      // Status only — never the request headers or response body.
      throw new FedaPayApiError(`FedaPay ${init.method ?? 'GET'} ${path.split('?')[0]} failed: HTTP ${res.status}`)
    }
    return res.json()
  }

  return {
    name: GATEWAY_NAME,

    async initiatePayment(params: InitiateParams): Promise<PaymentInitResult> {
      const body = await request('/transactions', {
        method: 'POST',
        body: JSON.stringify({
          description: params.description,
          amount: params.money.amount,
          currency: { iso: params.money.currency },
          callback_url: params.callbackUrl,
          // Our transactions.id — confirmed against the live API: echoed back
          // on create and GET, and unique per FedaPay account (a second create
          // with the same value is rejected with HTTP 400), so a retried
          // initiation can never open a second payment for the same attempt.
          merchant_reference: params.transactionId,
          customer: {
            email: params.customer.email,
            firstname: params.customer.firstName,
            lastname: params.customer.lastName,
          },
        }),
      })

      const parsed = TransactionEnvelopeSchema.safeParse(body)
      if (!parsed.success) throw new FedaPayApiError('Unexpected FedaPay create-transaction response shape')

      const tx = parsed.data['v1/transaction']
      if (tx.merchant_reference !== params.transactionId) {
        throw new FedaPayApiError('FedaPay create-transaction echoed an unexpected merchant_reference')
      }
      return {
        externalId: String(tx.id),
        paymentUrl: tx.payment_url,
        paymentToken: tx.payment_token,
      }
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

      const money: Money = { amount: tx.amount, currency: tx.currency.iso }
      const expected: Money = { amount: Number(local.amount), currency: local.currency }

      if (money.amount !== expected.amount || money.currency !== expected.currency) {
        Sentry.captureMessage('FedaPay amount mismatch — status not applied', {
          level: 'error',
          extra: { transactionId: local.id, externalId, expected, reported: money },
        })
        return null
      }

      let status: NormalizedStatus['status']
      try {
        status = mapFedaPayStatus(tx.status)
      } catch (err) {
        Sentry.captureException(err, { extra: { transactionId: local.id, externalId } })
        return null
      }

      if (status === 'failed') {
        return { status, money, failureReason: normalizeFedaPayFailureReason(tx.last_error_code ?? tx.status) }
      }
      return { status, money }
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
    // Field names only — never values.
    throw new Error(`gateway_credentials ${gatewayCredentialId} has an invalid FedaPay credentials shape`)
  }

  return createFedaPayGateway({ credentialId: gatewayCredentialId, credentials: credentials.data, fetch: opts.fetch })
}
