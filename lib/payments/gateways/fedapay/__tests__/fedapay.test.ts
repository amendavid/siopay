import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import {
  mapFedaPayStatus,
  normalizeFedaPayFailureReason,
  createFedaPayGateway,
  loadFedaPayGateway,
  UnexpectedGatewayStatusError,
  UnsupportedCurrencyDivisorError,
  DuplicateMerchantReferenceError,
  FedaPayApiError,
} from '../index'
import { encryptJson, toBytea } from '@/lib/crypto/encrypt'
import { FailureReason } from '@/lib/payments/types'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/idempotence', () => ({ findTransactionByExternalId: vi.fn() }))
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
const mockFindTx = vi.mocked(findTransactionByExternalId)

// gateway_credentials lookup: from().select().eq().maybeSingle()
const mockMaybeSingle = vi.fn()
const eqBuilder: Record<string, unknown> = { maybeSingle: mockMaybeSingle }
eqBuilder.eq = vi.fn(() => eqBuilder)
vi.mock('@/lib/db/client', () => ({
  createServerClient: vi.fn(() => ({ from: vi.fn(() => ({ select: vi.fn(() => eqBuilder) })) })),
}))

const TEST_KEY = 'q7m2Vx0Yb3rK9pT1sW4uZ6cE8gH0jL2nP5qR7tV9xA0='
const credentials = { secret_key: 'sk_live_abc', public_key: 'pk_live_xyz' }

// ---------------------------------------------------------------------------
// Fixtures — shape of GET /v1/transactions/{id}?include=currency, copied from
// a real live API response (27 sept 2026), identifiers anonymised, tokens nulled.
// ---------------------------------------------------------------------------
function fedapayResponse(fields: { status: string; amount?: number; iso?: string; div?: number; last_error_code?: string | null }) {
  return {
    'v1/transaction': {
      klass: 'v1/transaction',
      id: 123456,
      reference: 'trx_abc_0000000000000',
      amount: fields.amount ?? 100,
      description: 'Test',
      callback_url: 'https://example.test/callback',
      status: fields.status,
      customer_id: 1,
      currency_id: 1,
      mode: null,
      operation: 'payment',
      metadata: {},
      commission: null,
      fees: null,
      fixed_commission: 0,
      amount_transferred: null,
      created_at: '2026-09-27T22:21:38.752+01:00',
      updated_at: '2026-09-27T22:21:39.320+01:00',
      approved_at: null,
      canceled_at: null,
      declined_at: null,
      refunded_at: null,
      transferred_at: null,
      deleted_at: null,
      last_error_code: fields.last_error_code ?? null,
      custom_metadata: null,
      amount_debited: null,
      receipt_url: null,
      payment_method_id: null,
      sub_accounts_commissions: null,
      transaction_key: null,
      merchant_reference: null,
      account_id: 1,
      balance_id: null,
      payment_token: null,
      payment_url: null,
      flags: [],
      to_be_transferred_at: null,
      currency: {
        klass: 'v1/currency',
        id: 1,
        name: 'FCFA',
        iso: fields.iso ?? 'XOF',
        code: 952,
        prefix: null,
        suffix: 'CFA',
        div: fields.div ?? 1,
        default: true,
      },
    },
  }
}

function mockFetchOk(body: unknown) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200 }))
}

const pendingTx = {
  id: 'tx-1',
  session_id: 'sess-1',
  space_id: 'space-1',
  external_id: '123456',
  gateway_credential_id: 'cred-1',
  payment_status: 'pending' as const,
  amount: 100,
  currency: 'XOF',
}

