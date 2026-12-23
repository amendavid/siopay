import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assertIntegrationTarget, ProductionTargetError } from './integration-target'

const PROD_REF = 'abcdefghijklmnopqrst'
const BRANCH_REF = 'zyxwvutsrqponmlkjihg'

describe('assertIntegrationTarget — integration tests never touch production', () => {
  it('a preview branch URL with the production ref known → allowed', () => {
    expect(() =>
      assertIntegrationTarget({ NEXT_PUBLIC_SUPABASE_URL: `https://${BRANCH_REF}.supabase.co`, SUPABASE_PRODUCTION_REF: PROD_REF }),
    ).not.toThrow()
  })

  it.each([
    ['exact production URL', `https://${PROD_REF}.supabase.co`],
    ['trailing slash and path', `https://${PROD_REF}.supabase.co/rest/v1/`],
    ['upper case host', `https://${PROD_REF.toUpperCase()}.SUPABASE.CO`],
  ])('URL pointing to production (%s) → refused', (_label, url) => {
    expect(() => assertIntegrationTarget({ NEXT_PUBLIC_SUPABASE_URL: url, SUPABASE_PRODUCTION_REF: PROD_REF })).toThrow(ProductionTargetError)
  })

  it.each([
    ['production ref not set', { NEXT_PUBLIC_SUPABASE_URL: `https://${BRANCH_REF}.supabase.co` }],
    ['production ref empty', { NEXT_PUBLIC_SUPABASE_URL: `https://${BRANCH_REF}.supabase.co`, SUPABASE_PRODUCTION_REF: '  ' }],
    ['Supabase URL not set', { SUPABASE_PRODUCTION_REF: PROD_REF }],
    ['Supabase URL not a URL', { NEXT_PUBLIC_SUPABASE_URL: 'not a url', SUPABASE_PRODUCTION_REF: PROD_REF }],
  ])('%s → refused (fail safe: never run without knowing the target)', (_label, env) => {
    expect(() => assertIntegrationTarget(env)).toThrow(ProductionTargetError)
  })

  it('the refusal message never echoes the URL or the ref', () => {
    const err = (() => {
      try {
        assertIntegrationTarget({ NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`, SUPABASE_PRODUCTION_REF: PROD_REF })
      } catch (e) {
        return e as Error
      }
    })()
    expect(err?.message).not.toContain(PROD_REF)
  })

  // Real values: the production URL from .env.local and the linked project
  // ref from the Supabase CLI link file — the guard must refuse them.
  const linkFile = resolve(__dirname, '../supabase/.temp/project-ref')
  const realUrl = process.env.REAL_PROD_SUPABASE_URL
  it.skipIf(!realUrl || !existsSync(linkFile))('real production URL and real production ref → refused', () => {
    const realRef = readFileSync(linkFile, 'utf8').trim()
    expect(() => assertIntegrationTarget({ NEXT_PUBLIC_SUPABASE_URL: realUrl, SUPABASE_PRODUCTION_REF: realRef })).toThrow(ProductionTargetError)
  })
})
