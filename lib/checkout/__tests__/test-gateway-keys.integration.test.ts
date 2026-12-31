/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * Vendor keys form of the S4 test page: the keys reach gateway_credentials as
 * one encrypted block, a second save updates the same row, the page only gets
 * the save time back. Keys and ENCRYPTION_KEY here are throwaway test values.
 */
import { randomBytes } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createClient } from '@supabase/supabase-js'

import { decryptJson, fromBytea } from '@/lib/crypto/encrypt'
import { saveTestGatewayKeys, loadTestGatewayKeysStatus } from '../test-gateway-keys'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY
const KEYS = { publicKey: 'pk_live_GUARD_integration_public', secretKey: 'sk_live_GUARD_integration_secret' }

describe.skipIf(SKIP)('test page vendor keys — real DB', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let linkId: string
  const ts = Date.now()

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64')
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-keys-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct, error: acctErr } = await db.from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    if (acctErr) throw acctErr
    const { data: sp, error: spErr } = await db.from('spaces').insert({ account_id: acct.id, name: 'Space (keys)', slug: `it-keys-space-${ts}` }).select('id').single()
    if (spErr) throw spErr
    spaceId = sp.id
    const { data: off, error: offErr } = await db
      .from('offers')
      .insert({ space_id: spaceId, title: 'Offer (keys)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    if (offErr) throw offErr
    const { data: pl, error: plErr } = await db.from('payment_links').insert({ offer_id: off.id, space_id: spaceId, title: 'Link (keys)', slug: `it-keys-link-${ts}` }).select('id').single()
    if (plErr) throw plErr
    linkId = pl.id
  })

  afterAll(async () => {
    if (!db) return
    if (linkId) await db.from('payment_links').delete().eq('id', linkId)
    if (userId) await db.auth.admin.deleteUser(userId) // cascades space → offer, credential
  })

  it('no keys yet → no status', async () => {
    expect(await loadTestGatewayKeysStatus(linkId)).toBeNull()
  })

  it('save → ONE default FedaPay credential, encrypted block that decrypts to the keys, no key in clear; only the save time comes back', async () => {
    const result = await saveTestGatewayKeys(linkId, KEYS)
    expect(Object.keys(result)).toEqual(['savedAt'])

    const { data: rows } = await db.from('gateway_credentials').select('gateway, currency, is_default, status, credentials_encrypted').eq('space_id', spaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ gateway: 'fedapay', currency: 'XOF', is_default: true, status: 'active' })
    const stored: string = rows[0].credentials_encrypted
    expect(stored).not.toContain(Buffer.from(KEYS.secretKey).toString('hex'))
    expect(await decryptJson(fromBytea(stored))).toEqual({ secret_key: KEYS.secretKey, public_key: KEYS.publicKey })

    expect(await loadTestGatewayKeysStatus(linkId)).toEqual({ gateway: 'fedapay', savedAt: result.savedAt, publicKey: { prefix: 'pk_live_', length: KEYS.publicKey.length } })
  })

  it('second save (new keys) → the SAME row is updated, never a second credential', async () => {
    const { data: before } = await db.from('gateway_credentials').select('id').eq('space_id', spaceId).single()
    await saveTestGatewayKeys(linkId, { ...KEYS, secretKey: 'sk_live_GUARD_integration_second' })

    const { data: rows } = await db.from('gateway_credentials').select('id, credentials_encrypted').eq('space_id', spaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(before.id)
    expect(await decryptJson(fromBytea(rows[0].credentials_encrypted))).toEqual({ secret_key: 'sk_live_GUARD_integration_second', public_key: KEYS.publicKey })
  })
})
