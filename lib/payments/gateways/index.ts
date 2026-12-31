import type { PaymentGateway } from '@/lib/payments/gateway'
import { anomalyOf, logAttemptAnomaly } from '@/lib/payments/gateway-journal'
import { findTransactionByExternalId } from '@/lib/payments/idempotence'
import { registerWebhookSchema } from '@/lib/payments/webhook-schemas'
import { loadFedaPayGateway } from './fedapay'
import { fedapayWebhookSchema } from './fedapay/webhook'
import { loadFeexPayGateway } from './feexpay'
import { feexpayWebhookSchema } from './feexpay/webhook'
import { loadPayDunyaGateway } from './paydunya'
import { paydunyaWebhookSchema } from './paydunya/webhook'

// gateways.code → loader. Business code resolves a gateway from a
// gateway_credentials row and never imports an implementation directly.
const LOADERS: Readonly<Record<string, (credentialId: string) => Promise<PaymentGateway>>> = {
  fedapay: (credentialId) => loadFedaPayGateway(credentialId),
  feexpay: (credentialId) => loadFeexPayGateway(credentialId),
  paydunya: (credentialId) => loadPayDunyaGateway(credentialId),
}

registerWebhookSchema('fedapay', fedapayWebhookSchema)
registerWebhookSchema('feexpay', feexpayWebhookSchema)
registerWebhookSchema('paydunya', paydunyaWebhookSchema)

export async function loadGateway(credential: { id: string; gateway: string }): Promise<PaymentGateway> {
  const loader = LOADERS[credential.gateway]
  if (!loader) throw new Error(`No payment gateway implementation registered for "${credential.gateway}"`)
  return withReadJournal(await loader(credential.id), credential)
}

/**
 * Every failed read (status or search) leaves its journal line, whoever asked
 * for it — webhook, polling, reopening, new attempt. The error itself goes on
 * unchanged. Payment requests are journaled where they are made, with the
 * method at hand (checkout-payment.ts).
 */
export function withReadJournal(gateway: PaymentGateway, credential: { id: string; gateway: string }): PaymentGateway {
  const { singleCall } = gateway
  return {
    ...gateway,
    async getTransactionStatus(externalId) {
      try {
        return await gateway.getTransactionStatus(externalId)
      } catch (err) {
        const attempt = await findTransactionByExternalId(externalId, credential.id).catch(() => null)
        await logAttemptAnomaly('status_check_failed', { gateway: credential.gateway, ...anomalyOf(err), transactionId: attempt?.id ?? null, externalId })
        throw err
      }
    },
    ...(singleCall && {
      singleCall: {
        ...singleCall,
        async findReference(params) {
          try {
            return await singleCall.findReference(params)
          } catch (err) {
            await logAttemptAnomaly('reference_search_failed', { gateway: credential.gateway, ...anomalyOf(err), transactionId: params.transactionId, externalId: null })
            throw err
          }
        },
      },
    }),
  }
}
