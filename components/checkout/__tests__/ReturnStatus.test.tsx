// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { ReturnStatus } from '../ReturnStatus'

let answers: { status: number; body: unknown }[]
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => {
  const next = answers.shift() ?? { status: 200, body: { awaitingConfirmation: true } }
  return new Response(JSON.stringify(next.body), { status: next.status })
})
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const props = { sessionId: 'sess', paid: false, checkoutUrl: '/test-checkout?session=sess' }

describe('ReturnStatus — back from a payment page', () => {
  it('asks the server until it says "paid"', async () => {
    answers = [{ status: 200, body: { redirect: { url: 'https://x.test', mobileUrl: null } } }, { status: 500, body: {} }, { status: 200, body: { alreadyPaid: true } }]
    render(<ReturnStatus {...props} />)
    expect(screen.getByText('Vérification en cours.')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(await screen.findByText(/Paiement reçu/)).toBeTruthy()
    expect(fetchMock.mock.calls.every(([url, init]) => url === '/api/checkout/sess/payment/reopen' && init?.method === 'POST' && !init.body)).toBe(true)
  })

  it('attempt over → says so, another method can be chosen', async () => {
    answers = [{ status: 409, body: { error: 'new_attempt_required' } }]
    render(<ReturnStatus {...props} />)
    expect(await screen.findByText(/n'a pas abouti/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Choisir un autre moyen' }).getAttribute('href')).toBe(props.checkoutUrl)
  })

  it('already paid in our database → no request', () => {
    render(<ReturnStatus {...props} paid />)
    expect(screen.getByText(/Paiement reçu/)).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
