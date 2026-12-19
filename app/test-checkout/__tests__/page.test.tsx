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
  loadTestCheckout: vi.fn(),
}))
vi.mock('@/lib/checkout/test-gateway-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/checkout/test-gateway-keys')>()),
  loadTestGatewayKeysStatus: vi.fn(async () => ({ savedAt: '2026-12-19T15:20:00.000Z' })),
}))

import { loadTestGatewayKeysStatus } from '@/lib/checkout/test-gateway-keys'
import { GatewayKeysForm } from '@/components/test-checkout/GatewayKeysForm'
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

  it('flag on, outside production → the keys form is rendered with the save time only', async () => {
    const tree = await page()
    const form = elements(tree).find((el) => el.type === GatewayKeysForm)
    expect(form).toBeDefined()
    expect(form!.props).toMatchObject({ paymentLinkId: LINK, savedAt: '2026-12-19T15:20:00.000Z' })
    expect(Object.keys(form!.props as object).sort()).toEqual(['action', 'paymentLinkId', 'savedAt'])
  })
})
