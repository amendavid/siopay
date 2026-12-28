import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/checkout-payment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/checkout-payment')>()
  return { ...actual, reopenPayment: vi.fn(), startNewAttempt: vi.fn(), onWidgetClosed: vi.fn() }
})
import {
  reopenPayment,
  startNewAttempt,
  onWidgetClosed,
  CaptureRejectedError,
  InitiationRejectedError,
  InvalidPhoneError,
  PaymentMethodUnavailableError,
  PaymentUnavailableError,
  SessionClosedError,
  SessionNotFoundError,
  type PaymentResult,
} from '@/lib/payments/checkout-payment'

import { POST as reopenRoute } from '../[sessionId]/payment/reopen/route'
import { POST as attemptRoute } from '../[sessionId]/payment/attempts/route'
import { POST as closedRoute } from '../[sessionId]/payment/closed/route'

const mockReopen = vi.mocked(reopenPayment)
const mockAttempt = vi.mocked(startNewAttempt)
const mockClosed = vi.mocked(onWidgetClosed)

const SESSION_ID = '3f2b6c1e-8a4d-4c2b-9f1e-2d3c4b5a6e7f'
const ATTEMPT_KEY = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const SECRETS = ['sk_live_LEAK', 'tok_LEAK', 'https://process.fedapay.com/tok_LEAK']
const WIDGET: PaymentResult = { kind: 'widget', gatewayTransactionId: '114700955', publicKey: 'pk_live_vendor', environment: 'live' }

