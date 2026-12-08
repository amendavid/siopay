import { describe, it, expect } from 'vitest'
import { fedapayWebhookSchema } from '../webhook'
import { parseIncomingWebhook } from '@/lib/payments/webhook-schemas'
import '@/lib/payments/gateways'

describe('fedapayWebhookSchema — only the reference is extracted', () => {
  it('transaction event → the FedaPay transaction id as externalId, nothing else', () => {
    const forged = { name: 'transaction.approved', entity: { id: 114700955, status: 'approved', amount: 999999 } }
    expect(fedapayWebhookSchema.parse(forged)).toEqual({ externalId: '114700955' })
  })

  it('accepts a string id', () => {
    expect(fedapayWebhookSchema.parse({ name: 'transaction.declined', entity: { id: '42' } })).toEqual({ externalId: '42' })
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
    expect(parseIncomingWebhook('fedapay', { name: 'transaction.approved', entity: { id: 7 } })).toEqual({ externalId: '7' })
  })
})
