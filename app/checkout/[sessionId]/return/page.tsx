import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { ReturnStatus } from '@/components/checkout/ReturnStatus'
import { isTestCheckoutEnabled } from '@/lib/checkout/test-checkout'
import { createServerClient } from '@/lib/db/client'

export const metadata: Metadata = { title: 'Vérification du paiement', robots: { index: false, follow: false } }
export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Where a gateway sends the buyer back, paid or not. Nothing in the URL is
 * believed nor even read (searchParams): the status comes from our database,
 * then from the server's own check at the gateway.
 */
export default async function PaymentReturnPage({ params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params
  if (!UUID.test(sessionId)) notFound()
  const db = createServerClient()
  const { data: session, error } = await db.from('checkout_sessions').select('status, is_test').eq('id', sessionId).maybeSingle()
  if (error) throw error
  if (!session) notFound()

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-6 bg-ink-50 px-4 py-8 font-sans">
      <ReturnStatus
        sessionId={sessionId}
        paid={session.status === 'reussie'}
        checkoutUrl={session.is_test && isTestCheckoutEnabled() ? `/test-checkout?session=${sessionId}` : null}
      />
    </main>
  )
}
