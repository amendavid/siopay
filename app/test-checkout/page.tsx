import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { IdentityForm } from '@/components/test-checkout/IdentityForm'
import { PaymentStep } from '@/components/test-checkout/PaymentStep'
import { FeexPayKeysForm } from '@/components/test-checkout/FeexPayKeysForm'
import { PayDunyaKeysForm } from '@/components/test-checkout/PayDunyaKeysForm'
import { GatewayKeysForm } from '@/components/test-checkout/GatewayKeysForm'
import { isTestCheckoutEnabled, listCountries, loadTestCheckout } from '@/lib/checkout/test-checkout'
import { loadTestGatewayKeysStatus } from '@/lib/checkout/test-gateway-keys'
import { timed } from '@/lib/checkout/timing'
import { saveTestFeexPay, saveTestKeys, saveTestPayDunya, startTestSession, updateTestContact } from './actions'

// S4 test page, removed in S7. Off unless ENABLE_TEST_CHECKOUT=1, never on the
// production deployment.
export const metadata: Metadata = { title: 'Paiement de test', robots: { index: false, follow: false } }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default async function TestCheckoutPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  // Reading searchParams first makes the page render per request, so the
  // flag is read at runtime — never frozen into a static 404 at build time.
  const { link, session, edit } = await searchParams
  if (!isTestCheckoutEnabled()) notFound()

  let content: React.ReactNode
  if (typeof session === 'string' && UUID.test(session)) {
    const view = await timed('step2_load', () => loadTestCheckout(session))
    if (!view) notFound()
    content =
      edit === '1' && view.status === 'ouverte' ? (
        <IdentityForm
          edit={{ sessionId: session, phone: view.phone?.number ?? '', country: view.phone?.country ?? '' }}
          countries={await listCountries()}
          action={updateTestContact}
        />
      ) : view.status === 'ouverte' || view.status === 'reussie' ? (
        <PaymentStep sessionId={session} title={view.title} price={view.price} choices={view.choices} otherMeans={view.otherMeans} nameRequired={view.nameRequired} redirectPending={view.redirectPending} phone={view.phone} />
      ) : (
        <p className="text-ink-700">Cette session de paiement est close.</p>
      )
  } else if (typeof link === 'string' && UUID.test(link)) {
    const [countries, keys] = await Promise.all([listCountries(), loadTestGatewayKeysStatus(link)])
    const fedapay = keys?.gateway === 'fedapay' ? keys : null
    const feexpay = keys?.gateway === 'feexpay' ? keys : null
    const paydunya = keys?.gateway === 'paydunya' ? keys : null
    content = (
      <>
        <p className="text-sm text-ink-700">
          Passerelle utilisée : {paydunya ? 'PayDunya' : feexpay ? 'FeexPay' : fedapay ? 'FedaPay' : 'aucune'}. Enregistrer les clés d&apos;une passerelle la rend active.
        </p>
        <IdentityForm paymentLinkId={link} countries={countries} action={startTestSession} />
        <section className="flex flex-col gap-4 border-t border-ink-300 pt-6">
          <h2 className="text-sm font-semibold text-ink-900">Clés FedaPay du vendeur de test</h2>
          <GatewayKeysForm paymentLinkId={link} savedAt={fedapay?.savedAt ?? null} publicKey={fedapay?.publicKey ?? null} action={saveTestKeys} />
        </section>
        <section className="flex flex-col gap-4 border-t border-ink-300 pt-6">
          <h2 className="text-sm font-semibold text-ink-900">Clés FeexPay du vendeur de test</h2>
          <FeexPayKeysForm paymentLinkId={link} savedAt={feexpay?.savedAt ?? null} action={saveTestFeexPay} />
        </section>
        <section className="flex flex-col gap-4 border-t border-ink-300 pt-6">
          <h2 className="text-sm font-semibold text-ink-900">Clés PayDunya du vendeur de test</h2>
          <PayDunyaKeysForm paymentLinkId={link} savedAt={paydunya?.savedAt ?? null} wellFormed={paydunya?.wellFormed ?? null} action={saveTestPayDunya} />
        </section>
      </>
    )
  } else {
    content = <p className="text-ink-700">Ajoutez ?link=&lt;id du lien de paiement&gt; à l&apos;adresse.</p>
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-6 bg-ink-50 px-4 py-8 font-sans">
      <p className="text-xs uppercase tracking-wide text-warning-500">Page de test — paiements réels</p>
      {content}
    </main>
  )
}
