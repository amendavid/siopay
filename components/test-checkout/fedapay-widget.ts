// FedaPay checkout widget, browser side (S4 test page). Proven live on 8 Dec:
// the widget opens on a server-created transaction with its id ALONE — an
// amount would make it create its own transaction.
export const FEDAPAY_CHECKOUT_SCRIPT = 'https://cdn.fedapay.com/checkout.js?v=1.1.7'

export interface FedaPayWidgetOptions {
  public_key: string
  environment: 'live'
  transaction: { id: number }
  onComplete: (response: unknown) => void
}

interface FedaPayGlobal {
  init(options: FedaPayWidgetOptions): { open(): void }
  CHECKOUT_COMPLETED: string
  DIALOG_DISMISSED: string
}

declare global {
  interface Window {
    FedaPay?: FedaPayGlobal
  }
}

function loadFedaPay(): Promise<FedaPayGlobal> {
  if (window.FedaPay) return Promise.resolve(window.FedaPay)
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = FEDAPAY_CHECKOUT_SCRIPT
    script.async = true
    script.onload = () => (window.FedaPay ? resolve(window.FedaPay) : reject(new Error('FedaPay checkout script loaded without FedaPay')))
    script.onerror = () => reject(new Error('FedaPay checkout script failed to load'))
    document.head.appendChild(script)
  })
}

/**
 * `onClosed(completed)` is the only thing that leaves this module: the
 * onComplete object carries personal data and a client-forgeable status, so
 * it is never read beyond its reason, compared to FedaPay's own constants.
 */
export async function openFedaPayWidget(params: {
  gatewayTransactionId: string
  publicKey: string
  onClosed: (completed: boolean) => void
}): Promise<void> {
  const FedaPay = await loadFedaPay()
  FedaPay.init({
    public_key: params.publicKey,
    // Always live (decision of 21 Dec): no test mode is ever opened.
    environment: 'live',
    transaction: { id: Number(params.gatewayTransactionId) },
    onComplete: (response) => {
      const reason = (response as { reason?: unknown } | null)?.reason
      params.onClosed(reason === FedaPay.CHECKOUT_COMPLETED)
    },
  }).open()
}
