// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { GatewayKeysForm, type GatewayKeysFormState } from '../GatewayKeysForm'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const PUBLIC_KEY = 'pk_sandbox_GUARD_public'
const SECRET_KEY = 'sk_sandbox_GUARD_secret'

afterEach(() => cleanup())

function fill() {
  fireEvent.change(screen.getByLabelText(/Clé publique/), { target: { value: PUBLIC_KEY } })
  fireEvent.change(screen.getByLabelText(/Clé secrète/), { target: { value: SECRET_KEY } })
  fireEvent.change(screen.getByLabelText(/Environnement/), { target: { value: 'sandbox' } })
  fireEvent.submit(screen.getByRole('button', { name: /Enregistrer/ }).closest('form')!)
}

describe('GatewayKeysForm — FedaPay keys of the test vendor', () => {
  it('secret key is a password field; nothing autocompleted; all fields required', () => {
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={vi.fn()} />)
    const secret = screen.getByLabelText(/Clé secrète/) as HTMLInputElement
    expect(secret.type).toBe('password')
    expect(secret.autocomplete).toBe('off')
    expect((screen.getByLabelText(/Clé publique/) as HTMLInputElement).autocomplete).toBe('off')
    for (const label of [/Clé publique/, /Clé secrète/, /Environnement/]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).required).toBe(true)
    }
    expect(screen.getByText(/Aucune clé enregistrée/)).toBeTruthy()
  })

  it('submits link, both keys and the environment to the server action', async () => {
    const action = vi.fn<(state: GatewayKeysFormState, data: FormData) => Promise<GatewayKeysFormState>>(async () => ({ error: null, savedAt: null }))
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={action} />)
    fill()
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect(Object.fromEntries(action.mock.calls[0][1].entries())).toEqual({ link: LINK, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, environment: 'sandbox' })
  })

  it('after saving: only "enregistrées le …" is shown, the keys are never displayed again', async () => {
    const action = vi.fn(async (): Promise<GatewayKeysFormState> => ({ error: null, savedAt: '2026-12-19T15:20:00.000Z' }))
    const { container } = render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={action} />)
    fill()

    await screen.findByText(/Clés enregistrées le 19 décembre 2026/)
    expect(container.innerHTML).not.toContain('GUARD')
    expect((screen.getByLabelText(/Clé secrète/) as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText(/Clé publique/) as HTMLInputElement).value).toBe('')
  })

  it('keys saved earlier → "enregistrées le …" from the server, no key value', () => {
    const { container } = render(<GatewayKeysForm paymentLinkId={LINK} savedAt="2026-12-18T09:05:00.000Z" action={vi.fn()} />)
    expect(screen.getByText(/Clés enregistrées le 18 décembre 2026/)).toBeTruthy()
    expect(container.querySelectorAll('input[value]:not([type="hidden"])')).toHaveLength(0)
  })

  it('shows the error the server action returns', async () => {
    const action = vi.fn(async (): Promise<GatewayKeysFormState> => ({ error: 'Environnement invalide.', savedAt: null }))
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={action} />)
    fill()
    await screen.findByText('Environnement invalide.')
  })
})
