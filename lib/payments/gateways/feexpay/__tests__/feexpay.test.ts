import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'
vi.mock('@/lib/payments/idempotence', () => ({ findTransactionByExternalId: vi.fn() }))
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
vi.mock('@/lib/db/client', () => ({ createServerClient: () => { throw new Error('no database here') } }))

import { classifyCaptureError } from '@/lib/payments/capture-outcome'
import { gatewayRefusalOf } from '@/lib/payments/gateway'
import { parseIncomingWebhook } from '@/lib/payments/webhook-schemas'
import '@/lib/payments/gateways'
import { createFeexPayGateway, normalizeFeexPayFailureReason } from '../index'
import { accepted, API_KEY, BUYER, KEY_BLOCKED, NOT_FOUND, payment, SHOP } from './fixtures'

const TX = '5f49e529-5fe3-4936-900a-1746ab305774'
const MONEY = { amount: 100, currency: 'XOF' }
const CALL = { transactionId: TX, money: MONEY, description: 'Formation été : 100% réussite !', gatewayMethodCode: 'mtn', phone: { number: BUYER, country: 'BJ' } }

const reply = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }))
const gateway = (fetchMock: typeof fetch) => createFeexPayGateway({ credentialId: 'cred-1', credentials: { api_key: API_KEY, shop_id: SHOP }, fetch: fetchMock })
const single = (fetchMock: typeof fetch) => gateway(fetchMock).singleCall!

let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(findTransactionByExternalId).mockResolvedValue({
    id: TX, session_id: 's', space_id: 'sp', external_id: 'ref-1', gateway_credential_id: 'cred-1', payment_status: 'pending', amount: 100, currency: 'XOF',
  })
})
afterEach(() => warn.mockRestore())

const outputs = () =>
  JSON.stringify([warn.mock.calls, vi.mocked(Sentry.captureMessage).mock.calls, vi.mocked(Sentry.captureException).mock.calls.map(([e, c]) => [String(e), c])])

