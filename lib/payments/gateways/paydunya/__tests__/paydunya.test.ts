import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'
vi.mock('@/lib/payments/idempotence', () => ({ findTransactionByExternalId: vi.fn() }))
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
vi.mock('@/lib/db/client', () => ({ createServerClient: () => { throw new Error('no database here') } }))

import { classifyCaptureError, isKeyRefusal } from '@/lib/payments/capture-outcome'
import { gatewayRefusalOf } from '@/lib/payments/gateway'
import { parseIncomingWebhook } from '@/lib/payments/webhook-schemas'
import '@/lib/payments/gateways'
import { PAYDUNYA_METHODS } from '../config'
import { createPayDunyaGateway } from '../index'
import { BUYER, created, invoice, KEYS, KEYS_REFUSED, NOT_FOUND, PAGE, SECRETS, TOO_SMALL } from './fixtures'

const TX = '5f49e529-5fe3-4936-900a-1746ab305774'
const TOKEN = 'inv_Tok-1'
const HOOK = 'https://siopay.test/api/webhooks/paydunya?x-vercel-protection-bypass=GUARDbypass'
const BACK = 'https://siopay.test/checkout/s/return'
const INIT = {
  transactionId: TX,
  money: { amount: 200, currency: 'XOF' },
  description: 'Formation',
  customer: { email: BUYER.email, fullName: BUYER.name },
  gatewayMethodCodes: ['wave-senegal'],
  webhookUrl: HOOK,
  returnUrl: BACK,
}
const CAPTURE = { externalId: TOKEN, paymentToken: TOKEN, gatewayMethodCode: 'moov-benin', phone: { number: BUYER.phone, country: 'BJ' }, customer: { name: BUYER.name, email: BUYER.email } }

const reply = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))
const gateway = (fetchMock: typeof fetch) => createPayDunyaGateway({ credentialId: 'cred-1', credentials: KEYS, fetch: fetchMock })
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('should have failed') }, (e: unknown) => e)
const sent = (f: ReturnType<typeof reply>) => JSON.parse(String(f.mock.calls[0][1]!.body))

let spies: ReturnType<typeof vi.spyOn>[]
beforeEach(() => {
  vi.clearAllMocks()
  spies = (['log', 'info', 'warn', 'error'] as const).map((s) => vi.spyOn(console, s).mockImplementation(() => {}))
  vi.mocked(findTransactionByExternalId).mockResolvedValue({
    id: TX, session_id: 's', space_id: 'sp', external_id: TOKEN, gateway_credential_id: 'cred-1', payment_status: 'pending', amount: 200, currency: 'XOF',
  })
})
const outputs = () =>
  JSON.stringify([spies.map((s) => s.mock.calls), vi.mocked(Sentry.captureMessage).mock.calls, vi.mocked(Sentry.captureException).mock.calls.map(([e, c]) => [String(e), c])])
afterEach(() => {
  for (const secret of SECRETS) expect(outputs()).not.toContain(secret)
  spies.forEach((s) => s.mockRestore())
})

describe('PayDunya — invoice creation', () => {
  it('three key headers, our amount, the chosen channel only, our id and our addresses', async () => {
    const f = reply(200, created(TOKEN))
    expect(await gateway(f).initiatePayment(INIT)).toEqual({ externalId: TOKEN, paymentToken: TOKEN, paymentUrl: null })
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://app.paydunya.com/api/v1/checkout-invoice/create')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    const headers = new Headers(init!.headers)
    expect([headers.get('paydunya-master-key'), headers.get('paydunya-private-key'), headers.get('paydunya-token')]).toEqual([KEYS.master_key, KEYS.private_key, KEYS.token])
    expect(sent(f)).toEqual({
      invoice: { total_amount: 200, description: 'Formation', channels: ['wave-senegal'] },
      store: { name: 'SioPay' },
      custom_data: { transaction_id: TX },
      actions: { callback_url: HOOK, return_url: BACK, cancel_url: BACK },
    })
  })

  it.each([
    ['a method paid on the invoice page (OTP)', { gatewayMethodCodes: ['wizall-senegal'], customer: { email: BUYER.email } }],
    ['the hosted page', { gatewayMethodCodes: ['wave-senegal', 'expresso-sn'], onHostedPage: true, customer: { email: BUYER.email } }],
  ])('%s → the invoice page is given, no name needed', async (_label, over) => {
    const f = reply(200, created(TOKEN))
    expect((await gateway(f).initiatePayment({ ...INIT, ...over })).paymentUrl).toBe(PAGE(TOKEN))
    expect(sent(f).invoice.channels).toEqual(over.gatewayMethodCodes)
  })

  it.each([
    ['another currency', { money: { amount: 200, currency: 'XAF' } }],
    ['less than 200', { money: { amount: 199, currency: 'XOF' } }],
    ['no webhook address', { webhookUrl: null }],
    ['no return address', { returnUrl: null }],
    ['an unknown method', { gatewayMethodCodes: ['orange-money-burkina'] }],
    ['no method at all: PayDunya would show everything the vendor ticked', { gatewayMethodCodes: [], onHostedPage: true }],
    ['no buyer name for a SoftPay method', { customer: { email: BUYER.email } }],
  ])('%s → refused here, no request', async (_label, over) => {
    const f = reply(200, created(TOKEN))
    expect(classifyCaptureError(await failure(gateway(f).initiatePayment({ ...INIT, ...over })))).toBe('rejected')
    expect(f).not.toHaveBeenCalled()
  })

  it('keys refused (HTTP 200, code 1001) → same marker as a 401', async () => {
    const err = await failure(gateway(reply(200, KEYS_REFUSED)).initiatePayment(INIT))
    expect(isKeyRefusal(err)).toBe(true)
    expect(gatewayRefusalOf(err)).toEqual({ httpStatus: 200, code: 'KEYS_REFUSED', fields: [] })
  })

  it('another refusal → named code, never PayDunya’s words', async () => {
    const err = await failure(gateway(reply(200, TOO_SMALL)).initiatePayment(INIT))
    expect(isKeyRefusal(err)).toBe(false)
    expect(gatewayRefusalOf(err)?.code).toBe('AMOUNT_BELOW_MINIMUM')
    expect(String(err)).not.toContain('GUARD')
  })
})

