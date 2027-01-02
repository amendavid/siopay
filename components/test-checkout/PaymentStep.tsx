'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { FEE_DISCLAIMER } from '@/lib/checkout/fee-disclaimer'
import { openFedaPayWidget } from './fedapay-widget'

type Phase = 'choose' | 'awaiting' | 'redirected' | 'verifying' | 'paid'

interface PaymentStepProps {
  sessionId: string
  title: string
  price: { amount: number; currency: string }
  /** Methods the server offers; `redirects`: a page or an application opens. */
  choices: { paymentMethodId: string; name: string; redirects: boolean }[]
  /** What "Autre moyen de paiement" opens; null: hidden (and refused by the server). */
  otherMeans: 'widget' | 'page' | null
  /** The gateway asks for the buyer's name: sent with the attempt, kept nowhere. */
  nameRequired: boolean
  /** The last attempt is a redirection still undecided (page reloaded). */
  redirectPending: boolean
  phone: { number: string; country: string } | null
}

const POLL_MS = 5_000

const ERRORS: Record<string, string> = {
  capture_rejected: "La demande a été refusée par l'opérateur ou la passerelle. Choisissez un autre moyen ou réessayez.",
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

/** HTTP status and error code of a gateway refusal, sent for TEST sessions only (decisions of 21 and 29 Dec). */
interface GatewayError {
  httpStatus: number
  code: string | null
}

function gatewayErrorFrom(body: Record<string, unknown>): GatewayError | null {
  const g = body.gatewayError
  if (!g || typeof g !== 'object' || typeof (g as GatewayError).httpStatus !== 'number') return null
  const e = g as GatewayError
  return { httpStatus: e.httpStatus, code: typeof e.code === 'string' ? e.code : null }
}

interface Links {
  url: string
  mobileUrl: string | null
}

function linksFrom(body: Record<string, unknown>): Links | null {
  const r = body.redirect as Partial<Links> | undefined
  return typeof r?.url === 'string' ? { url: r.url, mobileUrl: typeof r.mobileUrl === 'string' ? r.mobileUrl : null } : null
}

const isPhone = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)

/** The application on a phone, the page (or its QR code) on a computer. */
const linkForDevice = (links: Links) => (links.mobileUrl && isPhone() ? links.mobileUrl : links.url)