let savedKey: string | undefined
beforeEach(() => {
  vi.clearAllMocks()
  savedKey = process.env.ENCRYPTION_KEY
  process.env.ENCRYPTION_KEY = TEST_KEY
  mockFindTx.mockResolvedValue(pendingTx)
})
afterEach(() => {
  if (savedKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = savedKey
})

// ---------------------------------------------------------------------------
// Status mapping — FedaPay statuses (docs "Collects management")
// ---------------------------------------------------------------------------
describe('mapFedaPayStatus', () => {
  it.each([
    ['pending', 'processing'],
    ['approved', 'succeeded'],
    ['transferred', 'succeeded'], // funds moved to merchant balance — after approved
    ['declined', 'failed'],
    ['canceled', 'failed'],
    ['expired', 'failed'], // definitive at FedaPay: the buyer never completed the payment
  ])('%s → %s', (raw, expected) => {
    expect(mapFedaPayStatus(raw)).toBe(expected)
  })

  it('refunded → UnexpectedGatewayStatusError (no refund state in V1, PRD §4)', () => {
    expect(() => mapFedaPayStatus('refunded')).toThrow(UnexpectedGatewayStatusError)
  })

  it('unknown status → UnexpectedGatewayStatusError, never a silent default', () => {
    expect(() => mapFedaPayStatus('something_new')).toThrow(UnexpectedGatewayStatusError)
  })
})

// ---------------------------------------------------------------------------
// Failure reasons
// ---------------------------------------------------------------------------
describe('normalizeFedaPayFailureReason', () => {
  it('declined → user_cancelled (docs: interruption by the customer)', () => {
    expect(normalizeFedaPayFailureReason('declined')).toBe(FailureReason.user_cancelled)
  })

  it('expired → operator_timeout', () => {
    expect(normalizeFedaPayFailureReason('expired')).toBe(FailureReason.operator_timeout)
  })

  it('canceled alone → unknown (docs lump insufficient funds with other issues)', () => {
    expect(normalizeFedaPayFailureReason('canceled')).toBe(FailureReason.unknown)
  })

  it('INSUFFICIENT_FUND_ERROR → insufficient_balance (proven live, 21 Dec 2026, MTN Bénin)', () => {
    expect(normalizeFedaPayFailureReason('INSUFFICIENT_FUND_ERROR', 'canceled')).toBe(FailureReason.insufficient_balance)
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it.each([
    ['canceled + API_ERROR → unknown (API_ERROR is not a failure code: falls back to the status)', 'canceled', FailureReason.unknown],
    ['declined + API_ERROR → user_cancelled (fallback on the status)', 'declined', FailureReason.user_cancelled],
    ['expired + API_ERROR → operator_timeout (fallback on the status)', 'expired', FailureReason.operator_timeout],
  ])('%s', (_label, status, expected) => {
    expect(normalizeFedaPayFailureReason('API_ERROR', status)).toBe(expected)
    expect(Sentry.captureMessage).not.toHaveBeenCalledWith(expect.stringContaining('API_ERROR'), expect.anything())
  })

  it('no code at all → the status is the fallback', () => {
    expect(normalizeFedaPayFailureReason(null, 'declined')).toBe(FailureReason.user_cancelled)
  })

  it('undocumented code → unknown AND the raw code is reported to Sentry for later mapping', () => {
    expect(normalizeFedaPayFailureReason('weird_code_42')).toBe(FailureReason.unknown)
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('weird_code_42'),
      expect.objectContaining({ level: 'warning' }),
    )
  })
})

// ---------------------------------------------------------------------------
// getTransactionStatus
// ---------------------------------------------------------------------------
describe('getTransactionStatus', () => {
  it('calls GET /transactions/{id}?include=currency on the live host with Bearer secret key', async () => {
    const fetchMock = mockFetchOk(fedapayResponse({ status: 'approved' }))
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await gw.getTransactionStatus('123456')

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.fedapay.com/v1/transactions/123456?include=currency')
    expect(init.method ?? 'GET').toBe('GET')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer sk_live_abc')
  })

  it('live only (decision of 21 Dec): the module has no sandbox host and no environment choice', () => {
    for (const file of ['index.ts', 'config.ts']) {
      const source = readFileSync(resolve(__dirname, '..', file), 'utf8')
      expect(source).not.toMatch(/sandbox-api|environment/)
    }
  })

  it('approved with matching amount → succeeded with money', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(fedapayResponse({ status: 'approved' })) })
    expect(await gw.getTransactionStatus('123456')).toEqual({
      status: 'succeeded',
      money: { amount: 100, currency: 'XOF' },
    })
  })

  it('declined → failed with normalized failure reason', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(fedapayResponse({ status: 'declined' })) })
    expect(await gw.getTransactionStatus('123456')).toEqual({
      status: 'failed',
      money: { amount: 100, currency: 'XOF' },
      failureReason: FailureReason.user_cancelled,
    })
  })

  // Shape of the real GET answer for transaction 115052500 (21 Dec 2026, MTN
  // Bénin, insufficient balance) — anonymised: ids replaced, no customer data.
  it('real case: canceled + INSUFFICIENT_FUND_ERROR → failed + insufficient_balance', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'canceled', last_error_code: 'INSUFFICIENT_FUND_ERROR' })),
    })
    expect(await gw.getTransactionStatus('123456')).toEqual({
      status: 'failed',
      money: { amount: 100, currency: 'XOF' },
      failureReason: FailureReason.insufficient_balance,
    })
  })

  it('real case: canceled + API_ERROR (115052249, cancelled on the phone) → failed + unknown, no alert for API_ERROR', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'canceled', last_error_code: 'API_ERROR' })),
    })
    expect(await gw.getTransactionStatus('123456')).toMatchObject({ status: 'failed', failureReason: FailureReason.unknown })
    expect(Sentry.captureMessage).not.toHaveBeenCalledWith(expect.stringContaining('API_ERROR'), expect.anything())
  })

  it('declined + API_ERROR → user_cancelled (the status is the fallback)', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'declined', last_error_code: 'API_ERROR' })),
    })
    expect(await gw.getTransactionStatus('123456')).toMatchObject({ status: 'failed', failureReason: FailureReason.user_cancelled })
  })

  it('last_error_code takes precedence over status for the failure reason', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'canceled', last_error_code: 'unmapped_code' })),
    })
    const result = await gw.getTransactionStatus('123456')
    expect(result?.status).toBe('failed')
    expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.stringContaining('unmapped_code'), expect.anything())
  })

  it('amount mismatch → null + explicit Sentry alert, never accepted', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'approved', amount: 50 })),
    })
    expect(await gw.getTransactionStatus('123456')).toBeNull()
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('amount mismatch'),
      expect.objectContaining({ level: 'error' }),
    )
  })

  it('currency mismatch → null + explicit Sentry alert', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'approved', iso: 'EUR' })),
    })
    expect(await gw.getTransactionStatus('123456')).toBeNull()
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('amount mismatch'),
      expect.objectContaining({ level: 'error' }),
    )
  })

  it('currency divisor ≠ 1 → throws UnsupportedCurrencyDivisorError, never compares mixed units', async () => {
    const gw = createFedaPayGateway({
      credentialId: 'cred-1',
      credentials,
      fetch: mockFetchOk(fedapayResponse({ status: 'approved', amount: 10000, div: 100 })),
    })
    await expect(gw.getTransactionStatus('123456')).rejects.toBeInstanceOf(UnsupportedCurrencyDivisorError)
  })

  it('looks up the expected amount scoped to this credential', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(fedapayResponse({ status: 'approved' })) })
    await gw.getTransactionStatus('123456')
    expect(mockFindTx).toHaveBeenCalledWith('123456', 'cred-1')
  })

  it('unknown local transaction → null without calling FedaPay', async () => {
    mockFindTx.mockResolvedValue(null)
    const fetchMock = mockFetchOk(fedapayResponse({ status: 'approved' }))
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    expect(await gw.getTransactionStatus('123456')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refunded status → null + Sentry exception', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(fedapayResponse({ status: 'refunded' })) })
    expect(await gw.getTransactionStatus('123456')).toBeNull()
    // Sentry receives safeError(err): same name and message, no own property.
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.objectContaining({ name: 'UnexpectedGatewayStatusError' }), expect.anything())
  })

  // Hand-built, anonymised fixture of an approved FedaPay transaction (shape
  // observed live on 8 Dec 2026): the buyer is debited amount + fees, the
  // merchant receives amount. No real identifier or personal data.
  function approvedWithFees() {
    const body = fedapayResponse({ status: 'approved', amount: 100 })
    Object.assign(body['v1/transaction'], {
      fees: 2,
      amount_debited: 102,
      commission: '0.018',
      amount_transferred: 100,
      mode: 'mtn_open',
      last_error_code: 'API_ERROR',
    })
    return body
  }

  it('compares the product price to `amount`, never to `amount_debited` (buyer fees are not ours)', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(approvedWithFees()) })
    expect(await gw.getTransactionStatus('123456')).toEqual({
      status: 'succeeded',
      money: { amount: 100, currency: 'XOF' },
      reportedMethod: 'mtn_open',
    })
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it('a price equal to amount_debited (102) is a mismatch against amount (100) → null', async () => {
    mockFindTx.mockResolvedValue({ ...pendingTx, amount: 102 })
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(approvedWithFees()) })
    expect(await gw.getTransactionStatus('123456')).toBeNull()
  })

  it('last_error_code is ignored when the status is approved (FedaPay sends API_ERROR on approved payments)', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(approvedWithFees()) })
    const result = await gw.getTransactionStatus('123456')
    expect(result).toEqual({ status: 'succeeded', money: { amount: 100, currency: 'XOF' }, reportedMethod: 'mtn_open' })
    expect(result).not.toHaveProperty('failureReason')
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
    expect(Sentry.captureException).not.toHaveBeenCalled()
  })

  it('never passes the raw FedaPay transaction object to Sentry (amount mismatch alert)', async () => {
    mockFindTx.mockResolvedValue({ ...pendingTx, amount: 999 })
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(approvedWithFees()) })
    await gw.getTransactionStatus('123456')
    const sent = JSON.stringify(vi.mocked(Sentry.captureMessage).mock.calls)
    for (const raw of ['amount_debited', 'commission', 'mtn_open', 'trx_abc', 'customer_id']) {
      expect(sent).not.toContain(raw)
    }
  })

  it('HTTP error from FedaPay → throws (caller decides), secret key absent from the error', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('Unauthorized', { status: 401 }))
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    const err = await gw.getTransactionStatus('123456').catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect(String(err)).not.toContain('sk_live_abc')
  })

  it('malformed response body → throws, never guessed', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk({ unexpected: true }) })
    await expect(gw.getTransactionStatus('123456')).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// initiatePayment — request shape confirmed against the live API