describe('PayDunya — SoftPay capture', () => {
  const softpay = [...PAYDUNYA_METHODS].flatMap(([code, m]) => (m.capture === 'softpay' ? [[code, m] as const] : []))

  it.each(softpay)('%s → one call, with the name, e-mail, phone and token in its own fields', async (code, m) => {
    const f = reply(200, { success: true, message: 'ok', ...(m.link ? { url: 'https://pay.wave.com/c/1' } : {}) })
    await gateway(f).captureDirect({ ...CAPTURE, gatewayMethodCode: code })
    expect(f).toHaveBeenCalledTimes(1)
    expect(f.mock.calls[0][0]).toBe(`https://app.paydunya.com/api/v1/softpay/${m.path}`)
    expect(Object.values(sent(f))).toEqual(expect.arrayContaining([BUYER.name, BUYER.email, BUYER.phone, TOKEN]))
  })

  it('never the OTP version of Orange Sénégal, nor a debit endpoint', () => {
    const paths = softpay.map(([, m]) => m.path)
    expect(paths).not.toContain('orange-money-senegal')
    expect(paths.join()).not.toMatch(/disburse|transfer|refund|card|paydunya/)
  })

  it('Orange Sénégal → the QR page, and the application link for a phone', async () => {
    const f = reply(200, { success: true, url: 'https://app.paydunya.com/orange-money?x=1', other_url: { om_url: 'https://sugu.orange-sonatel.com/a', maxit_url: 'https://sugu.orange-sonatel.com/b' } })
    expect(await gateway(f).captureDirect({ ...CAPTURE, gatewayMethodCode: 'orange-money-senegal' })).toEqual({
      url: 'https://app.paydunya.com/orange-money?x=1',
      mobileUrl: 'https://sugu.orange-sonatel.com/b',
    })
  })

  it('link in a Direct answer → journaled, never returned (28 Dec)', async () => {
    const f = reply(200, { success: true, url: 'https://evil.example/GUARD' })
    expect(await gateway(f).captureDirect(CAPTURE)).toBeUndefined()
    expect(outputs()).toContain('unexpected_payment_url')
  })

  it.each([
    ['HTTP 403', reply(403, { success: false, message: 'GUARD' }), 'rejected'],
    ['HTTP 422', reply(422, { success: false, message: 'GUARD' }), 'rejected'],
    ['keys refused', reply(200, KEYS_REFUSED), 'rejected'],
    ['success:false with HTTP 200', reply(200, { success: false, message: 'GUARD' }), 'uncertain'],
    ['not JSON', reply(200, '<html>'), 'uncertain'],
    ['HTTP 502', reply(502, {}), 'uncertain'],
    ['timeout', vi.fn<typeof fetch>(async () => { throw new DOMException('timed out', 'TimeoutError') }), 'uncertain'],
  ])('%s → %s classified, exactly one request', async (_label, f, expected) => {
    expect(classifyCaptureError(await failure(gateway(f).captureDirect(CAPTURE)))).toBe(expected)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an invoice-page method', { gatewayMethodCode: 'orange-money-ci' }],
    ['no name', { customer: undefined }],
    ['no phone', { phone: undefined }],
  ])('%s → refused here, no request', async (_label, over) => {
    const f = reply(200, { success: true })
    expect(classifyCaptureError(await failure(gateway(f).captureDirect({ ...CAPTURE, ...over })))).toBe('rejected')
    expect(f).not.toHaveBeenCalled()
  })
})

