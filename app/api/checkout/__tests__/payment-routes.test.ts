import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/checkout-payment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/checkout-payment')>()
  return { ...actual, openPayment: vi.fn(), onWidgetClosed: vi.fn() }
})
import {
  openPayment,
  onWidgetClosed,
  PaymentUnavailableError,
  SessionClosedError,
  SessionNotFoundError,
} from '@/lib/payments/checkout-payment'

import { POST as openRoute } from '../[sessionId]/payment/route'
import { POST as closedRoute } from '../[sessionId]/payment/closed/route'

const mockOpen = vi.mocked(openPayment)
const mockClosed = vi.mocked(onWidgetClosed)

const SESSION_ID = '3f2b6c1e-8a4d-4c2b-9f1e-2d3c4b5a6e7f'
const SECRETS = ['sk_live_LEAK', 'tok_LEAK', 'https://process.fedapay.com/tok_LEAK']

let ipSeq = 0
function post(body: unknown = {}): Request {
  return new Request(`https://siopay.test/api/checkout/${SESSION_ID}/payment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${++ipSeq % 250}` },
    body: JSON.stringify(body),
  })
}
const ctx = (sessionId: string = SESSION_ID) => ({ params: Promise.resolve({ sessionId }) })

let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
beforeEach(() => {
  vi.clearAllMocks()
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
})
afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

// ---------------------------------------------------------------------------
describe('POST /api/checkout/[sessionId]/payment — open the payment', () => {
  it('widget: the response holds ONLY the gateway transaction id and the public key', async () => {
    mockOpen.mockResolvedValue({ kind: 'widget', transactionId: '114700955', publicKey: 'pk_live_vendor' })

    const res = await openRoute(post(), ctx())
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ transactionId: '114700955', publicKey: 'pk_live_vendor' })
    expect(Object.keys(body).sort()).toEqual(['publicKey', 'transactionId'])
  })

  it('already paid → no widget fields at all', async () => {
    mockOpen.mockResolvedValue({ kind: 'already_paid' })

    const res = await openRoute(post(), ctx())

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ alreadyPaid: true })
  })

  it('ignores anything the browser sends (amount, status, ids): only the session id reaches the server logic', async () => {
    mockOpen.mockResolvedValue({ kind: 'already_paid' })

    await openRoute(post({ amount: 5000, description: 'x', transactionId: 1, status: 'approved' }), ctx())

    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockOpen).toHaveBeenCalledWith(SESSION_ID)
  })

  it('malformed session id → 400 without touching the payment logic', async () => {
    const res = await openRoute(post(), ctx('not-a-uuid'))
    expect(res.status).toBe(400)
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it.each([
    [new SessionNotFoundError('x'), 404, 'session_not_found'],
    [new SessionClosedError('x'), 409, 'session_closed'],
    [new PaymentUnavailableError('x'), 503, 'payment_unavailable'],
  ])('%s → %i with a generic error code', async (error, status, code) => {
    mockOpen.mockRejectedValue(error)
    const res = await openRoute(post(), ctx())
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: code })
  })

  it('unexpected error: generic 500, reported to Sentry, no secret in the response, Sentry or console', async () => {
    mockOpen.mockRejectedValue(new Error(`boom ${SECRETS.join(' ')}`))

    const res = await openRoute(post(), ctx())
    const text = await res.text()

    expect(res.status).toBe(500)
    expect(JSON.parse(text)).toEqual({ error: 'payment_unavailable' })
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
    // The route itself must not log anything: the only channel is Sentry,
    // fed with the original error object (Sentry's own scrubbing applies).
    expect(consoleSpies.every((s) => s.mock.calls.length === 0)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
describe('POST /api/checkout/[sessionId]/payment/closed — widget closed trigger', () => {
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

  it('unexpected error → generic 500, Sentry, nothing leaked', async () => {
    mockClosed.mockRejectedValue(new Error(`boom ${SECRETS.join(' ')}`))

    const res = await closedRoute(post(), ctx())
    const text = await res.text()

    expect(res.status).toBe(500)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
    expect(consoleSpies.every((s) => s.mock.calls.length === 0)).toBe(true)
  })
})
