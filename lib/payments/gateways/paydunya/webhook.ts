import type { WebhookSchema } from '@/lib/payments/webhook-schemas'

const TOKEN = /^[A-Za-z0-9_-]{1,100}$/

/**
 * PayDunya notification (IPN): a form whose fields are nested under `data`,
 * i.e. `data[invoice][token]=...`. Only that token is read: the status, the
 * `hash` (derived from the vendor's master key) and the buyer's details never
 * are. The status comes from the authenticated GET.
 */
export const paydunyaWebhookSchema: WebhookSchema = {
  parse(raw) {
    const form = raw && typeof raw === 'object' ? (raw as { form?: unknown }).form : null
    if (!form || typeof form !== 'object') return null
    const token = (form as Record<string, unknown>)['data[invoice][token]']
    return typeof token === 'string' && TOKEN.test(token) ? { externalId: token } : null
  },
}
