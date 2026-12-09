// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { IdentityForm, type IdentityFormState } from '../IdentityForm'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const countries = [
  { code: 'BJ', name: 'Bénin' },
  { code: 'TG', name: 'Togo' },
]

afterEach(() => cleanup())

describe('IdentityForm — step 1 of the S4 test checkout', () => {
  it('offers the countries from our reference data, and requires e-mail, phone and country', () => {
    render(<IdentityForm paymentLinkId={LINK} countries={countries} action={vi.fn()} />)

    const options = screen.getAllByRole('option').map((o) => (o as HTMLOptionElement).value).filter(Boolean)
    expect(options).toEqual(['BJ', 'TG'])
    expect((screen.getByLabelText(/E-mail/) as HTMLInputElement).required).toBe(true)
    expect((screen.getByLabelText(/Téléphone/) as HTMLInputElement).required).toBe(true)
    expect((screen.getByLabelText(/Pays/) as HTMLSelectElement).required).toBe(true)
  })

  it('submits e-mail, phone, country and the payment link to the server action', async () => {
    const action = vi.fn<(state: IdentityFormState, data: FormData) => Promise<IdentityFormState>>(async () => ({ error: null }))
    render(<IdentityForm paymentLinkId={LINK} countries={countries} action={action} />)

    fireEvent.change(screen.getByLabelText(/E-mail/), { target: { value: 'buyer@example.com' } })
    fireEvent.change(screen.getByLabelText(/Téléphone/), { target: { value: '+22966000001' } })
    fireEvent.change(screen.getByLabelText(/Pays/), { target: { value: 'BJ' } })
    fireEvent.submit(screen.getByRole('button', { name: /Continuer/ }).closest('form')!)

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    const data = action.mock.calls[0][1]
    expect(Object.fromEntries(data.entries())).toEqual({ link: LINK, email: 'buyer@example.com', phone: '+22966000001', country: 'BJ' })
  })

  it('shows the error the server action returns', async () => {
    const action = vi.fn(async (): Promise<IdentityFormState> => ({ error: 'Numéro de téléphone invalide.' }))
    render(<IdentityForm paymentLinkId={LINK} countries={countries} action={action} />)

    fireEvent.change(screen.getByLabelText(/E-mail/), { target: { value: 'buyer@example.com' } })
    fireEvent.change(screen.getByLabelText(/Téléphone/), { target: { value: 'x' } })
    fireEvent.change(screen.getByLabelText(/Pays/), { target: { value: 'BJ' } })
    fireEvent.submit(screen.getByRole('button', { name: /Continuer/ }).closest('form')!)

    await screen.findByText('Numéro de téléphone invalide.')
  })
})
