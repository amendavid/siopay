import type { WebhookSchema } from '@/lib/payments/webhook-schemas'

/**
 * FedaPay webhook body: an event `{ name: 'transaction.<event>', entity: { id, ... } }`.
 * Only the transaction id is kept. The event name and every entity field
 * (status, amount...) are client-forgeable and never read: the status always
 * comes from the authenticated GET (no signature check, decision of 20 Sept).
 */
export const fedapayWebhookSchema: WebhookSchema = {
  parse(raw) {
    if (!raw || typeof raw !== 'object') return null
    const { name, entity } = raw as { name?: unknown; entity?: { id?: unknown } | null }
    if (typeof name !== 'string' || !name.startsWith('transaction.')) return null
    const id = entity?.id
    if ((typeof id !== 'number' && typeof id !== 'string') || String(id).trim() === '') return null
    return { externalId: String(id) }
  },
}
