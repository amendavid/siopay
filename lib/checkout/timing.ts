import { isTestCheckoutEnabled } from './test-checkout'

/**
 * Server-side duration of a test-page step, as one structured log line —
 * measured where it runs (the preview's region), only when the test page is
 * enabled. Ids and milliseconds only, never a payload.
 */
export async function timed<T>(step: 'step1_identity' | 'step2_load' | 'payment_attempt', run: () => Promise<T>): Promise<T> {
  if (!isTestCheckoutEnabled()) return run()
  const start = performance.now()
  try {
    return await run()
  } finally {
    console.info(
      JSON.stringify({ event: 'test_checkout_timing', step, ms: Math.round(performance.now() - start), region: process.env.VERCEL_REGION ?? null }),
    )
  }
}
