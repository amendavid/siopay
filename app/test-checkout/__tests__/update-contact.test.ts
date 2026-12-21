import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
const { Redirect } = vi.hoisted(() => ({ Redirect: class Redirect extends Error {} }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw Object.assign(new Redirect(url), { url })
  }),
  notFound: vi.fn(),
}))
vi.mock('@/lib/checkout/test-checkout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/checkout/test-checkout')>()),
  updateTestSessionContact: vi.fn(),
}))

import { redirect } from 'next/navigation'
import { updateTestSessionContact, TestCheckoutError } from '@/lib/checkout/test-checkout'
import { updateTestContact } from '../actions'

const SESSION = '3f2b6c1e-8a4d-4c2b-9f1e-2d3c4b5a6e7f'
const INITIAL = { error: null }

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries(fields)) data.set(k, v)
  return data
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ENABLE_TEST_CHECKOUT', '1')
  vi.stubEnv('VERCEL_ENV', 'preview')
})
afterEach(() => vi.unstubAllEnvs())

describe('updateTestContact — back to step 1 keeping the session (decision of 21 Dec)', () => {
  it('flag absent, or production → refused, nothing changed', async () => {
    vi.stubEnv('ENABLE_TEST_CHECKOUT', '')
    expect(await updateTestContact(INITIAL, form({ session: SESSION, phone: '0161000000', country: 'BJ' }))).toEqual({ error: 'Page de test désactivée.' })
    vi.stubEnv('ENABLE_TEST_CHECKOUT', '1')
    vi.stubEnv('VERCEL_ENV', 'production')
    expect(await updateTestContact(INITIAL, form({ session: SESSION, phone: '0161000000', country: 'BJ' }))).toEqual({ error: 'Page de test désactivée.' })
    expect(updateTestSessionContact).not.toHaveBeenCalled()
  })

  it('valid → the SAME session is updated (phone with spaces accepted) and step 2 of that session reopens', async () => {
    vi.mocked(updateTestSessionContact).mockResolvedValue(SESSION)
    const err = await updateTestContact(INITIAL, form({ session: SESSION, phone: '01 61 00 00 00', country: 'BJ' })).catch((e: unknown) => e)
    expect(updateTestSessionContact).toHaveBeenCalledWith(SESSION, { phone: '0161000000', country: 'BJ' })
    expect(redirect).toHaveBeenCalledWith(`/test-checkout?session=${SESSION}`)
    expect(err).toBeInstanceOf(Redirect)
  })

  it('invalid phone or session id → field error, nothing changed', async () => {
    expect(await updateTestContact(INITIAL, form({ session: SESSION, phone: 'abc', country: 'BJ' }))).toEqual({ error: 'Numéro de téléphone invalide.' })
    expect(await updateTestContact(INITIAL, form({ session: 'nope', phone: '0161000000', country: 'BJ' }))).toEqual({ error: 'Session de paiement invalide.' })
    expect(updateTestSessionContact).not.toHaveBeenCalled()
  })

  it('session closed or not a test session → clear message', async () => {
    vi.mocked(updateTestSessionContact).mockRejectedValue(new TestCheckoutError('closed'))
    expect(await updateTestContact(INITIAL, form({ session: SESSION, phone: '0161000000', country: 'BJ' }))).toEqual({
      error: 'Session close ou pays inconnu : impossible de modifier les informations.',
    })
  })
})
