/** Shapes seen live on 31 Dec 2026, with invented values. */
export const KEYS = { master_key: 'GUARDmaster-Qq9m-0hD0', private_key: 'live_private_GUARDprivate', token: 'GUARDtoken' }
export const HASH = 'GUARDhash85c6564b0e29c7955633594b'
export const BUYER = { name: 'GUARD Awa Diop', email: 'guard-buyer@example.test', phone: '770000001' }
export const PAGE = (token: string) => `https://payment.paydunya.com/payment/${token}`

export const created = (token: string) => ({ response_code: '00', response_text: PAGE(token), description: 'Checkout Invoice Created', token })

export const invoice = (token: string, over: Record<string, unknown> = {}, invoiceOver: Record<string, unknown> = {}) => ({
  response_code: '00',
  response_text: 'Transaction Found',
  hash: HASH,
  invoice: { token, items: {}, total_amount: 200, total_amount_without_fees: '200.00', description: 'Formation', ...invoiceOver },
  custom_data: {},
  mode: 'live',
  status: 'pending',
  customer: { name: BUYER.name, phone: BUYER.phone, email: BUYER.email, payment_method: null },
  receipt_url: 'https://paydunya.com/GUARDreceipt.pdf',
  ...over,
})

export const KEYS_REFUSED = { response_code: '1001', response_text: 'Invalid Masterkey Specified' }
export const TOO_SMALL = { response_code: '4003', response_text: 'GUARD minimum 200' }
export const NOT_FOUND = { response_code: '4004', response_text: 'Invoice Not Found' }

/** Nothing of this may ever reach a log, Sentry or the browser. */
export const SECRETS = ['GUARD', 'guard-buyer', BUYER.phone]
