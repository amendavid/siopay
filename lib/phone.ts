/**
 * Phone numbers, normalized on the server before any gateway call (decision
 * of 21 Dec). Every rule is DATA (migration 0038): the country's dialing code,
 * national length and legacy format live on `countries`, whether a gateway
 * accepts the national prefix in direct collection lives on `gateways`. This
 * module never names a country, a dialing code or a prefix.
 */

export interface CountryPhoneRules {
  /** International dialing code, digits only, removed when typed. */
  dialCode: string | null
  /** Expected national number length. Null: no rule, the number is not rewritten. */
  numberLength: number | null
  /** An older national format still typed by buyers, completed by `legacyPrefix`. */
  legacyNumberLength: number | null
  legacyPrefix: string | null
}

export type NormalizedPhone = { ok: true; number: string } | { ok: false }

const SEPARATORS = /[\s.\-()]/g
const TYPED = /^(\+|00)?[0-9]{4,20}$/

/**
 * National number in the country's current format: dialing code removed,
 * legacy format completed with its prefix, length checked. A country without
 * rules keeps the number as typed (separators removed): nothing is guessed.
 */
export function normalizePhoneNumber(raw: string, rules: CountryPhoneRules): NormalizedPhone {
  const typed = raw.replace(SEPARATORS, '')
  if (!TYPED.test(typed)) return { ok: false }
  if (rules.numberLength === null) return { ok: true, number: typed }

  const international = typed.startsWith('+') || typed.startsWith('00')
  let digits = typed.replace(/^(\+|00)/, '')
  const nationalLengths = [rules.numberLength, rules.legacyNumberLength].filter((n): n is number => n !== null)

  if (rules.dialCode !== null) {
    const withDialCode = digits.startsWith(rules.dialCode) && nationalLengths.includes(digits.length - rules.dialCode.length)
    if (withDialCode) digits = digits.slice(rules.dialCode.length)
    else if (international) return { ok: false } // another country's number
  } else if (international) {
    return { ok: false } // no dialing code known: cannot tell the national part
  }

  if (rules.legacyNumberLength !== null && rules.legacyPrefix !== null && digits.length === rules.legacyNumberLength) {
    digits = rules.legacyPrefix + digits
  }
  return digits.length === rules.numberLength ? { ok: true, number: digits } : { ok: false }
}

/**
 * The number as one gateway accepts it in direct collection, computed just
 * before the request: a gateway that does not take the national prefix gets
 * the number without it, one that expects the dialing code gets it first.
 */
export function phoneForGateway(
  national: string,
  rules: CountryPhoneRules,
  gateway: { keepsNationalPrefix: boolean; includesDialCode?: boolean },
): string {
  const local = localNumber(national, rules, gateway)
  return gateway.includesDialCode && rules.dialCode !== null ? rules.dialCode + local : local
}

function localNumber(national: string, rules: CountryPhoneRules, gateway: { keepsNationalPrefix: boolean }): string {
  if (gateway.keepsNationalPrefix || rules.legacyPrefix === null || rules.numberLength === null) return national
  return national.length === rules.numberLength && national.startsWith(rules.legacyPrefix)
    ? national.slice(rules.legacyPrefix.length)
    : national
}
