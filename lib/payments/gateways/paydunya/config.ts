import type { NormalizedStatus } from '@/lib/payments/gateway'

// Live only (decision of 21 Dec): the sandbox has another base URL and
// test_private_... keys, both unknown here.
export const PAYDUNYA_API_BASE_URL = 'https://app.paydunya.com/api/v1'
export const PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX = 'live_private_'
/** Characters of the three keys: they travel in HTTP headers. */
export const PAYDUNYA_KEY = /^[A-Za-z0-9_-]{1,200}$/

// V1: XOF only, checked BEFORE the call: PayDunya never names a currency,
// neither in the request nor in the status answer (proven 31 Dec).
export const PAYDUNYA_SUPPORTED_CURRENCY = 'XOF'
/** Smaller invoices are refused (code 4003, proven 31 Dec). */
export const PAYDUNYA_MIN_AMOUNT = 200

export const PAYDUNYA_CREATE_TIMEOUT_MS = 20_000
export const PAYDUNYA_CAPTURE_TIMEOUT_MS = 20_000
export const PAYDUNYA_READ_TIMEOUT_MS = 10_000

export const PAYDUNYA_OK = '00'
/** PayDunya refuses invalid keys with HTTP 200 and this code, on creation and on reading (proven 31 Dec). */
export const PAYDUNYA_KEYS_REFUSED = '1001'
/** Its codes are bare digits, which our journal never repeats: named here. */
export const PAYDUNYA_CODES: Readonly<Record<string, string>> = {
  [PAYDUNYA_KEYS_REFUSED]: 'KEYS_REFUSED',
  '4003': 'AMOUNT_BELOW_MINIMUM',
  '4004': 'NOT_FOUND',
}

/**
 * `cancelled` is an abandoned or expired invoice (30 minutes, proven 31 Dec),
 * never a failure: treated as pending (decision of 31 Dec), so that our last
 * check expires the attempt and a late payment can still be recorded.
 */
export const PAYDUNYA_STATUS_MAP: Readonly<Record<string, NormalizedStatus['status']>> = {
  pending: 'processing',
  cancelled: 'processing',
  completed: 'succeeded',
  failed: 'failed',
}

export interface Payer {
  name: string
  email: string
  phone: string
  /** The invoice token. */
  token: string
}

/**
 * How one method is captured, by its `channels` value (our gateway_method_code):
 * - `softpay`: one POST /softpay/{path}. `link`: the answer must carry a link
 *   to open; otherwise the buyer confirms on the phone.
 * - `invoice_page`: the method asks for an OTP, which SioPay never collects: the
 *   buyer pays on the invoice page.
 *
 * A closed list in code, on purpose: the path and its field names go together,
 * and no data change can ever reach a debit endpoint or an OTP version of a
 * call (`orange-money-senegal` as a SoftPay path is the OTP one, never used).
 */
export type PayDunyaMethod =
  | { capture: 'softpay'; path: string; link: boolean; body: (payer: Payer) => Record<string, string> }
  | { capture: 'invoice_page' }

const onPhone = (path: string, body: (payer: Payer) => Record<string, string>): PayDunyaMethod => ({ capture: 'softpay', path, link: false, body })
const withLink = (path: string, body: (payer: Payer) => Record<string, string>): PayDunyaMethod => ({ capture: 'softpay', path, link: true, body })
const djamo = (country: string) =>
  withLink('djamo', (p) => ({ djamo_fullName: p.name, djamo_email: p.email, djamo_phone: p.phone, code_country: country, djamo_payment_token: p.token }))

// Field names copied from the official SoftPay page: they follow no rule.
export const PAYDUNYA_METHODS: ReadonlyMap<string, PayDunyaMethod> = new Map([
  ['mtn-benin', onPhone('mtn-benin', (p) => ({ mtn_benin_customer_fullname: p.name, mtn_benin_email: p.email, mtn_benin_phone_number: p.phone, mtn_benin_wallet_provider: 'MTNBENIN', payment_token: p.token }))],
  ['moov-benin', onPhone('moov-benin', (p) => ({ moov_benin_customer_fullname: p.name, moov_benin_email: p.email, moov_benin_phone_number: p.phone, payment_token: p.token }))],
  ['celtiis-cash', onPhone('celtiis-cash', (p) => ({ celtiis_cash_customer_fullname: p.name, celtiis_cash_customer_email: p.email, celtiis_cash_phone_number: p.phone, payment_token: p.token }))],
  ['t-money-togo', onPhone('t-money-togo', (p) => ({ name_t_money: p.name, email_t_money: p.email, phone_t_money: p.phone, payment_token: p.token }))],
  // An address is mandatory and we have none: the country.
  ['moov-togo', onPhone('moov-togo', (p) => ({ moov_togo_customer_fullname: p.name, moov_togo_email: p.email, moov_togo_customer_address: 'Togo', moov_togo_phone_number: p.phone, payment_token: p.token }))],
  ['mtn-ci', onPhone('mtn-ci', (p) => ({ mtn_ci_customer_fullname: p.name, mtn_ci_email: p.email, mtn_ci_phone_number: p.phone, mtn_ci_wallet_provider: 'MTNCI', payment_token: p.token }))],
  ['moov-ci', onPhone('moov-ci', (p) => ({ moov_ci_customer_fullname: p.name, moov_ci_email: p.email, moov_ci_phone_number: p.phone, payment_token: p.token }))],
  ['free-money-senegal', onPhone('free-money-senegal', (p) => ({ customer_name: p.name, customer_email: p.email, phone_number: p.phone, payment_token: p.token }))],
  ['expresso-sn', onPhone('expresso-senegal', (p) => ({ expresso_sn_fullName: p.name, expresso_sn_email: p.email, expresso_sn_phone: p.phone, payment_token: p.token }))],
  ['wave-senegal', withLink('wave-senegal', (p) => ({ wave_senegal_fullName: p.name, wave_senegal_email: p.email, wave_senegal_phone: p.phone, wave_senegal_payment_token: p.token }))],
  ['wave-ci', withLink('wave-ci', (p) => ({ wave_ci_fullName: p.name, wave_ci_email: p.email, wave_ci_phone: p.phone, wave_ci_payment_token: p.token }))],
  ['orange-money-senegal', withLink('new-orange-money-senegal', (p) => ({ customer_name: p.name, customer_email: p.email, phone_number: p.phone, invoice_token: p.token }))],
  ['djamo-sn', djamo('sn')],
  ['djamo-ci', djamo('ci')],
  ['orange-money-ci', { capture: 'invoice_page' }],
  ['wizall-senegal', { capture: 'invoice_page' }],
])