// ---------------------------------------------------------------------------
describe('initiatePayment', () => {
  const params = {
    transactionId: '00000000-0000-4000-8000-000000000001',
    money: { amount: 100, currency: 'XOF' },
    description: 'Test offer',
    customer: { email: 'buyer@example.test', firstName: 'Ada', lastName: 'L' },
    callbackUrl: 'https://example.test/callback',
  }

  function createResponse() {
    const body = fedapayResponse({ status: 'pending' })
    const tx = body['v1/transaction'] as Record<string, unknown>
    delete tx.currency // the create response has no embedded currency
    tx.merchant_reference = params.transactionId
    tx.payment_token = 'tok_test'
    tx.payment_url = 'https://process.fedapay.com/tok_test'
    return body
  }

  it('POSTs /transactions with our transactions.id as merchant_reference', async () => {
    const fetchMock = mockFetchOk(createResponse())
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await gw.initiatePayment(params)

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.fedapay.com/v1/transactions')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toMatchObject({
      amount: 100,
      currency: { iso: 'XOF' },
      merchant_reference: params.transactionId,
    })
  })

  it('returns the FedaPay id as externalId, with payment url and token', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(createResponse()) })
    expect(await gw.initiatePayment(params)).toEqual({
      externalId: '123456',
      paymentUrl: 'https://process.fedapay.com/tok_test',
      paymentToken: 'tok_test',
    })
  })

  it('merchant_reference echoed back differently → throws, never trusted', async () => {
    const body = createResponse()
    ;(body['v1/transaction'] as Record<string, unknown>).merchant_reference = 'someone-else'
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(body) })
    await expect(gw.initiatePayment(params)).rejects.toThrow()
  })

  // Exact body returned by the live API on 8 Dec 2026 (verification 8a).
  const duplicateBody = {
    message: 'La création de la transaction a échoué',
    errors: { merchant_reference: ["n'est pas disponible"] },
    model: 'V1::Transaction',
  }

  it('duplicate merchant_reference (HTTP 400) → DuplicateMerchantReferenceError, a single POST, never retried', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(duplicateBody), { status: 400 }))
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await expect(gw.initiatePayment(params)).rejects.toBeInstanceOf(DuplicateMerchantReferenceError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('another HTTP 400 (not about merchant_reference) → FedaPayApiError, not classified as a duplicate', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ message: 'x', errors: { description: ['doit être rempli(e)'] } }), { status: 400 }),
    )
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    const err = await gw.initiatePayment(params).catch((e: Error) => e)
    expect(err).toBeInstanceOf(FedaPayApiError)
    expect(err).not.toBeInstanceOf(DuplicateMerchantReferenceError)
  })

  it('sends the customer fields it is given (email, names, phone with country)', async () => {
    const fetchMock = mockFetchOk(createResponse())
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await gw.initiatePayment({ ...params, customer: { ...params.customer, phone: { number: '+22966000001', country: 'bj' } } })
    const sent = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(sent.customer).toEqual({
      email: 'buyer@example.test',
      firstname: 'Ada',
      lastname: 'L',
      phone_number: { number: '+22966000001', country: 'bj' },
    })
  })

  it('omits absent customer fields and the callback_url when none is given', async () => {
    const fetchMock = mockFetchOk(createResponse())
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await gw.initiatePayment({ ...params, callbackUrl: undefined, customer: { email: 'buyer@example.test' } })
    const sent = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(sent.customer).toEqual({ email: 'buyer@example.test' })
    expect(sent).not.toHaveProperty('callback_url')
  })

  it('errors never contain the secret key, the payment token or the FedaPay response body', async () => {
    const bodies = [
      new Response(JSON.stringify(duplicateBody), { status: 400 }),
      new Response(JSON.stringify({ message: 'boom', payment_token: 'tok_LEAK' }), { status: 500 }),
    ]
    for (const res of bodies) {
      const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: vi.fn<typeof fetch>(async () => res) })
      const err = (await gw.initiatePayment(params).catch((e: Error) => e)) as Error
      const text = `${err.name} ${err.message} ${JSON.stringify(err)}`
      expect(text).not.toContain('sk_live_abc')
      expect(text).not.toContain('tok_LEAK')
      expect(text).not.toContain("n'est pas disponible")
    }
  })
})

