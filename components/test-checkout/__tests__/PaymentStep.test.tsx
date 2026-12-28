// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'

vi.mock('../fedapay-widget', () => ({ openFedaPayWidget: vi.fn() }))
import { openFedaPayWidget } from '../fedapay-widget'
import { PaymentStep } from '../PaymentStep'

const SESSION = '3f2b6c1e-8a4d-4c2b-9f1e-2d3c4b5a6e7f'
const MTN = { paymentMethodId: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', name: 'MTN Mobile Money Bénin' }
const PHONE = { number: '+22966000001', country: 'BJ' }
const props = { sessionId: SESSION, title: 'Formation test', price: { amount: 100, currency: 'XOF' }, directChoices: [MTN], widgetAvailable: true, phone: PHONE }

type Answer = { status: number; body: unknown }
let answers: Record<string, Answer[]>
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
  const key = url.split('/payment/')[1] ?? url
  const next = answers[key]?.shift() ?? { status: 200, body: {} }
  return new Response(next.status === 204 ? null : JSON.stringify(next.body), { status: next.status })
})
const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => url === `/api/checkout/${SESSION}/payment/${path}`)
const bodyOf = (call: [string, RequestInit?]) => (call[1]?.body ? JSON.parse(String(call[1].body)) : undefined)

