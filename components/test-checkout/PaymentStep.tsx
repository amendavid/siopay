'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { FEE_DISCLAIMER } from '@/lib/checkout/fee-disclaimer'
import { openFedaPayWidget } from './fedapay-widget'

type Phase = 'choose' | 'awaiting' | 'paid'

interface PaymentStepProps {
  sessionId: string
  title: string
  price: { amount: number; currency: string }
  /** Methods the server resolved to direct capture; the widget covers the rest. */
  directChoices: { paymentMethodId: string; name: string }[]
  /** False: the gateway has no widget, "Autre moyen de paiement" is hidden (and refused by the server). */
  widgetAvailable: boolean
  phone: { number: string; country: string } | null
}

const POLL_MS = 5_000

const ERRORS: Record<string, string> = {
  capture_rejected: "La demande a été refusée par l'opérateur ou la passerelle. Vous pouvez réessayer.",
  initiation_rejected: 'La passerelle a refusé de créer le paiement. Vous pouvez réessayer.',
  invalid_phone: 'Numéro de téléphone ou pays invalide pour ce moyen de paiement.',
  new_attempt_required: "La demande précédente n'a pas abouti. Vous pouvez faire une nouvelle tentative.",
  method_unavailable: "Ce moyen de paiement n'est pas disponible.",
  session_closed: 'Cette session de paiement est close.',
}
const GENERIC_ERROR = 'Le paiement est momentanément indisponible. Réessayez.'

/** Error message + the raw normalised cause, if any (test page only; per-cause messages come in S7). */
function noticeFor(body: Record<string, unknown>): string {
  const message = ERRORS[String(body.error)] ?? GENERIC_ERROR
  const cause = typeof body.failureReason === 'string' && /^[a-z_]+$/.test(body.failureReason) ? body.failureReason : null
  return cause ? `${message} (cause : ${cause})` : message
}

/** The gateway's own refusal, sent for TEST sessions only (decision of 21 Dec). */
interface GatewayError {
  httpStatus: number
  code: string | null
  message: string | null
  fields: { name: string; messages: string[] }[]
}

function gatewayErrorFrom(body: Record<string, unknown>): GatewayError | null {
  const g = body.gatewayError
  if (!g || typeof g !== 'object' || typeof (g as GatewayError).httpStatus !== 'number') return null
  const e = g as GatewayError
  return {
    httpStatus: e.httpStatus,
    code: typeof e.code === 'string' ? e.code : null,
    message: typeof e.message === 'string' ? e.message : null,
    fields: Array.isArray(e.fields) ? e.fields.filter((f) => typeof f?.name === 'string' && Array.isArray(f.messages)) : [],
  }
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  if (res.status === 204) return {}
  return res.json().catch(() => ({}))
}

/**
 * Step 2 — pay. Every click is a NEW attempt with its own attemptKey; after a
 * direct capture the buyer can start another one at once (decision of 9 Dec:
 * no delay, the server never blocks). Amount, strategy and status are all
 * decided server-side; nothing from the widget's onComplete is sent.
 */
