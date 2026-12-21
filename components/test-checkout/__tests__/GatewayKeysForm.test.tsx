// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { GatewayKeysForm, type GatewayKeysFormState } from '../GatewayKeysForm'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const PUBLIC_KEY = 'pk_live_GUARD_public'
const SECRET_KEY = 'sk_live_GUARD_secret'

afterEach(() => cleanup())

function fill() {
  fireEvent.change(screen.getByLabelText(/Clé publique/), { target: { value: PUBLIC_KEY } })
  fireEvent.change(screen.getByLabelText(/Clé secrète/), { target: { value: SECRET_KEY } })
  fireEvent.submit(screen.getByRole('button', { name: /Enregistrer/ }).closest('form')!)
}

describe('GatewayKeysForm — FedaPay keys of the test vendor', () => {
  it('secret key is a password field; nothing autocompleted; all fields required', () => {
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={vi.fn()} />)
    const secret = screen.getByLabelText(/Clé secrète/) as HTMLInputElement
    expect(secret.type).toBe('password')
    expect(secret.autocomplete).toBe('off')
    expect((screen.getByLabelText(/Clé publique/) as HTMLInputElement).autocomplete).toBe('off')
    for (const label of [/Clé publique/, /Clé secrète/]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).required).toBe(true)
    }
    // Live only (decision of 21 Dec): no environment choice at all.
    expect(screen.queryByLabelText(/Environnement/)).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText(/Aucune clé enregistrée/)).toBeTruthy()
  })

  it('submits the link and both keys to the server action — nothing else', async () => {
    const action = vi.fn<(state: GatewayKeysFormState, data: FormData) => Promise<GatewayKeysFormState>>(async () => ({ error: null, savedAt: null }))
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={action} />)
    fill()
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect(Object.fromEntries(action.mock.calls[0][1].entries())).toEqual({ link: LINK, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY })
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

  it('shows the SHAPE of the saved public key (prefix and length), to spot a truncated or altered key', () => {
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt="2026-12-18T09:05:00.000Z" publicKey={{ prefix: 'pk_live_', length: 40 }} action={vi.fn()} />)
    expect(screen.getByText(/Clé publique enregistrée : pk_live_… \(40 caractères\)/)).toBeTruthy()
  })

  it('saved keys that this deployment cannot decrypt → said plainly', () => {
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt="2026-12-18T09:05:00.000Z" publicKey={null} action={vi.fn()} />)
    expect(screen.getByText(/indéchiffrable sur ce déploiement/)).toBeTruthy()
  })

  it('shows the error the server action returns', async () => {
    const action = vi.fn(async (): Promise<GatewayKeysFormState> => ({ error: 'Clé publique invalide.', savedAt: null }))
    render(<GatewayKeysForm paymentLinkId={LINK} savedAt={null} action={action} />)
    fill()
    await screen.findByText('Clé publique invalide.')
  })
})