let ipSeq = 0
function post(body: unknown = {}): Request {
  return new Request(`https://siopay.test/api/checkout/${SESSION_ID}/payment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${++ipSeq % 250}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}
const ctx = (sessionId: string = SESSION_ID) => ({ params: Promise.resolve({ sessionId }) })

let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
beforeEach(() => {
  vi.clearAllMocks()
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
})
afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

// Both actions answer the same way; each is exercised through its own route.
const actions = [
  { name: 'reopen', route: reopenRoute, mock: mockReopen, body: {} },
  { name: 'new attempt', route: attemptRoute, mock: mockAttempt, body: { attemptKey: ATTEMPT_KEY } },
] as const

describe.each(actions)('POST payment/$name — shared answers', ({ route, mock, body }) => {
  it('widget: ONLY the gateway transaction id, the public key and the environment', async () => {
    mock.mockResolvedValue(WIDGET)

    const res = await route(post(body), ctx())
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toEqual({ gatewayTransactionId: '114700955', publicKey: 'pk_live_vendor', environment: 'live' })
    expect(Object.keys(json).sort()).toEqual(['environment', 'gatewayTransactionId', 'publicKey'])
  })

  it('already paid → no widget fields at all', async () => {
    mock.mockResolvedValue({ kind: 'already_paid' })
    const res = await route(post(body), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ alreadyPaid: true })
  })

  it('direct capture sent → { awaitingConfirmation: true } only (no id, no token)', async () => {
    mock.mockResolvedValue({ kind: 'awaiting_confirmation' })
    const res = await route(post(body), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ awaitingConfirmation: true })
  })

  it('direct capture clearly refused → 422 capture_rejected (nothing was sent: the UI offers a new attempt at once)', async () => {
    mock.mockRejectedValue(new CaptureRejectedError('tx-1', '114700955'))
    const res = await route(post(body), ctx())
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'capture_rejected' })
  })

  it('capture refused on a TEST session → the masked gateway refusal is added, for the test page (decision of 21 Dec)', async () => {
    mock.mockRejectedValue(new CaptureRejectedError('tx-1', '114700955', { httpStatus: 422, code: 'invalid_phone', message: 'Le numéro est invalide', fields: [{ name: 'phone_number', messages: ['invalide'] }] }))
    const res = await route(post(body), ctx())
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'capture_rejected', gatewayError: { httpStatus: 422, code: 'invalid_phone', message: 'Le numéro est invalide', fields: [{ name: 'phone_number', messages: ['invalide'] }] } })
  })

  it('creation clearly refused (4xx) → 422 initiation_rejected; the refusal only when the session is a test one', async () => {
    mock.mockRejectedValueOnce(new InitiationRejectedError('tx-1', null))
    const real = await route(post(body), ctx())
    expect(real.status).toBe(422)
    expect(await real.json()).toEqual({ error: 'initiation_rejected' })

    mock.mockRejectedValueOnce(new InitiationRejectedError('tx-2', { httpStatus: 422, code: 'invalid_phone', message: 'Le numéro est invalide', fields: [{ name: 'phone_number', messages: ['invalide'] }] }))
    const test = await route(post(body), ctx())
    expect(await test.json()).toEqual({ error: 'initiation_rejected', gatewayError: { httpStatus: 422, code: 'invalid_phone', message: 'Le numéro est invalide', fields: [{ name: 'phone_number', messages: ['invalide'] }] } })
  })

  it('OUR transaction id never reaches the browser, whatever the answer (decision of 24 Dec)', async () => {
    const OURS = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    const refusal = { httpStatus: 422, code: null, message: null, fields: [] }
    mock.mockResolvedValueOnce(WIDGET)
    for (const err of [new CaptureRejectedError(OURS, null, refusal), new InitiationRejectedError(OURS, refusal), new Error(`failed for ${OURS}`)]) mock.mockRejectedValueOnce(err)
    for (let i = 0; i < 4; i++) {
      const res = await route(post(body), ctx())
      expect((await res.text()) + JSON.stringify([...res.headers])).not.toContain(OURS)
    }
  })

  it('phone or country invalid for a direct capture → 400 invalid_phone', async () => {
    mock.mockRejectedValue(new InvalidPhoneError('x'))
    const res = await route(post(body), ctx())
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_phone' })
  })

  it('new attempt required → 409 with that code', async () => {
    mock.mockResolvedValue({ kind: 'new_attempt_required' })
    const res = await route(post(body), ctx())
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'new_attempt_required' })
  })

  it('new attempt required after a FAILED attempt → the normalised cause only (decision of 22 Dec)', async () => {
    mock.mockResolvedValue({ kind: 'new_attempt_required', failureReason: 'insufficient_balance' })
    const res = await route(post(body), ctx())
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'new_attempt_required', failureReason: 'insufficient_balance' })
  })

  it('malformed session id → 400 without touching the payment logic', async () => {
    const res = await route(post(body), ctx('not-a-uuid'))
    expect(res.status).toBe(400)
    expect(mock).not.toHaveBeenCalled()
  })

  it.each([
    [new SessionNotFoundError('x'), 404, 'session_not_found'],
    [new SessionClosedError('x'), 409, 'session_closed'],
    [new PaymentMethodUnavailableError('x'), 409, 'method_unavailable'],
    [new PaymentUnavailableError('x'), 503, 'payment_unavailable'],
  ])('%s → %i with a generic error code', async (error, status, code) => {
    mock.mockRejectedValue(error)
    const res = await route(post(body), ctx())
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: code })
  })

  it('unexpected error: generic 500, reported to Sentry, no secret in the response, nothing logged', async () => {
    mock.mockRejectedValue(new Error(`boom ${SECRETS.join(' ')}`))

    const res = await route(post(body), ctx())
    const text = await res.text()

    expect(res.status).toBe(500)
    expect(JSON.parse(text)).toEqual({ error: 'payment_unavailable' })
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
    expect(consoleSpies.every((s) => s.mock.calls.length === 0)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
describe('POST payment/reopen', () => {
  it('ignores anything the browser sends: only the session id reaches the server logic', async () => {
    mockReopen.mockResolvedValue({ kind: 'already_paid' })
    await reopenRoute(post({ amount: 5000, description: 'x', transactionId: 1, status: 'approved' }), ctx())
    expect(mockReopen).toHaveBeenCalledWith(SESSION_ID)
  })
})

describe('POST payment/attempts', () => {
  it('passes only the session id and the attempt_key on — never an amount, status or id from the browser', async () => {
    mockAttempt.mockResolvedValue(WIDGET)
    await attemptRoute(post({ attemptKey: ATTEMPT_KEY, amount: 5000, description: 'x', transactionId: 1, status: 'approved' }), ctx())
    expect(mockAttempt).toHaveBeenCalledWith(SESSION_ID, ATTEMPT_KEY, {}, {})
  })

  it('passes the chosen method and phone on, nothing else', async () => {
    mockAttempt.mockResolvedValue({ kind: 'awaiting_confirmation' })
    const choice = { paymentMethodId: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', phone: { number: '+22966000001', country: 'BJ' } }
    await attemptRoute(post({ attemptKey: ATTEMPT_KEY, ...choice, amount: 1, strategy: 'direct' }), ctx())
    expect(mockAttempt).toHaveBeenCalledWith(SESSION_ID, ATTEMPT_KEY, {}, choice)
  })

  it.each([
    ['payment method not a uuid', { paymentMethodId: 'mtn_open' }],
    ['phone number with letters', { phone: { number: '+229abc', country: 'BJ' } }],
    ['phone country not 2 letters', { phone: { number: '+22966000001', country: 'BEN' } }],
  ])('%s → 400, no attempt', async (_label, extra) => {
    const res = await attemptRoute(post({ attemptKey: ATTEMPT_KEY, ...extra }), ctx())
    expect(res.status).toBe(400)
    expect(mockAttempt).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', {}],
    ['not a uuid', { attemptKey: 'click-1' }],
    ['not a string', { attemptKey: 42 }],
    ['body not JSON', 'not json'],
  ])('attempt_key %s → 400, no attempt', async (_label, body) => {
    const res = await attemptRoute(post(body), ctx())
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_attempt_key' })
    expect(mockAttempt).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
describe('POST payment/closed — widget closed trigger', () => {
  it('reads nothing from the onComplete payload: only the session id is passed on', async () => {
    mockClosed.mockResolvedValue()

    const res = await closedRoute(
      post({ reason: 'CHECKOUT COMPLETE', transaction_id: 114700955, transaction_status: 'approved' }),
      ctx(),
    )

    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')
    expect(mockClosed).toHaveBeenCalledTimes(1)
    expect(mockClosed).toHaveBeenCalledWith(SESSION_ID)
  })

  it('malformed session id → 400, no verification', async () => {
    const res = await closedRoute(post(), ctx('../../etc'))
    expect(res.status).toBe(400)
    expect(mockClosed).not.toHaveBeenCalled()
  })

  it('unexpected error → generic 500, Sentry, nothing leaked, nothing logged', async () => {
    mockClosed.mockRejectedValue(new Error(`boom ${SECRETS.join(' ')}`))

    const res = await closedRoute(post(), ctx())
    const text = await res.text()

    expect(res.status).toBe(500)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
    expect(consoleSpies.every((s) => s.mock.calls.length === 0)).toBe(true)
  })
})
