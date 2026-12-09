// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { openFedaPayWidget, type FedaPayWidgetOptions } from '../fedapay-widget'

const open = vi.fn()
const init = vi.fn<(options: FedaPayWidgetOptions) => { open: () => void }>(() => ({ open }))

beforeEach(() => {
  vi.clearAllMocks()
  window.FedaPay = { init, CHECKOUT_COMPLETED: 'CHECKOUT COMPLETE', DIALOG_DISMISSED: 'DIALOG DISMISSED' }
})
afterEach(() => {
  delete window.FedaPay
})

const params = { transactionId: '114700955', publicKey: 'pk_live_vendor', environment: 'live' as const }

describe('openFedaPayWidget', () => {
  it('opens the widget with the transaction id ALONE, the public key and the environment — never an amount or a description', async () => {
    await openFedaPayWidget({ ...params, onClosed: vi.fn() })

    const options = init.mock.calls[0][0]
    expect(Object.keys(options).sort()).toEqual(['environment', 'onComplete', 'public_key', 'transaction'])
    expect(options).toMatchObject({ public_key: 'pk_live_vendor', environment: 'live', transaction: { id: 114700955 } })
    expect(Object.keys(options.transaction)).toEqual(['id'])
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('onComplete: compares the reason to the FedaPay constants and never passes the transaction object on', async () => {
    const onClosed = vi.fn()
    await openFedaPayWidget({ ...params, onClosed })
    const onComplete = init.mock.calls[0][0].onComplete

    onComplete({ reason: 'CHECKOUT COMPLETE', transaction: { id: 1, metadata: { paid_customer: { email: 'x@y.z' } } } })
    onComplete({ reason: 'DIALOG DISMISSED', transaction: null })

    expect(onClosed.mock.calls).toEqual([[true], [false]])
  })

  it('a reason that is neither constant (e.g. a hard-coded look-alike) is not taken as a completed checkout', async () => {
    window.FedaPay = { init, CHECKOUT_COMPLETED: 'SOMETHING ELSE', DIALOG_DISMISSED: 'DIALOG DISMISSED' }
    const onClosed = vi.fn()
    await openFedaPayWidget({ ...params, onClosed })
    ;(init.mock.calls[0][0].onComplete)({ reason: 'CHECKOUT COMPLETE' })
    expect(onClosed).toHaveBeenCalledWith(false)
  })
})
