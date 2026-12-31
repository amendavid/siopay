'use client'

import { useEffect, useState } from 'react'

interface ReturnStatusProps {
  sessionId: string
  /** The session is already paid in our database. */
  paid: boolean
  /** Payment page of this session, to choose another method; null when there is none. */
  checkoutUrl: string | null
}

const CHECK_MS = 5_000

/** Back from a payment page: asks the server, which checks at the gateway, until the payment is decided. */
export function ReturnStatus({ sessionId, paid, checkoutUrl }: ReturnStatusProps) {
  const [state, setState] = useState<'checking' | 'paid' | 'not_paid'>(paid ? 'paid' : 'checking')

  useEffect(() => {
    if (state !== 'checking') return
    const check = async () => {
      try {
        const res = await fetch(`/api/checkout/${sessionId}/payment/reopen`, { method: 'POST' })
        const body = await res.json().catch(() => ({}))
        if (res.ok && body.alreadyPaid) setState('paid')
        // Any other answer, or none, decides nothing: asked again.
        else if (body.error === 'new_attempt_required' || body.error === 'session_closed') setState('not_paid')
      } catch {}
    }
    void check()
    const timer = setInterval(() => void check(), CHECK_MS)
    return () => clearInterval(timer)
  }, [state, sessionId])

  if (state === 'paid') {
    return (
      <p role="status" className="text-success-600">
        Paiement reçu. Merci !
      </p>
    )
  }
  return (
    <div role="status" className="flex flex-col gap-2 text-ink-900">
      <p>{state === 'checking' ? 'Vérification en cours.' : "Le paiement n'a pas abouti."}</p>
      {state === 'checking' && (
        <p className="text-sm text-ink-700">
          Si vous avez payé, patientez : la confirmation peut prendre quelques minutes et cette page se met à jour toute seule.
        </p>
      )}
      {checkoutUrl && (
        <a href={checkoutUrl} className="text-sm text-brand-600 underline">
          Choisir un autre moyen
        </a>
      )}
    </div>
  )
}