// ---------------------------------------------------------------------------
// captureDirect — FedaPay guide "Gestion des collectes", payment without
// redirection: POST https://api.fedapay.com/v1/{mode} with the creation token
// (confirmed by Amen's existing integration; /v1/transactions/{mode}, given by
// the "Send payment" reference page, answered HTTP 404 live on 21 Dec).
// Simulated fetch only: a real call would ring a phone.
// ---------------------------------------------------------------------------

// Every mode of our capability table (migration 0034), read from the migration
// itself: the URL is checked for the data we actually send.
const CAPABILITY_MODES = [
  ...readFileSync(resolve(__dirname, '../../../../../supabase/migrations/0034_gateway_method_capabilities.sql'), 'utf8')
    .split('insert into gateway_methods')[1]
    .split(') as v(name, code)')[0]
    .matchAll(/\('[^']*(?:''[^']*)*',\s*'([a-z0-9_]+)'\)/g),
].map((m) => m[1])

describe('captureDirect', () => {
  const capture = { externalId: '123456', paymentToken: 'tok_SECRET_capture', gatewayMethodCode: 'mtn_open' }

  it('the capability table really lists the FedaPay modes (guards the parsing below)', () => {
    expect(CAPABILITY_MODES).toEqual(['mtn_open', 'moov', 'sbin', 'free_sn', 'mtn_ci', 'togocel', 'moov_tg'])
  })

  it.each(CAPABILITY_MODES)('mode %s → POST https://api.fedapay.com/v1/{mode} (never under /transactions)', async (mode) => {
    const fetchMock = mockFetchOk({ message: 'ok' })
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })

    await gw.captureDirect({ ...capture, gatewayMethodCode: mode })

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`https://api.fedapay.com/v1/${mode}`)
    expect(url).not.toContain('/transactions/')
    expect(init.method).toBe('POST')
  })

  it('exact body: { token, phone_number: { number, country (lower case) } } — nothing else', async () => {
    const fetchMock = mockFetchOk({ message: 'ok' })
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })

    await gw.captureDirect({ ...capture, phone: { number: '0166000001', country: 'BJ' } })

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ token: 'tok_SECRET_capture', phone_number: { number: '0166000001', country: 'bj' } })
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer sk_live_abc')
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json')
  })

  it.each(['payouts', '../payouts', 'transactions/mtn_open', 'MTN', 'mtn open', ''])(
    'mode %j → refused before any call (never another FedaPay resource, never a payout)',
    async (mode) => {
      const fetchMock = mockFetchOk({})
      const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
      const err = await gw.captureDirect({ ...capture, gatewayMethodCode: mode }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(FedaPayApiError)
      // Nothing was sent: a clear refusal for classifyCaptureError, never "check your phone".
      expect(err).toMatchObject({ notSent: true })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('bounds the capture call with a timeout signal (a hung call is an uncertain outcome, never an endless wait)', async () => {
    const fetchMock = mockFetchOk({})
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await gw.captureDirect(capture)
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
  })

  it('omits phone_number when none is given', async () => {
    const fetchMock = mockFetchOk({})
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    await gw.captureDirect(capture)
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({ token: 'tok_SECRET_capture' })
  })

  it('HTTP error → throws once, never retried; the error carries neither the token, the key nor the body', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ message: 'x', token: 'tok_SECRET_capture', errors: { phone_number: ['invalide'] } }), { status: 422 }),
    )
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })

    const err = (await gw.captureDirect(capture).catch((e: Error) => e)) as FedaPayApiError

    expect(err).toBeInstanceOf(FedaPayApiError)
    expect(err.errorFields).toEqual(['phone_number'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const text = `${err.message} ${JSON.stringify(err)}`
    for (const leaked of ['tok_SECRET_capture', 'sk_live_abc', 'invalide']) expect(text).not.toContain(leaked)
  })

  it('refusal (test page diagnostic, decision of 21 Dec): HTTP status, code, message and per-field messages — token and keys masked, never enumerable', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          message: 'Paiement refusé pour tok_SECRET_capture (clé sk_live_abc)',
          error_code: 'invalid_phone',
          errors: { phone_number: ['Le numéro est invalide'], token: 'tok_SECRET_capture expiré' },
        }),
        { status: 422 },
      ),
    )
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })

    const err = (await gw.captureDirect(capture).catch((e: Error) => e)) as FedaPayApiError

    expect(err.refusal).toEqual({
      httpStatus: 422,
      code: 'invalid_phone',
      message: 'Paiement refusé pour [masqué] (clé [masqué])',
      fields: [
        { name: 'phone_number', messages: ['Le numéro est invalide'] },
        { name: 'token', messages: ['[masqué] expiré'] },
      ],
    })
    expect(Object.keys(err)).not.toContain('refusal')
    expect(JSON.stringify(err)).not.toContain('invalid')
  })

  it('refusal with an unreadable body → status only, no message, no field', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('<html>Bad request</html>', { status: 400 }))
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    const err = (await gw.captureDirect(capture).catch((e: Error) => e)) as FedaPayApiError
    expect(err.refusal).toEqual({ httpStatus: 400, code: null, message: null, fields: [] })
  })

  it('creation refused (4xx) → the same diagnostic is attached', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ message: 'Données invalides', errors: { 'customer.phone_number.number': ['invalide'] } }), { status: 422 }),
    )
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    const err = (await gw.initiatePayment({ transactionId: '00000000-0000-4000-8000-000000000002', money: { amount: 100, currency: 'XOF' }, description: 'Test offer', customer: { email: 'buyer@example.test' } }).catch((e: Error) => e)) as FedaPayApiError
    expect(err.refusal).toEqual({
      httpStatus: 422,
      code: null,
      message: 'Données invalides',
      fields: [{ name: 'customer.phone_number.number', messages: ['invalide'] }],
    })
  })
})

