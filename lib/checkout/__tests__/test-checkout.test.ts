import { describe, it, expect } from 'vitest'
import { isTestCheckoutEnabled, parseIdentity, FEE_DISCLAIMER } from '../test-checkout'

describe('isTestCheckoutEnabled — the S4 test page is off unless explicitly enabled, never in production', () => {
  it.each([
    [{ ENABLE_TEST_CHECKOUT: '1' }, true],
    [{ ENABLE_TEST_CHECKOUT: '1', VERCEL_ENV: 'preview' }, true],
    [{ ENABLE_TEST_CHECKOUT: '1', VERCEL_ENV: 'development' }, true],
    [{}, false],
    [{ ENABLE_TEST_CHECKOUT: 'true' }, false],
    [{ ENABLE_TEST_CHECKOUT: '0' }, false],
    [{ ENABLE_TEST_CHECKOUT: '1', VERCEL_ENV: 'production' }, false],
  ])('%j → %s', (env, expected) => {
    expect(isTestCheckoutEnabled(env)).toBe(expected)
  })
})

describe('parseIdentity — step 1 (identity)', () => {
  it('normalises the e-mail (trim, lower case) and the country code (upper case)', () => {
    expect(parseIdentity({ email: '  Buyer@Example.COM ', phone: '+22966000001', country: 'bj' })).toEqual({
      ok: true,
      identity: { email: 'buyer@example.com', phone: '+22966000001', country: 'BJ' },
    })
  })

  it.each([
    ['e-mail missing', { email: '', phone: '+22966000001', country: 'BJ' }, 'email'],
    ['e-mail malformed', { email: 'not-an-email', phone: '+22966000001', country: 'BJ' }, 'email'],
    ['phone missing', { email: 'a@b.co', phone: '', country: 'BJ' }, 'phone'],
    ['phone malformed', { email: 'a@b.co', phone: '66-00-00', country: 'BJ' }, 'phone'],
    ['country missing', { email: 'a@b.co', phone: '+22966000001', country: '' }, 'country'],
    ['country not a code', { email: 'a@b.co', phone: '+22966000001', country: 'Benin' }, 'country'],
  ])('%s → refused on that field', (_label, raw, field) => {
    expect(parseIdentity(raw)).toEqual({ ok: false, field })
  })
})

describe('FEE_DISCLAIMER', () => {
  it('warns that the amount debited may differ, without computing or showing any fee', () => {
    expect(FEE_DISCLAIMER).toBe('Le montant débité peut différer légèrement du prix affiché, selon les frais de la passerelle de paiement.')
    expect(FEE_DISCLAIMER).not.toMatch(/\d/)
  })
})