export function PaymentStep({ sessionId, title, price, directChoices, widgetAvailable, phone }: PaymentStepProps) {
  const [phase, setPhase] = useState<Phase>('choose')
  const [notice, setNotice] = useState<string | null>(null)
  const [gatewayError, setGatewayError] = useState<GatewayError | null>(null)
  const [busy, setBusy] = useState(false)
  const base = `/api/checkout/${sessionId}/payment`

  const checkStatus = useCallback(async () => {
    const res = await fetch(`${base}/reopen`, { method: 'POST' })
    const body = await readJson(res)
    if (res.ok && body.alreadyPaid) {
      setPhase('paid')
      setNotice(null)
    } else if (!res.ok && typeof body.error === 'string' && body.error !== 'payment_unavailable') {
      setNotice(noticeFor(body))
      setPhase('choose')
    }
  }, [base])

  // While a phone confirmation is pending, ask the server for the status.
  useEffect(() => {
    if (phase !== 'awaiting') return
    const timer = setInterval(() => void checkStatus(), POLL_MS)
    return () => clearInterval(timer)
  }, [phase, checkStatus])

  async function startAttempt(choice: { paymentMethodId: string } | null) {
    setBusy(true)
    setNotice(null)
    setGatewayError(null)
    try {
      const res = await fetch(`${base}/attempts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attemptKey: crypto.randomUUID(),
          ...(choice ? { paymentMethodId: choice.paymentMethodId, ...(phone ? { phone } : {}) } : {}),
        }),
      })
      const body = await readJson(res)

      if (res.ok && body.alreadyPaid) return setPhase('paid')
      if (res.ok && body.awaitingConfirmation) return setPhase('awaiting')
      if (res.ok && typeof body.gatewayTransactionId === 'string' && typeof body.publicKey === 'string') {
        setPhase('choose')
        await openFedaPayWidget({
          gatewayTransactionId: body.gatewayTransactionId,
          publicKey: body.publicKey,
          onClosed: async () => {
            // A trigger only: the server re-checks by GET and decides.
            await fetch(`${base}/closed`, { method: 'POST' })
            await checkStatus()
          },
        })
        return
      }
      setNotice(noticeFor(body))
      setGatewayError(gatewayErrorFrom(body))
    } catch {
      setNotice(GENERIC_ERROR)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="font-serif text-2xl text-ink-900">{title}</h1>
        <p className="font-serif text-3xl text-brand-500" data-amount>
          {new Intl.NumberFormat('fr-FR').format(price.amount)} {price.currency}
        </p>
        <p className="text-sm text-ink-500">{FEE_DISCLAIMER}</p>
      </header>

      {phase === 'paid' ? (
        <p role="status" className="rounded-md bg-ink-50 p-3 text-success-600">
          Paiement reçu. Merci !
        </p>
      ) : (
        <>
          {phase === 'awaiting' && (
            <div role="status" className="rounded-md border border-ink-300 p-3 text-ink-900">
              <p>Confirmez le paiement sur votre téléphone.</p>
              <p className="text-sm text-ink-700">
                Rien reçu, ou vous voulez changer de numéro ou de moyen de paiement ? Vous pouvez faire une nouvelle tentative
                tout de suite.
              </p>
            </div>
          )}
          {notice && (
            <p role="alert" className="text-sm text-danger-500">
              {notice}
            </p>
          )}
          {gatewayError && (
            <div data-testid="gateway-error" className="rounded-md border border-danger-500 p-3 text-sm text-ink-900">
              <p className="font-semibold">
                Réponse de la passerelle (page de test) : HTTP {gatewayError.httpStatus}
                {gatewayError.code ? ` — ${gatewayError.code}` : ''}
              </p>
              {gatewayError.message && <p>{gatewayError.message}</p>}
              {gatewayError.fields.length > 0 && (
                <ul className="list-disc pl-5">
                  {gatewayError.fields.map((field) => (
                    <li key={field.name}>
                      <code>{field.name}</code> : {field.messages.join(' ; ')}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex flex-col gap-2">
            {directChoices.map((choice) => (
              <Button
                key={choice.paymentMethodId}
                disabled={busy}
                onClick={() => void startAttempt(choice)}
                className="bg-brand-500 text-white hover:bg-brand-600"
              >
                {choice.name}
              </Button>
            ))}
            {widgetAvailable && (
              <Button variant="outline" disabled={busy} onClick={() => void startAttempt(null)}>
                Autre moyen de paiement
              </Button>
            )}
            {!widgetAvailable && directChoices.length === 0 && (
              <p className="text-sm text-ink-700">Aucun moyen de paiement disponible pour ce pays.</p>
            )}
          </div>
          {/* Back to step 1 for this SAME session: new phone or country, new attempts (decision of 21 Dec). */}
          <a href={`/test-checkout?session=${sessionId}&edit=1`} className="text-sm text-brand-600 underline">
            Modifier mes informations
          </a>
        </>
      )}
    </section>
  )
}
