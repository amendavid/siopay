import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'

const { NotFound } = vi.hoisted(() => ({ NotFound: class NotFound extends Error {} }))
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new NotFound()
  }),
  redirect: vi.fn(),
}))
vi.mock('@/lib/checkout/test-checkout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/checkout/test-checkout')>()),
  listCountries: vi.fn(async () => [{ code: 'BJ', name: 'Bénin' }]),
  loadTestCheckout: vi.fn(async () => ({
    status: 'ouverte',
    title: 'Offre',
    price: { amount: 100, currency: 'XOF' },
    choices: [],
    otherMeans: 'widget',
    nameRequired: false,
    redirectPending: false,
    phone: { number: '0161000000', country: 'BJ' },
  })),
}))
vi.mock('@/lib/checkout/test-gateway-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/checkout/test-gateway-keys')>()),
  loadTestGatewayKeysStatus: vi.fn(async () => ({ gateway: 'fedapay', savedAt: '2026-12-19T15:20:00.000Z', publicKey: { prefix: 'pk_live_', length: 40 } })),
}))

import { loadTestGatewayKeysStatus } from '@/lib/checkout/test-gateway-keys'
import { GatewayKeysForm } from '@/components/test-checkout/GatewayKeysForm'
import { IdentityForm } from '@/components/test-checkout/IdentityForm'
import TestCheckoutPage from '../page'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const page = () => TestCheckoutPage({ searchParams: Promise.resolve({ link: LINK }) })

/** Every element of the rendered tree (server component output, not mounted). */
function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const props = node.props as { children?: ReactNode }
  return [node, ...elements(props.children)]
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ENABLE_TEST_CHECKOUT', '1')
  vi.stubEnv('VERCEL_ENV', 'preview')
})
afterEach(() => vi.unstubAllEnvs())

describe('test checkout page — vendor keys form access', () => {
  it('flag absent → 404, the keys status is never even read', async () => {
    vi.stubEnv('ENABLE_TEST_CHECKOUT', '')
    await expect(page()).rejects.toBeInstanceOf(NotFound)
    expect(loadTestGatewayKeysStatus).not.toHaveBeenCalled()
  })

  it('production deployment, even with the flag → 404', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    await expect(page()).rejects.toBeInstanceOf(NotFound)
    expect(loadTestGatewayKeysStatus).not.toHaveBeenCalled()
  })

  it('?session=…&edit=1 → step 1 again, for the SAME session, prefilled with its phone and country', async () => {
    const SESSION = '3f2b6c1e-8a4d-4c2b-9f1e-2d3c4b5a6e7f'
    const tree = await TestCheckoutPage({ searchParams: Promise.resolve({ session: SESSION, edit: '1' }) })
    const form = elements(tree).find((el) => el.type === IdentityForm)
    expect(form?.props).toMatchObject({ edit: { sessionId: SESSION, phone: '0161000000', country: 'BJ' } })
  })

  it('flag on, outside production → the keys form is rendered with the save time only', async () => {
    const tree = await page()
    const form = elements(tree).find((el) => el.type === GatewayKeysForm)
    expect(form).toBeDefined()
    expect(form!.props).toMatchObject({ paymentLinkId: LINK, savedAt: '2026-12-19T15:20:00.000Z', publicKey: { prefix: 'pk_live_', length: 40 } })
    expect(Object.keys(form!.props as object).sort()).toEqual(['action', 'paymentLinkId', 'publicKey', 'savedAt'])
  })
})