// ---------------------------------------------------------------------------
// Method reported by FedaPay on the GET (`mode`) — raw, never validated here
// ---------------------------------------------------------------------------
describe('reported payment method', () => {
  function withMode(mode: string | null, status = 'approved') {
    const body = fedapayResponse({ status })
    ;(body['v1/transaction'] as Record<string, unknown>).mode = mode
    return body
  }

  it('passes the raw mode through as reportedMethod', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(withMode('moov')) })
    expect(await gw.getTransactionStatus('123456')).toEqual({ status: 'succeeded', money: { amount: 100, currency: 'XOF' }, reportedMethod: 'moov' })
  })

  it('no mode reported → no reportedMethod', async () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: mockFetchOk(withMode(null, 'pending')) })
    expect(await gw.getTransactionStatus('123456')).toEqual({ status: 'processing', money: { amount: 100, currency: 'XOF' } })
  })
})

describe('publicKey', () => {
  it("exposes the vendor's public key from its own credentials (never an environment variable)", () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials })
    expect(gw.publicKey).toBe('pk_live_xyz')
  })

  it('exposes no environment: the widget is always opened in live, fixed by the server', () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials })
    expect(gw).not.toHaveProperty('environment')
  })

  it('is null when the vendor credentials carry no public key', () => {
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials: { secret_key: 'sk_live_only' } })
    expect(gw.publicKey).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Credentials — read exclusively from gateway_credentials via encrypt.ts
