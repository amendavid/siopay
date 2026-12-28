import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { normalizePhoneNumber, phoneForGateway, type CountryPhoneRules } from '../phone'

// Rules as they come from `countries` (migration 0038). Test data only: the
// module itself never names a country, a dialing code or a prefix.
const TEN_DIGITS_WITH_LEGACY: CountryPhoneRules = { dialCode: '229', numberLength: 10, legacyNumberLength: 8, legacyPrefix: '01' }
const NO_RULES: CountryPhoneRules = { dialCode: null, numberLength: null, legacyNumberLength: null, legacyPrefix: null }

describe('normalizePhoneNumber — country rules from our data', () => {
  it.each([
    ['old 8-digit format → the country prefix is added', '61000000', '0161000000'],
    ['10 digits already prefixed → unchanged', '0161000000', '0161000000'],
    ['international, with +', '+2290161000000', '0161000000'],
    ['international, with 00', '002290161000000', '0161000000'],
    ['dialing code without +', '2290161000000', '0161000000'],
    ['old format typed with the dialing code', '+22961000000', '0161000000'],
    ['spaces, dots and dashes are ignored', '01 61-00.00 00', '0161000000'],
  ])('%s', (_label, raw, expected) => {
    expect(normalizePhoneNumber(raw, TEN_DIGITS_WITH_LEGACY)).toEqual({ ok: true, number: expected })
  })

  it.each([
    ['wrong length', '016100000'],
    ['another country’s dialing code', '+2250161000000'],
    ['letters', '01610000AB'],
    ['empty', ''],
  ])('%s → refused', (_label, raw) => {
    expect(normalizePhoneNumber(raw, TEN_DIGITS_WITH_LEGACY)).toEqual({ ok: false })
  })

  it('country without rules → the number is kept as typed (no guess), still digits only', () => {
    expect(normalizePhoneNumber('+2250700000000', NO_RULES)).toEqual({ ok: true, number: '+2250700000000' })
    expect(normalizePhoneNumber('07 00 00 00 00', NO_RULES)).toEqual({ ok: true, number: '0700000000' })
    expect(normalizePhoneNumber('abc', NO_RULES)).toEqual({ ok: false })
  })
})

describe('phoneForGateway — gateway rule from our data', () => {
  it('gateway that keeps the national prefix → unchanged', () => {
    expect(phoneForGateway('0161000000', TEN_DIGITS_WITH_LEGACY, { keepsNationalPrefix: true })).toBe('0161000000')
  })

  it('gateway WITHOUT the prefix in direct collection → prefix removed just before the call', () => {
    expect(phoneForGateway('0161000000', TEN_DIGITS_WITH_LEGACY, { keepsNationalPrefix: false })).toBe('61000000')
  })

  it('gateway that expects the dialing code → added first, with or without the national prefix', () => {
    expect(phoneForGateway('0161000000', TEN_DIGITS_WITH_LEGACY, { keepsNationalPrefix: true, includesDialCode: true })).toBe('2290161000000')
    expect(phoneForGateway('0161000000', TEN_DIGITS_WITH_LEGACY, { keepsNationalPrefix: false, includesDialCode: true })).toBe('22961000000')
  })

  it('country without a prefix rule → unchanged whatever the gateway', () => {
    expect(phoneForGateway('0700000000', NO_RULES, { keepsNationalPrefix: false })).toBe('0700000000')
  })
})

describe('lib/phone.ts — no country in the code', () => {
  it('names no country, dialing code or prefix: every rule comes from the database', () => {
    const source = readFileSync(resolve(__dirname, '../phone.ts'), 'utf8')
    for (const literal of ['229', "'01'", 'BJ', 'Bénin', 'Benin', '225', '221', '228']) {
      expect(source).not.toContain(literal)
    }
  })
})
