import { describe, it, expect } from 'vitest'
import { gatewayWebhookUrl, paymentReturnUrl } from '../app-url'

const preview = { VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'branch.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'app.siopay.io', VERCEL_AUTOMATION_BYPASS_SECRET: 's3cret' }

describe('public addresses', () => {
  it('preview → the branch address, the bypass on the webhook only', () => {
    expect(gatewayWebhookUrl('paydunya', preview)).toBe('https://branch.vercel.app/api/webhooks/paydunya?x-vercel-protection-bypass=s3cret')
    expect(paymentReturnUrl('sess', preview)).toBe('https://branch.vercel.app/checkout/sess/return')
  })
  it('production → the production domain, never the bypass', () => {
    expect(gatewayWebhookUrl('paydunya', { ...preview, VERCEL_ENV: 'production' })).toBe('https://app.siopay.io/api/webhooks/paydunya')
  })
  it('elsewhere → unknown', () => {
    expect(gatewayWebhookUrl('paydunya', {})).toBeNull()
    expect(paymentReturnUrl('sess', { ...preview, VERCEL_ENV: 'development' })).toBeNull()
  })
})
