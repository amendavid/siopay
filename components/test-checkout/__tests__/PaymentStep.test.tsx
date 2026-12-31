// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'

vi.mock('../fedapay-widget', () => ({ openFedaPayWidget: vi.fn() }))
import { openFedaPayWidget } from '../fedapay-widget'
import { PaymentStep } from '../PaymentStep'

const SESSION = '3f2b6c1e-8a4d-4c2b-9f1e-2d3c4b5a6e7f'
const MTN = { paymentMethodId: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', name: 'MTN Mobile Money Bénin', redirects: false }
const WAVE = { paymentMethodId: '7b1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', name: 'Wave Sénégal', redirects: true }
const PHONE = { number: '+22966000001', country: 'BJ' }
const props = { sessionId: SESSION, title: 'Formation test', price: { amount: 100, currency: 'XOF' }, choices: [MTN], otherMeans: 'widget' as const, nameRequired: false, redirectPending: false, phone: PHONE }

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
    render(<PaymentStep {...props} otherMeans={null} />)
    expect(screen.queryByRole('button', { name: /Autre moyen de paiement/ })).toBeNull()
    expect(screen.getByRole('button', { name: /MTN Mobile Money Bénin/ })).toBeTruthy()
  })

  it('no widget and no method for this country → said plainly', () => {
    render(<PaymentStep {...props} choices={[]} otherMeans={null} />)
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

  it('test page: a gateway refusal shows its HTTP status and error code, never a text (decisions of 21 and 29 Dec)', async () => {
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
    expect(box.textContent).not.toMatch(/Numéro invalide|phone_number|format incorrect/)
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

  describe('redirection (31 Dec)', () => {
    const QR = 'https://app.paydunya.com/qr'
    const APP = 'https://sugu.orange-sonatel.com/x'
    const redirecting = { ...props, choices: [WAVE], otherMeans: 'page' as const, nameRequired: true }
    const openTab = () => {
      const tab = { opener: {}, document: { title: '' }, location: { replace: vi.fn() }, close: vi.fn() }
      vi.stubGlobal('open', vi.fn(() => tab))
      return tab
    }
    const device = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
    const start = async () => {
      fireEvent.change(screen.getByLabelText('Nom complet'), { target: { value: ' Awa Diop ' } })
      fireEvent.click(screen.getByRole('button', { name: /Wave Sénégal/ }))
      await screen.findByText('Vérification en cours.')
    }

    it('computer → the page opens in a tab; name and phone sent; this page keeps checking', async () => {
      device('Windows')
      const tab = openTab()
      answers.attempts = [{ status: 200, body: { redirect: { url: QR, mobileUrl: APP } } }]
      render(<PaymentStep {...redirecting} />)
      await start()
      expect(tab.location.replace).toHaveBeenCalledWith(QR)
      expect(tab.opener).toBeNull()
      expect(bodyOf(calls('attempts')[0] as [string, RequestInit])).toMatchObject({ paymentMethodId: WAVE.paymentMethodId, phone: PHONE, customerName: 'Awa Diop' })
      expect(screen.queryByRole('button', { name: /Wave Sénégal/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Choisir un autre moyen' }))
      expect(screen.getByRole('button', { name: /Wave Sénégal/ })).toBeTruthy()
    })

    it('phone → the application, the QR code stays available', async () => {
      device('Mozilla/5.0 (Linux; Android 15)')
      const tab = openTab()
      answers.attempts = [{ status: 200, body: { redirect: { url: QR, mobileUrl: APP } } }]
      render(<PaymentStep {...redirecting} />)
      await start()
      expect(tab.location.replace).toHaveBeenCalledWith(APP)
      expect(screen.getByRole('link', { name: 'Ouvrir la page de paiement' }).getAttribute('href')).toBe(APP)
      expect(screen.getByRole('link', { name: 'Payer avec le QR code' }).getAttribute('href')).toBe(QR)
    })

    it('refused → the empty tab is closed, the methods stay offered', async () => {
      const tab = openTab()
      answers.attempts = [{ status: 422, body: { error: 'capture_rejected' } }]
      render(<PaymentStep {...redirecting} />)
      fireEvent.change(screen.getByLabelText('Nom complet'), { target: { value: 'Awa Diop' } })
      fireEvent.click(screen.getByRole('button', { name: /Wave Sénégal/ }))
      await screen.findByText(/Choisissez un autre moyen/)
      expect(tab.close).toHaveBeenCalled()
      expect(screen.getByRole('button', { name: /Wave Sénégal/ })).toBeTruthy()
    })

    it('no name → asked for, nothing sent', () => {
      render(<PaymentStep {...redirecting} />)
      fireEvent.click(screen.getByRole('button', { name: /Wave Sénégal/ }))
      expect(screen.getByText('Indiquez votre nom complet.')).toBeTruthy()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('hosted page → the country is sent, no name needed', async () => {
      openTab()
      answers.attempts = [{ status: 200, body: { redirect: { url: QR, mobileUrl: null } } }]
      render(<PaymentStep {...redirecting} />)
      fireEvent.click(screen.getByRole('button', { name: /Autre moyen de paiement/ }))
      await screen.findByText('Vérification en cours.')
      expect(bodyOf(calls('attempts')[0] as [string, RequestInit])).toEqual({ attemptKey: expect.any(String), phone: PHONE })
    })

    it('page reloaded during a redirection → still checking, then paid', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      answers.reopen = [{ status: 200, body: { redirect: { url: QR, mobileUrl: null } } }, { status: 200, body: { alreadyPaid: true } }]
      render(<PaymentStep {...redirecting} redirectPending />)
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(screen.getByRole('link', { name: 'Ouvrir la page de paiement' })).toBeTruthy()
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      await screen.findByText(/Paiement reçu/)
    })
  })

  it('no direct method available → only the widget option is offered', () => {
    render(<PaymentStep {...props} choices={[]} />)
    expect(screen.queryByRole('button', { name: /MTN/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Autre moyen de paiement/ })).toBeTruthy()
  })
})
