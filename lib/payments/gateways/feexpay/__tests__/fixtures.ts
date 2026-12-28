/**
 * Real FeexPay answers of 24 Dec 2026 (live, MTN Benin, 100 F), masked: the
 * phone number, the shop, the references and the operator ids are invented,
 * the fields and their types are as received. A `failed` answer comes from the
 * same shape with the documented statuses.
 */
export const SHOP = 'shopGUARD123'
export const API_KEY = 'fp_GUARD_live_key'
export const BUYER = '2290199887766'

export const accepted = (reference: string, callbackInfo: string) => ({
  reference,
  message: 'Accepted',
  status: 'PENDING',
  amount: 100,
  description: 'SioPay qualification',
  callback_info: callbackInfo,
  phoneNumber: BUYER,
})

export const payment = (over: Record<string, unknown> = {}) => ({
  reference: 'ref-1',
  amount: 100,
  currency: 'XOF',
  shop: SHOP,
  phoneNumber: BUYER,
  status: 'PENDING',
  callback_info: 'tx-1',
  responsecode: 'PENDING',
  responsemsg: 'PENDING',
  transref: '00000000-0000-4000-8000-00000000000a',
  serviceref: '00000000-0000-4000-8000-00000000000b',
  comment: '',
  reason: '',
  description: 'SioPay qualification',
  date: '2026-12-24T15:10:00.863Z',
  operator_id: '00000000000',
  ...over,
})

/** HTTP 404 of an unknown reference: `FAILED` here is NOT a payment status. */
export const NOT_FOUND = { message: 'Resource not found', status: 'FAILED', code: 'NOT_FOUND', statusCode: 404 }

/** HTTP 401 of a blocked key. */
export const KEY_BLOCKED = { success: false, code: 'API_KEY_BLOCKED', message: 'Clé bloquée', statusCode: 401 }