describe('PayDunya — status', () => {
  const status = (over: Record<string, unknown> = {}, inv: Record<string, unknown> = {}, http = 200) => {
    const f = reply(http, invoice(TOKEN, over, inv))
    return { f, result: gateway(f).getTransactionStatus(TOKEN) }
  }
  const money = { amount: 200, currency: 'XOF' }

  it.each([
    ['pending', 'processing'],
    ['cancelled', 'processing'],
    ['completed', 'succeeded'],
  ])('%s → %s, no alert', async (raw, expected) => {
    const { f, result } = status({ status: raw })
    expect(await result).toEqual({ status: expected, money })
    expect(f.mock.calls[0][0]).toBe(`https://app.paydunya.com/api/v1/checkout-invoice/confirm/${TOKEN}`)
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it('failed → failed, cause unknown', async () => {
    expect(await status({ status: 'failed' }).result).toEqual({ status: 'failed', money, failureReason: 'unknown' })
  })

  it.each([[200], ['200'], ['200.00']])('amount without fees %j → the price', async (amount) => {
    expect((await status({ status: 'completed' }, { total_amount_without_fees: amount }).result)?.status).toBe('succeeded')
  })

  it('fees paid by the buyer: total_amount is never compared', async () => {
    expect((await status({ status: 'completed' }, { total_amount: 206 }).result)?.status).toBe('succeeded')
  })

  it.each([
    ['another amount', {}, { total_amount_without_fees: '199.00' }],
    ['amount missing', {}, { total_amount_without_fees: undefined }],
    ['amount unreadable', {}, { total_amount_without_fees: '200 F' }],
    ['another token', {}, { token: 'other' }],
    ['the id of another transaction', { custom_data: { transaction_id: 'other' } }, {}],
    ['test mode', { mode: 'test' }, {}],
    ['unknown status', { status: 'on_hold' }, {}],
  ])('%s → unverifiable, with an alert', async (_label, over, inv) => {
    expect(await status({ status: 'completed', ...over }, inv).result).toBeNull()
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(outputs()).toContain('status_unreadable')
  })

  it('our row in another currency → unverifiable', async () => {
    vi.mocked(findTransactionByExternalId).mockResolvedValue({ id: TX, session_id: 's', space_id: 'sp', external_id: TOKEN, gateway_credential_id: 'c', payment_status: 'pending', amount: 200, currency: 'XAF' })
    expect(await status({ status: 'completed' }).result).toBeNull()
  })

  it('reference unknown here → no request', async () => {
    vi.mocked(findTransactionByExternalId).mockResolvedValue(null)
    const { f, result } = status()
    expect(await result).toBeNull()
    expect(f).not.toHaveBeenCalled()
  })

  it.each([
    ['HTTP 201', 201, invoice(TOKEN, { status: 'completed' })],
    ['invoice not found', 200, NOT_FOUND],
    ['keys refused', 200, KEYS_REFUSED],
    ['HTTP 500', 500, {}],
    ['another shape', 200, { response_code: '00' }],
  ])('%s → an error, never a status', async (_label, http, body) => {
    await failure(gateway(reply(http, body)).getTransactionStatus(TOKEN))
  })

  it('method used: ours when known, otherwise a journal line without alert', async () => {
    const using = (m: string) => status({ status: 'completed', customer: { payment_method: m } }).result
    expect(await using('orange_money_senegal')).toMatchObject({ reportedMethod: 'orange-money-senegal' })
    expect(await using('new_wallet')).toEqual({ status: 'succeeded', money })
    expect(outputs()).toContain('unknown_reported_method')
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })
})

describe('PayDunya — webhook', () => {
  it.each([
    ['the token of the form', { form: { 'data[invoice][token]': TOKEN, 'data[status]': 'completed', 'data[hash]': 'GUARD' } }, TOKEN],
    ['a malformed token', { form: { 'data[invoice][token]': '../x' } }, null],
    ['no token', { form: {} }, null],
    ['JSON', { data: { invoice: { token: TOKEN } } }, null],
  ])('%s', (_label, raw, expected) => {
    expect(parseIncomingWebhook('paydunya', raw)?.externalId ?? null).toBe(expected)
  })

  it('a form is noise for the other gateways', () => {
    const raw = { form: { 'data[invoice][token]': TOKEN, 'entity[id]': '42', reference: 'r' } }
    expect(parseIncomingWebhook('fedapay', raw)).toBeNull()
    expect(parseIncomingWebhook('feexpay', raw)).toBeNull()
  })
})