/** Opened during the click, or the browser blocks it; it gets its address once the server answered. Null if blocked: the link stays on the page. */
function openTab(): Window | null {
  const tab = window.open('', '_blank')
  if (!tab) return null
  tab.opener = null
  tab.document.title = 'Ouverture du paiement…'
  return tab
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
export function PaymentStep({ sessionId, title, price, choices, otherMeans, nameRequired, redirectPending, phone }: PaymentStepProps) {
  const [phase, setPhase] = useState<Phase>(redirectPending ? 'redirected' : 'choose')
  const [links, setLinks] = useState<Links | null>(null)
  const [customerName, setCustomerName] = useState('')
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
    } else if (res.ok && linksFrom(body)) {
      setLinks(linksFrom(body))
    } else if (!res.ok && typeof body.error === 'string' && body.error !== 'payment_unavailable') {
      setNotice(noticeFor(body))
      setPhase('choose')
    }
  }, [base])

  // While the payment is undecided, ask the server for the status.
  useEffect(() => {
    if (phase !== 'awaiting' && phase !== 'redirected') return
    const timer = setInterval(() => void checkStatus(), POLL_MS)
    return () => clearInterval(timer)
  }, [phase, checkStatus])

  async function startAttempt(choice: PaymentStepProps['choices'][number] | null) {
    const name = customerName.trim()
    if (choice && nameRequired && name.length < 2) return setNotice('Indiquez votre nom complet.')
    const tab = choice?.redirects || (!choice && otherMeans === 'page') ? openTab() : null
    let opened = false
    setBusy(true)
    setNotice(null)
    setGatewayError(null)
    try {
      const res = await fetch(`${base}/attempts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attemptKey: crypto.randomUUID(),
          ...(choice ? { paymentMethodId: choice.paymentMethodId } : {}),
          ...(phone && (choice || otherMeans === 'page') ? { phone } : {}),
          ...(choice && nameRequired ? { customerName: name } : {}),
        }),
      })
      const body = await readJson(res)

      if (res.ok && body.alreadyPaid) return setPhase('paid')
      if (res.ok && body.verificationInProgress) return setPhase('verifying')
      if (res.ok && body.awaitingConfirmation) return setPhase('awaiting')
      const received = res.ok ? linksFrom(body) : null
      if (received) {
        setLinks(received)
        setPhase('redirected')
        if (tab) {
          opened = true
          tab.location.replace(linkForDevice(received))
        }
        return
      }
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
      setPhase((current) => (current === 'verifying' ? 'choose' : current))
      setNotice(noticeFor(body))
      setGatewayError(gatewayErrorFrom(body))
    } catch {
      setNotice(GENERIC_ERROR)
    } finally {
      if (!opened) tab?.close()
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
          {phase === 'redirected' && (
            <div role="status" className="flex flex-col gap-2 rounded-md border border-ink-300 p-3 text-ink-900">
              <p>Vérification en cours.</p>
              <p className="text-sm text-ink-700">
                Terminez le paiement dans la page ou l&apos;application qui s&apos;est ouverte. Si vous avez déjà payé, patientez : la
                confirmation peut prendre quelques minutes et cette page se met à jour toute seule.
              </p>
              {links && (
                <a href={linkForDevice(links)} target="_blank" rel="noopener noreferrer" className="text-sm text-brand-600 underline">
                  Ouvrir la page de paiement
                </a>
              )}
              {links?.mobileUrl && linkForDevice(links) !== links.url && (
                <a href={links.url} target="_blank" rel="noopener noreferrer" className="text-sm text-brand-600 underline">
                  Payer avec le QR code
                </a>
              )}
              <Button variant="outline" onClick={() => setPhase('choose')}>
                Choisir un autre moyen
              </Button>
            </div>
          )}
          {phase === 'verifying' && (
            <div role="status" className="rounded-md border border-ink-300 p-3 text-ink-900">
              <p>Vérification en cours.</p>
              <p className="text-sm text-ink-700">
                Votre paiement précédent est peut-être passé : aucune nouvelle demande n&apos;a été envoyée. Patientez un
                instant, puis appuyez de nouveau : nous vérifierons d&apos;abord ce paiement.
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
            </div>
          )}

          {phase !== 'redirected' && nameRequired && (
            <label className="flex flex-col gap-1 text-sm text-ink-700">
              Nom complet
              <input
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                autoComplete="name"
                maxLength={100}
                className="w-full rounded-md border border-ink-300 bg-white px-3 py-2 text-ink-900 focus:border-brand-500 focus:outline-none"
              />
            </label>
          )}
          {phase !== 'redirected' && <div className="flex flex-col gap-2">
            {choices.map((choice) => (
              <Button
                key={choice.paymentMethodId}
                disabled={busy}
                onClick={() => void startAttempt(choice)}
                className="bg-brand-500 text-white hover:bg-brand-600"
              >
                {choice.name}
              </Button>
            ))}
            {otherMeans && (
              <Button variant="outline" disabled={busy} onClick={() => void startAttempt(null)}>
                Autre moyen de paiement
              </Button>
            )}
            {!otherMeans && choices.length === 0 && (
              <p className="text-sm text-ink-700">Aucun moyen de paiement disponible pour ce pays.</p>
            )}
          </div>}
          {/* Back to step 1 for this SAME session: new phone or country, new attempts (decision of 21 Dec). */}
          <a href={`/test-checkout?session=${sessionId}&edit=1`} className="text-sm text-brand-600 underline">
            Modifier mes informations
          </a>
        </>
      )}
    </section>
  )
}
