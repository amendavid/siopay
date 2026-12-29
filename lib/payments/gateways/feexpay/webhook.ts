import type { WebhookSchema } from '@/lib/payments/webhook-schemas'

/**
 * FeexPay webhook body: a flat object `{ reference, status, amount, ... }`
 * (documentation; `reference` confirmed live, 29 Dec). Only the payment reference is
 * extracted: everything else is forgeable or personal (phone, e-mail, names),
 * and the status always comes from the authenticated GET. The signature is
 * not checked (same rule as every gateway).
 */
const REFERENCE = /^[A-Za-z0-9_-]{1,100}$/

export const feexpayWebhookSchema: WebhookSchema = {
  parse(raw) {
    if (!raw || typeof raw !== 'object') return null
    const { reference } = raw as { reference?: unknown }
    return typeof reference === 'string' && REFERENCE.test(reference) ? { externalId: reference } : null
  },
}