beforeEach(() => {
  vi.clearAllMocks()
  answers = {}
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('PaymentStep — step 2 of the S4 test checkout', () => {
  it('shows the price with its currency and the fee notice', () => {
    render(<PaymentStep {...props} />)
    expect(screen.getByText(/100\s*XOF/)).toBeTruthy()
    expect(screen.getByText('Le montant débité peut différer légèrement du prix affiché, selon les frais de la passerelle de paiement.')).toBeTruthy()
  })

  it('direct method → POST attempts with a fresh attemptKey, the method and the phone; then "confirm on your phone" with a new attempt available AT ONCE', async () => {
    answers.attempts = [{ status: 200, body: { awaitingConfirmation: true } }, { status: 200, body: { awaitingConfirmation: true } }]
    render(<PaymentStep {...props} />)

    fireEvent.click(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }))
    await screen.findByText(/Confirmez le paiement sur votre téléphone/)

    const first = bodyOf(calls('attempts')[0] as [string, RequestInit])
    expect(first).toEqual({ attemptKey: expect.stringMatching(/^[0-9a-f-]{36}$/), paymentMethodId: MTN.paymentMethodId, phone: PHONE })

    const retry = screen.getByRole('button', { name: /MTN Mobile Money Bénin/ })
    expect((retry as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(retry)
    await waitFor(() => expect(calls('attempts')).toHaveLength(2))
    expect(bodyOf(calls('attempts')[1] as [string, RequestInit]).attemptKey).not.toBe(first.attemptKey)
  })

  it('clear refusal (422 capture_rejected) → message, new attempt possible immediately', async () => {
    answers.attempts = [{ status: 422, body: { error: 'capture_rejected' } }]
    render(<PaymentStep {...props} />)

    fireEvent.click(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }))

    await screen.findByText(/demande a été refusée/i)
    expect((screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('widget → POST attempts with the attemptKey only, then the widget opens on the returned transaction', async () => {
    answers.attempts = [{ status: 200, body: { gatewayTransactionId: '114700955', publicKey: 'pk_live_vendor', environment: 'live' } }]
    render(<PaymentStep {...props} />)

    fireEvent.click(screen.getByRole('button', { name: /Autre moyen de paiement/ }))

    await waitFor(() => expect(openFedaPayWidget).toHaveBeenCalledTimes(1))
    expect(bodyOf(calls('attempts')[0] as [string, RequestInit])).toEqual({ attemptKey: expect.any(String) })
    expect(vi.mocked(openFedaPayWidget).mock.calls[0][0]).toMatchObject({ gatewayTransactionId: '114700955', publicKey: 'pk_live_vendor' })
  })

  it('gateway without a widget → "Autre moyen de paiement" is hidden (decision of 24 Dec), the direct methods stay', () => {
    render(<PaymentStep {...props} widgetAvailable={false} />)
    expect(screen.queryByRole('button', { name: /Autre moyen de paiement/ })).toBeNull()
    expect(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ })).toBeTruthy()
  })

  it('no widget and no method for this country → said plainly', () => {
    render(<PaymentStep {...props} directChoices={[]} widgetAvailable={false} />)
    expect(screen.getByText(/Aucun moyen de paiement disponible/)).toBeTruthy()
  })

  it('widget closed → only a "closed" trigger is sent (no onComplete data), then the server status is asked', async () => {
    answers.attempts = [{ status: 200, body: { gatewayTransactionId: '114700955', publicKey: 'pk_live_vendor', environment: 'live' } }]
    answers.closed = [{ status: 204, body: null }]
    answers.reopen = [{ status: 200, body: { alreadyPaid: true } }]
    render(<PaymentStep {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /Autre moyen de paiement/ }))
    await waitFor(() => expect(openFedaPayWidget).toHaveBeenCalled())

    await act(async () => {
      vi.mocked(openFedaPayWidget).mock.calls[0][0].onClosed(true)
    })

    await screen.findByText(/Paiement reçu/)
    expect(calls('closed')).toHaveLength(1)
    expect(calls('closed')[0][1]?.body).toBeUndefined()
    expect(calls('reopen')).toHaveLength(1)
  })

  it('while awaiting the phone confirmation, the page polls reopen and shows success once paid', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    answers.attempts = [{ status: 200, body: { awaitingConfirmation: true } }]
    answers.reopen = [{ status: 200, body: { awaitingConfirmation: true } }, { status: 200, body: { alreadyPaid: true } }]
    render(<PaymentStep {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }))
    await screen.findByText(/Confirmez le paiement sur votre téléphone/)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    await screen.findByText(/Paiement reçu/)
    expect(calls('reopen')).toHaveLength(2)
  })

  it('test page: the real gateway refusal is shown (HTTP status, code, message, fields) — decision of 21 Dec', async () => {
    answers.attempts = [
      {
        status: 422,
        body: {
          error: 'capture_rejected',
          gatewayError: { httpStatus: 422, code: 'invalid_phone', message: 'Numéro invalide', fields: [{ name: 'phone_number', messages: ['format incorrect'] }] },
        },
      },
    ]
    render(<PaymentStep {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }))

    const box = await screen.findByTestId('gateway-error')
    expect(box.textContent).toContain('HTTP 422')
    expect(box.textContent).toContain('invalid_phone')
    expect(box.textContent).toContain('Numéro invalide')
    expect(box.textContent).toContain('phone_number')
    expect(box.textContent).toContain('format incorrect')
    expect((screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('creation refused (initiation_rejected) → message and a new attempt possible at once', async () => {
    answers.attempts = [{ status: 422, body: { error: 'initiation_rejected' } }]
    render(<PaymentStep {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }))
    await screen.findByText(/passerelle a refusé de créer le paiement/i)
    expect(screen.queryByTestId('gateway-error')).toBeNull()
  })

  it('"Modifier mes informations" → back to step 1 of the SAME session', () => {
    render(<PaymentStep {...props} />)
    const link = screen.getByRole('link', { name: /Modifier mes informations/ })
    expect(link.getAttribute('href')).toBe(`/test-checkout?session=${SESSION}&edit=1`)
  })

  it('a failed attempt: the raw normalised cause is shown (test page, decision of 22 Dec)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    answers.attempts = [{ status: 200, body: { awaitingConfirmation: true } }]
    answers.reopen = [{ status: 409, body: { error: 'new_attempt_required', failureReason: 'insufficient_balance' } }]
    render(<PaymentStep {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ }))
    await screen.findByText(/Confirmez le paiement sur votre téléphone/)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    await screen.findByText(/cause : insufficient_balance/)
  })

  it('no direct method available → only the widget option is offered', () => {
    render(<PaymentStep {...props} directChoices={[]} />)
    expect(screen.queryByRole('button', { name: /MTN/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Autre moyen de paiement/ })).toBeTruthy()
  })
})