// ---------------------------------------------------------------------------
describe('loadFedaPayGateway', () => {
  async function credentialRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'cred-1',
      gateway: 'fedapay',
      status: 'active',
      credentials_encrypted: toBytea(await encryptJson(credentials)),
      ...overrides,
    }
  }

  it('decrypts gateway_credentials and uses that key', async () => {
    mockMaybeSingle.mockResolvedValue({ data: await credentialRow(), error: null })
    const fetchMock = mockFetchOk(fedapayResponse({ status: 'approved' }))

    const gw = await loadFedaPayGateway('cred-1', { fetch: fetchMock })
    await gw.getTransactionStatus('123456')

    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer sk_live_abc')
  })

  it('rejects an unknown credential id', async () => {
    mockMaybeSingle.mockResolvedValue({ data: null, error: null })
    await expect(loadFedaPayGateway('missing')).rejects.toThrow()
  })

  it('rejects a credential belonging to another gateway', async () => {
    mockMaybeSingle.mockResolvedValue({ data: await credentialRow({ gateway: 'paydunya' }), error: null })
    await expect(loadFedaPayGateway('cred-1')).rejects.toThrow()
  })

  it('rejects a credential that is not active', async () => {
    mockMaybeSingle.mockResolvedValue({ data: await credentialRow({ status: 'revoquee' }), error: null })
    await expect(loadFedaPayGateway('cred-1')).rejects.toThrow()
  })

  it.each([
    ['sandbox secret key', { secret_key: 'sk_sandbox_abc', public_key: 'pk_live_xyz' }],
    ['sandbox public key', { secret_key: 'sk_live_abc', public_key: 'pk_sandbox_xyz' }],
  ])('rejects stored %s (live only, decision of 21 Dec) — the error never echoes the key', async (_label, stored) => {
    const blob = toBytea(await encryptJson(stored))
    mockMaybeSingle.mockResolvedValue({ data: await credentialRow({ credentials_encrypted: blob }), error: null })
    const err = (await loadFedaPayGateway('cred-1').catch((e: Error) => e)) as Error
    expect(err).toBeInstanceOf(Error)
    expect(`${err.message} ${JSON.stringify(err)}`).not.toMatch(/sk_|pk_/)
  })

  it('stored credentials from before the decision (environment field) are read as live, the field ignored', async () => {
    const blob = toBytea(await encryptJson({ ...credentials, environment: 'sandbox' }))
    mockMaybeSingle.mockResolvedValue({ data: await credentialRow({ credentials_encrypted: blob }), error: null })
    const fetchMock = mockFetchOk(fedapayResponse({ status: 'approved' }))
    const gw = await loadFedaPayGateway('cred-1', { fetch: fetchMock })
    await gw.getTransactionStatus('123456')
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.fedapay.com/v1/transactions/123456?include=currency')
  })

  it('rejects decrypted credentials with a missing secret_key', async () => {
    const bad = toBytea(await encryptJson({ public_key: 'pk_live_xyz' }))
    mockMaybeSingle.mockResolvedValue({ data: await credentialRow({ credentials_encrypted: bad }), error: null })
    await expect(loadFedaPayGateway('cred-1')).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// Guard — the production FedaPay code never reads the environment. Credentials
// come exclusively from gateway_credentials.credentials_encrypted.
// ---------------------------------------------------------------------------
describe('FedaPay module — no environment access', () => {
  it.each(['index.ts', 'config.ts'])('%s contains no process.env reference', (file) => {
    const source = readFileSync(resolve(__dirname, '..', file), 'utf8')
    expect(source).not.toMatch(/process\.env/)
  })
})

describe('refusal diagnostic — never the buyer data (audit of 22 Dec)', () => {
  it('phone numbers and e-mails quoted by FedaPay are masked in the test-page diagnostic', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ message: 'Numéro +2290166000000 refusé pour guard@example.test', errors: { phone_number: ['0166000000 invalide'] } }), { status: 422 }),
    )
    const gw = createFedaPayGateway({ credentialId: 'cred-1', credentials, fetch: fetchMock })
    const err = (await gw.captureDirect({ externalId: '1', paymentToken: 'tok_x', gatewayMethodCode: 'mtn_open' }).catch((e: Error) => e)) as FedaPayApiError
    expect(err.refusal).toMatchObject({ message: 'Numéro [numéro] refusé pour [e-mail]', fields: [{ name: 'phone_number', messages: ['[numéro] invalide'] }] })
  })
})
