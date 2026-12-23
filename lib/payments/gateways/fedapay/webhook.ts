import type { WebhookSchema } from '@/lib/payments/webhook-schemas'

/**
 * FedaPay webhook body: an event `{ name: 'transaction.<event>', entity: { id, ... } }`.
 * Only the transaction id is used. The event name is copied, sanitised, to the
 * webhook_decision journal — never read to decide; every entity field (status,
 * amount, metadata with personal data...) is client-forgeable and never read:
 * the status always comes from the authenticated GET (no signature check,
 * decision of 20 Sept). Real shape proven on 21 Dec (AGENTS.md).
 */
const EVENT_NAME = /^[a-z_]+\.[a-z_]+$/

export const fedapayWebhookSchema: WebhookSchema = {
  parse(raw) {
    if (!raw || typeof raw !== 'object') return null
    const { name, entity } = raw as { name?: unknown; entity?: { id?: unknown } | null }
    if (typeof name !== 'string' || !name.startsWith('transaction.')) return null
    const id = entity?.id
    if ((typeof id !== 'number' && typeof id !== 'string') || String(id).trim() === '') return null
    // The name is kept for the webhook_decision journal only (never to decide);
    // anything that is not a plain event identifier is not echoed.
    return { externalId: String(id), eventName: EVENT_NAME.test(name) ? name : 'invalid' }
  },
}
