import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { IdentityForm } from '@/components/test-checkout/IdentityForm'
import { PaymentStep } from '@/components/test-checkout/PaymentStep'
import { isTestCheckoutEnabled, listCountries, loadTestCheckout } from '@/lib/checkout/test-checkout'
import { startTestSession } from './actions'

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
  const { link, session } = await searchParams
  if (!isTestCheckoutEnabled()) notFound()

  let content: React.ReactNode
  if (typeof session === 'string' && UUID.test(session)) {
    const view = await loadTestCheckout(session)
    if (!view) notFound()
    content =
      view.status === 'ouverte' || view.status === 'reussie' ? (
        <PaymentStep sessionId={session} title={view.title} price={view.price} directChoices={view.directChoices} phone={view.phone} />
      ) : (
        <p className="text-ink-700">Cette session de paiement est close.</p>
      )
  } else if (typeof link === 'string' && UUID.test(link)) {
    content = <IdentityForm paymentLinkId={link} countries={await listCountries()} action={startTestSession} />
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