describe('FeexPay — requestPayment (one call, never resent)', () => {
  it('POST requesttopay/{method}: our id in callback_info, plain description, reference returned', async () => {
    const fetchMock = reply(202, accepted('ref-1', TX))
    expect(await single(fetchMock).requestPayment(CALL)).toEqual({ externalId: 'ref-1' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api-v2.feexpay.me/api/transactions/public/requesttopay/mtn')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect(init!.signal).toBeInstanceOf(AbortSignal)
    expect(new Headers(init!.headers).get('authorization')).toBe(`Bearer ${API_KEY}`)
    expect(JSON.parse(String(init!.body))).toEqual({ shop: SHOP, amount: 100, phoneNumber: BUYER, description: 'Formation ete 100 reussite', callback_info: TX })
  })

  it('description: 40 characters at most (documented limit)', async () => {
    const fetchMock = reply(202, accepted('ref-1', TX))
    await single(fetchMock).requestPayment({ ...CALL, description: 'a'.repeat(90) })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body)).description).toHaveLength(40)
  })

  it.each([
    ['another currency than XOF', { money: { amount: 100, currency: 'XAF' } }],
    ['a method identifier that is a path', { gatewayMethodCode: '../payouts' }],
    ['a malformed phone', { phone: { number: '+229 01', country: 'BJ' } }],
  ])('%s → refused locally, no request at all', async (_label, over) => {
    const fetchMock = reply(202, accepted('ref-1', TX))
    const err = await single(fetchMock).requestPayment({ ...CALL, ...over }).catch((e: unknown) => e)
    expect(classifyCaptureError(err)).toBe('rejected')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['5xx', reply(502, { message: 'provider error' })],
    ['network error or timeout', vi.fn<typeof fetch>(async () => { throw new DOMException('timed out', 'TimeoutError') })],
    ['2xx without a reference', reply(202, { status: 'PENDING' })],
    ['2xx not JSON', vi.fn<typeof fetch>(async () => new Response('<html>', { status: 200 }))],
    ['2xx echoing another callback_info', reply(202, accepted('ref-1', 'someone-else'))],
  ])('%s → uncertain, exactly one request', async (_label, fetchMock) => {
    const err = await single(fetchMock).requestPayment(CALL).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(classifyCaptureError(err)).toBe('uncertain')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('4xx → clear refusal; what FeexPay says is not kept (key, shop, phone)', async () => {
    const fetchMock = reply(400, { statusCode: 400, message: [`numéro ${BUYER} refusé`, `boutique ${SHOP} clé ${API_KEY}`] })
    const err = await single(fetchMock).requestPayment(CALL).catch((e: unknown) => e)
    expect(classifyCaptureError(err)).toBe('rejected')
    const everything = JSON.stringify([gatewayRefusalOf(err), err, String(err)])
    for (const secret of [BUYER, SHOP, API_KEY]) expect(everything).not.toContain(secret)
  })

  it('a direct answer carrying a payment link → journaled as unexpected (gateway, method, HTTP status), without the link nor user_msisdn; the reference is kept', async () => {
    // Shape seen by Amen on free_sn (28 Dec), a redirection method.
    const fetchMock = reply(201, {
      reference: 'ref-9', order_id: 'ref-9', state: 'Paying', payment_token: 'tokGUARD', payment_url: 'https://pay.example/GUARD?m=buyer', user_msisdn: BUYER,
    })
    expect(await single(fetchMock).requestPayment({ ...CALL, gatewayMethodCode: 'moov' })).toEqual({ externalId: 'ref-9' })

    expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({
      event: 'gateway_anomaly', anomaly: 'unexpected_payment_url', gateway: 'feexpay', method: 'moov', httpStatus: 201, gatewayErrorCode: null, transactionId: TX, externalId: 'ref-9',
    })
    for (const leaked of ['pay.example', 'GUARD', BUYER]) expect(outputs()).not.toContain(leaked)
  })
})

describe('FeexPay — findReference (search by our id)', () => {
  it('found, everything matches → the reference', async () => {
    const fetchMock = reply(200, payment({ callback_info: TX }))
    expect(await single(fetchMock).findReference({ transactionId: TX, money: MONEY })).toEqual({ result: 'found', externalId: 'ref-1', status: 'processing' })
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api-v2.feexpay.me/api/transactions/public/single/status/${TX}?by=callback_info`)
  })

  it.each([
    ['SUCCESSFUL', 'succeeded'],
    ['FAILED', 'failed'],
    ['SOMETHING_NEW', null],
  ])('the same answer gives the status: %s → %s', async (status, expected) => {
    expect(await single(reply(200, payment({ callback_info: TX, status }))).findReference({ transactionId: TX, money: MONEY })).toMatchObject({ result: 'found', status: expected })
  })

  it('404 NOT_FOUND → none, although the body says FAILED', async () => {
    expect(await single(reply(404, NOT_FOUND)).findReference({ transactionId: TX, money: MONEY })).toEqual({ result: 'none' })
  })

  it.each([
    ['blocked key', 401, KEY_BLOCKED],
    ['404 of another kind (route)', 404, { message: 'Cannot GET', statusCode: 404 }],
    ['5xx', 503, {}],
  ])('%s → throws: absence is never concluded', async (_label, status, body) => {
    await expect(single(reply(status, body)).findReference({ transactionId: TX, money: MONEY })).rejects.toThrow()
  })

  it.each([
    ['callback_info', { callback_info: 'other' }],
    ['amount', { callback_info: TX, amount: 102 }],
    ['currency', { callback_info: TX, currency: 'XAF' }],
    ['currency_missing', { callback_info: TX, currency: undefined }],
    ['shop', { callback_info: TX, shop: 'another-shop' }],
  ])('%s differs → never attached, alerted', async (field, over) => {
    expect(await single(reply(200, payment(over))).findReference({ transactionId: TX, money: MONEY })).toEqual({ result: 'mismatch' })
    expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ level: 'error', extra: expect.objectContaining({ different: [field] }) }))
  })
})

describe('FeexPay — a payment is only read from an exact HTTP 200 (decision of 29 Dec)', () => {
  it.each([201, 202, 203])('HTTP %i with a perfect "SUCCESSFUL" body → refused, for the status and for the search', async (httpStatus) => {
    const body = payment({ status: 'SUCCESSFUL', callback_info: TX })
    await expect(gateway(reply(httpStatus, body)).getTransactionStatus('ref-1')).rejects.toMatchObject({ name: 'FeexPayApiError', status: httpStatus })
    await expect(single(reply(httpStatus, body)).findReference({ transactionId: TX, money: MONEY })).rejects.toMatchObject({ status: httpStatus })
  })

  it('the payment REQUEST still accepts a 202', async () => {
    expect(await single(reply(202, accepted('ref-1', TX))).requestPayment(CALL)).toEqual({ externalId: 'ref-1' })
  })
})

describe('FeexPay — getTransactionStatus', () => {
  it.each([
    ['PENDING', 'processing'],
    ['IN PENDING STATE', 'processing'],
    ['SUCCESSFUL', 'succeeded'],
  ])('%s → %s', async (raw, status) => {
    expect(await gateway(reply(200, payment({ status: raw }))).getTransactionStatus('ref-1')).toEqual({ status, money: MONEY })
  })

  it.each([
    ['PAYER_NOT_FOUND', 'invalid_number'],
    ['LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED', 'insufficient_balance'],
    ['', 'unknown'],
  ])('FAILED with reason %j → %s', async (reason, failureReason) => {
    expect(await gateway(reply(200, payment({ status: 'FAILED', reason }))).getTransactionStatus('ref-1')).toEqual({ status: 'failed', money: MONEY, failureReason })
  })

  it('404 with FAILED in its body → an error, never a failed payment', async () => {
    await expect(gateway(reply(404, NOT_FOUND)).getTransactionStatus('ref-1')).rejects.toMatchObject({ status: 404 })
  })

  it.each([
    ['another reference', { reference: 'ref-2' }],
    ['another amount', { amount: 102 }],
    ['currency missing', { currency: null }],
    ['another shop', { shop: 'another-shop' }],
    ['unknown status', { status: 'WHATEVER' }],
  ])('%s, even "SUCCESSFUL" → not applied, alerted', async (_label, over) => {
    expect(await gateway(reply(200, payment({ status: 'SUCCESSFUL', ...over }))).getTransactionStatus('ref-1')).toBeNull()
    expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ level: 'error' }))
  })

  it('reference unknown to us → no outbound call', async () => {
    vi.mocked(findTransactionByExternalId).mockResolvedValue(null)
    const fetchMock = reply(200, payment())
    expect(await gateway(fetchMock).getTransactionStatus('ref-1')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('COULD_NOT_PERFORM_TRANSACTION → a known code, classified unknown, no alert (29 Dec)', () => {
    expect(normalizeFeexPayFailureReason('COULD_NOT_PERFORM_TRANSACTION')).toBe('unknown')
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it('unknown failure code → unknown; a free text is never repeated', () => {
    expect(normalizeFeexPayFailureReason(`refused for ${BUYER}`)).toBe('unknown')
    expect(outputs()).not.toContain(BUYER)
  })
})

describe('FeexPay — webhook', () => {
  const body = { reference: 'ref-1', order_id: 'o', status: 'SUCCESSFUL', amount: 100, phoneNumber: BUYER, email: 'guard@example.test', first_name: 'GUARD' }

  it('extracts the reference ONLY', () => {
    expect(parseIncomingWebhook('feexpay', body)).toEqual({ externalId: 'ref-1' })
  })

  it.each([[null], [{}], [{ reference: 12 }], [{ reference: '' }], [{ reference: '../x' }]])('%j → ignored', (raw) => {
    expect(parseIncomingWebhook('feexpay', raw)).toBeNull()
  })
})
