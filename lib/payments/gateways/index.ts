import type { PaymentGateway } from '@/lib/payments/gateway'
import { registerWebhookSchema } from '@/lib/payments/webhook-schemas'
import { loadFedaPayGateway } from './fedapay'
import { fedapayWebhookSchema } from './fedapay/webhook'

// gateways.code → loader. Business code resolves a gateway from a
// gateway_credentials row and never imports an implementation directly.
const LOADERS: Readonly<Record<string, (credentialId: string) => Promise<PaymentGateway>>> = {
  fedapay: (credentialId) => loadFedaPayGateway(credentialId),
}

registerWebhookSchema('fedapay', fedapayWebhookSchema)

export async function loadGateway(credential: { id: string; gateway: string }): Promise<PaymentGateway> {
  const loader = LOADERS[credential.gateway]
  if (!loader) throw new Error(`No payment gateway implementation registered for "${credential.gateway}"`)
  return loader(credential.id)
}
