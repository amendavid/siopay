import { describe, it, expect } from 'vitest'
import { fedapayWebhookSchema } from '../webhook'
import { parseIncomingWebhook } from '@/lib/payments/webhook-schemas'
import '@/lib/payments/gateways'

describe('fedapayWebhookSchema — only the reference is extracted', () => {
  it('transaction event → the FedaPay transaction id as externalId, nothing else', () => {
    const forged = { name: 'transaction.approved', entity: { id: 114700955, status: 'approved', amount: 999999 } }
    expect(fedapayWebhookSchema.parse(forged)).toEqual({ externalId: '114700955', eventName: 'transaction.approved' })
  })

  // Real FedaPay webhook shape, confirmed by live payments on 21 Dec 2026
  // (115051345, 115051946, 115052500) — anonymised: ids and reference
  // replaced, metadata.paid_customer emptied of any personal data.
  const REAL_SHAPE = {
    name: 'transaction.canceled',
    object: 'transaction',
    entity: {
      id: 100000001,
      reference: 'trx_anonymised_0000',
      status: 'canceled',
      last_error_code: 'INSUFFICIENT_FUND_ERROR',
      mode: 'mtn_open',
      metadata: { paid_customer: { firstname: 'X', lastname: 'Y', email: 'x@example.test' } },
    },
  }

  it('real webhook shape (21 Dec): entity.id is the reference, nothing else is read — not the status, the error code nor metadata', () => {
    const parsed = fedapayWebhookSchema.parse(REAL_SHAPE)
    // The event name is kept for the webhook_decision journal only — never to decide.
    expect(parsed).toEqual({ externalId: '100000001', eventName: 'transaction.canceled' })
    expect(JSON.stringify(parsed)).not.toMatch(/INSUFFICIENT|paid_customer|example\.test|trx_anonymised/)
  })

  it('an event name that is not a plain identifier is never kept as is', () => {
    expect(fedapayWebhookSchema.parse({ name: 'transaction.<b>x</b>', entity: { id: 9 } })).toEqual({ externalId: '9', eventName: 'invalid' })
  })

  it('accepts a string id', () => {
    expect(fedapayWebhookSchema.parse({ name: 'transaction.declined', entity: { id: '42' } })).toEqual({ externalId: '42', eventName: 'transaction.declined' })
  })

  it.each([
    ['a non-transaction event', { name: 'customer.created', entity: { id: 1 } }],
    ['no entity id', { name: 'transaction.approved', entity: {} }],
    ['an empty id', { name: 'transaction.approved', entity: { id: '' } }],
    ['no name', { entity: { id: 1 } }],
    ['not an object', 'transaction.approved'],
    ['null', null],
  ])('%s → null (ignored before any DB read)', (_label, raw) => {
    expect(fedapayWebhookSchema.parse(raw)).toBeNull()
  })

  it('is registered under the "fedapay" gateway code', () => {
    expect(parseIncomingWebhook('fedapay', { name: 'transaction.approved', entity: { id: 7 } })).toEqual({ externalId: '7', eventName: 'transaction.approved' })
  })
})
