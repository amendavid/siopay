import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: vi.fn() }))
vi.mock('@/lib/checkout/test-gateway-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/checkout/test-gateway-keys')>()),
  saveTestGatewayKeys: vi.fn(),
}))

import * as Sentry from '@sentry/nextjs'
import { saveTestGatewayKeys } from '@/lib/checkout/test-gateway-keys'
import { saveTestKeys } from '../actions'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const PUBLIC_KEY = 'pk_live_GUARD_public'
const SECRET_KEY = 'sk_live_GUARD_secret'
const INITIAL = { error: null, savedAt: null }

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries(fields)) data.set(k, v)
  return data
}
const valid = () => form({ link: LINK, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY })

let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ENABLE_TEST_CHECKOUT', '1')
  vi.stubEnv('VERCEL_ENV', 'preview')
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((s) => vi.spyOn(console, s))
})
afterEach(() => {
  vi.unstubAllEnvs()
  const printed = JSON.stringify(consoleSpies.map((s) => s.mock.calls))
  expect(printed).not.toContain('GUARD')
  consoleSpies.forEach((s) => s.mockRestore())
})

describe('saveTestKeys — server action of the vendor keys form', () => {
  it('flag absent → refused, nothing saved', async () => {
    vi.stubEnv('ENABLE_TEST_CHECKOUT', '')
    expect(await saveTestKeys(INITIAL, valid())).toEqual({ error: 'Page de test désactivée.', savedAt: null })
    expect(saveTestGatewayKeys).not.toHaveBeenCalled()
  })

  it('production deployment, even with the flag → refused, nothing saved', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    expect(await saveTestKeys(INITIAL, valid())).toEqual({ error: 'Page de test désactivée.', savedAt: null })
    expect(saveTestGatewayKeys).not.toHaveBeenCalled()
  })

  it('valid keys → saved, the answer carries the save time ONLY (no key)', async () => {
    vi.mocked(saveTestGatewayKeys).mockResolvedValue({ savedAt: '2026-12-19T15:20:00.000Z' })

    const state = await saveTestKeys(INITIAL, valid())

    expect(state).toEqual({ error: null, savedAt: '2026-12-19T15:20:00.000Z' })
    expect(JSON.stringify(state)).not.toContain('GUARD')
    expect(saveTestGatewayKeys).toHaveBeenCalledWith(LINK, { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY })
  })

  it('sandbox keys → refused (live only, decision of 21 Dec), nothing saved, the key not echoed', async () => {
    const state = await saveTestKeys(INITIAL, form({ link: LINK, publicKey: 'pk_sandbox_GUARD_x', secretKey: SECRET_KEY }))
    expect(state).toEqual({ error: 'Clés sandbox refusées : SioPay fonctionne uniquement en live.', savedAt: null })
    expect(saveTestGatewayKeys).not.toHaveBeenCalled()
  })

  it.each([
    ['publicKey', 'sk_live_GUARD_x', SECRET_KEY, 'Clé publique invalide : elle doit commencer par pk_live_.'],
    ['secretKey', PUBLIC_KEY, 'pk_live_GUARD_y', 'Clé secrète invalide : elle doit commencer par sk_live_.'],
  ])('%s with the wrong prefix → a clear message naming the expected prefix, nothing saved', async (_field, publicKey, secretKey, message) => {
    expect(await saveTestKeys(INITIAL, form({ link: LINK, publicKey, secretKey }))).toEqual({ error: message, savedAt: null })
    expect(saveTestGatewayKeys).not.toHaveBeenCalled()
  })

  it('an environment sent by an old form is ignored (never read)', async () => {
    vi.mocked(saveTestGatewayKeys).mockResolvedValue({ savedAt: '2026-12-21T10:00:00.000Z' })
    await saveTestKeys(INITIAL, form({ link: LINK, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY, environment: 'sandbox' }))
    expect(saveTestGatewayKeys).toHaveBeenCalledWith(LINK, { publicKey: PUBLIC_KEY, secretKey: SECRET_KEY })
  })

  it('invalid payment link id → refused, nothing saved', async () => {
    const state = await saveTestKeys(INITIAL, form({ link: 'nope', publicKey: PUBLIC_KEY, secretKey: SECRET_KEY }))
    expect(state.error).toBe('Lien de paiement invalide.')
    expect(saveTestGatewayKeys).not.toHaveBeenCalled()
  })

  it('unexpected failure → generic message; Sentry gets an error WITHOUT any key', async () => {
    vi.mocked(saveTestGatewayKeys).mockRejectedValue(Object.assign(new Error('boom'), { code: '23505', details: 'whatever' }))

    const state = await saveTestKeys(INITIAL, valid())

    expect(state).toEqual({ error: 'Impossible d’enregistrer les clés.', savedAt: null })
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(Sentry.captureException).mock.calls)).not.toContain('GUARD')
    expect(String((vi.mocked(Sentry.captureException).mock.calls[0][0] as Error).message)).not.toContain('GUARD')
  })
})
