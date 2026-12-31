/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * S4 test checkout page, database side: startTestCheckoutSession (step 1) and
 * loadTestCheckout (step 2). Reference rows created here (test gateway,
 * methods, capabilities, policies) are removed afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createClient } from '@supabase/supabase-js'

import { startTestCheckoutSession, loadTestCheckout, updateTestSessionContact, TestCheckoutError } from '../test-checkout'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY

describe.skipIf(SKIP)('test checkout page — real DB', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let offerId: string
  let linkWithPrice: string
  let linkWithoutPrice: string
  const m = { direct: '', widgetOnly: '', disabled: '', otherCountry: '' }
  const ts = Date.now()
  const email = (tag: string) => `buyer-${tag}-${ts}@siopay-integration.test`

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    gatewayCode = `test_gw_tc_${ts}`
    const { error: gwErr } = await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (test checkout)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr

    // Names chosen so the expected order (fr collation) is not insertion order.
    const names = { direct: `Zeta direct ${ts}`, widgetOnly: `Alpha widget ${ts}`, disabled: `Beta disabled ${ts}`, otherCountry: `Gamma other country ${ts}` }
    // Country of each method = our data (payment_methods.country_code): the
    // page filters on it, never on a country name in the code.
    const countryOf = { direct: 'BJ', widgetOnly: 'BJ', disabled: 'BJ', otherCountry: 'TG' }
    for (const key of Object.keys(m) as (keyof typeof m)[]) {
      const { data, error } = await db.from('payment_methods').insert({ name: names[key], country_code: countryOf[key] }).select('id').single()
      if (error) throw error
      m[key] = data.id
    }
    const { error: gmErr } = await db.from('gateway_methods').insert([
      { gateway_code: gatewayCode, payment_method_id: m.direct, gateway_method_code: `d_${ts}` },
      { gateway_code: gatewayCode, payment_method_id: m.widgetOnly, gateway_method_code: `w_${ts}` },
      { gateway_code: gatewayCode, payment_method_id: m.disabled, gateway_method_code: `x_${ts}` },
      { gateway_code: gatewayCode, payment_method_id: m.otherCountry, gateway_method_code: `o_${ts}` },
    ])
    if (gmErr) throw gmErr
    const { error: stErr } = await db.from('gateway_method_strategies').insert([
      { gateway_code: gatewayCode, payment_method_id: m.direct, strategy: 'direct' },
      { gateway_code: gatewayCode, payment_method_id: m.direct, strategy: 'widget' },
      { gateway_code: gatewayCode, payment_method_id: m.widgetOnly, strategy: 'widget' },
      { gateway_code: gatewayCode, payment_method_id: m.disabled, strategy: 'direct' },
      { gateway_code: gatewayCode, payment_method_id: m.disabled, strategy: 'widget' },
      { gateway_code: gatewayCode, payment_method_id: m.otherCountry, strategy: 'direct' },
    ])
    if (stErr) throw stErr
    // Plain inserts (never an upsert on this table: see AGENTS.md).
    const { error: polErr } = await db.from('gateway_method_policies').insert([
      { gateway_code: gatewayCode, payment_method_id: m.direct, strategy: 'direct', is_enabled: true, changed_by: 'integration-test' },
      { gateway_code: gatewayCode, payment_method_id: m.disabled, strategy: 'direct', is_enabled: false, changed_by: 'integration-test' },
      { gateway_code: gatewayCode, payment_method_id: m.otherCountry, strategy: 'direct', is_enabled: true, changed_by: 'integration-test' },
    ])
    if (polErr) throw polErr

    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-tc-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct, error: acctErr } = await db.from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    if (acctErr) throw acctErr
    const { data: sp, error: spErr } = await db.from('spaces').insert({ account_id: acct.id, name: 'Space (test checkout)', slug: `it-tc-space-${ts}` }).select('id').single()
    if (spErr) throw spErr
    spaceId = sp.id
    const { error: credErr } = await db
      .from('gateway_credentials')
      .insert({ space_id: spaceId, gateway: gatewayCode, credentials_encrypted: Buffer.from('fake'), currency: 'XOF', is_default: true })
    if (credErr) throw credErr
    const { data: off, error: offErr } = await db
      .from('offers')
      .insert({ space_id: spaceId, title: 'Offer (test checkout)', delivery_config: { type: 'manual' }, base_price_amount: 250, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    if (offErr) throw offErr
    offerId = off.id
    const { data: l1, error: l1Err } = await db
      .from('payment_links')
      .insert({ offer_id: offerId, space_id: spaceId, title: 'Link with its own price', base_price_amount: 100, payment_mode: 'unique', slug: `it-tc-link1-${ts}` })
      .select('id').single()
    if (l1Err) throw l1Err
    linkWithPrice = l1.id
    const { data: l2, error: l2Err } = await db
      .from('payment_links')
      .insert({ offer_id: offerId, space_id: spaceId, title: 'Link inheriting the offer price', slug: `it-tc-link2-${ts}` })
      .select('id').single()
    if (l2Err) throw l2Err
    linkWithoutPrice = l2.id
  })

  afterAll(async () => {
    if (!db) return
    if (spaceId) await db.from('checkout_sessions').delete().eq('space_id', spaceId)
    if (offerId) await db.from('payment_links').delete().eq('offer_id', offerId)
    if (userId) await db.auth.admin.deleteUser(userId) // cascades space → customers, offer, credential
    if (gatewayCode) {
      await db.from('gateway_method_policies').delete().eq('gateway_code', gatewayCode)
      await db.from('gateway_methods').delete().eq('gateway_code', gatewayCode) // cascades strategies
      await db.from('gateways').delete().eq('code', gatewayCode)
    }
    const ids = Object.values(m).filter(Boolean)
    if (ids.length) await db.from('payment_methods').delete().in('id', ids)
  })

  describe('startTestCheckoutSession (step 1)', () => {
    it('unknown payment link → TestCheckoutError, nothing created', async () => {
      await expect(
        startTestCheckoutSession('00000000-0000-4000-8000-000000000000', { email: email('nolink'), phone: '+22966000001', country: 'BJ' }),
      ).rejects.toBeInstanceOf(TestCheckoutError)
      const { data } = await db.from('customers').select('id').eq('email', email('nolink'))
      expect(data).toHaveLength(0)
    })

    it('country absent from `countries` → TestCheckoutError, nothing created', async () => {
      await expect(
        startTestCheckoutSession(linkWithPrice, { email: email('nocountry'), phone: '+22966000001', country: 'ZZ' }),
      ).rejects.toBeInstanceOf(TestCheckoutError)
      const { data } = await db.from('customers').select('id').eq('email', email('nocountry'))
      expect(data).toHaveLength(0)
    })

    it('creates an OPEN test session (is_test = true, ~30 min, country kept in metadata) for the buyer resolved by e-mail', async () => {
      const before = Date.now()
      const sessionId = await startTestCheckoutSession(linkWithPrice, { email: email('new'), phone: '+22966000001', country: 'BJ' })

      const { data: session } = await db.from('checkout_sessions').select('*').eq('id', sessionId).single()
      expect(session).toMatchObject({ status: 'ouverte', is_test: true, payment_link_id: linkWithPrice, space_id: spaceId, metadata: { country: 'BJ' } })
      const ttl = new Date(session.expires_at).getTime() - before
      expect(ttl).toBeGreaterThan(29 * 60_000)
      expect(ttl).toBeLessThan(31 * 60_000)

      const { data: customer } = await db.from('customers').select('id, phone, space_id').eq('id', session.customer_id).single()
      expect(customer).toMatchObject({ phone: '+22966000001', space_id: spaceId })
    })

    it('same buyer, same link, session still valid → the SAME session; a new phone updates the customer (identity stays the e-mail)', async () => {
      const first = await startTestCheckoutSession(linkWithPrice, { email: email('again'), phone: '+22966000001', country: 'BJ' })
      const second = await startTestCheckoutSession(linkWithPrice, { email: email('again'), phone: '+22966000002', country: 'BJ' })
      expect(second).toBe(first)

      const { data: customers } = await db.from('customers').select('phone').eq('space_id', spaceId).eq('email', email('again'))
      expect(customers).toEqual([{ phone: '+22966000002' }])
    })

    it('open session past its deadline → closed as expiree, a new open session is created', async () => {
      const stale = await startTestCheckoutSession(linkWithPrice, { email: email('stale'), phone: '+22966000001', country: 'BJ' })
      const { error } = await db.from('checkout_sessions').update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq('id', stale)
      if (error) throw error

      const fresh = await startTestCheckoutSession(linkWithPrice, { email: email('stale'), phone: '+22966000001', country: 'BJ' })
      expect(fresh).not.toBe(stale)
      const { data } = await db.from('checkout_sessions').select('id, status').in('id', [stale, fresh])
      const status = Object.fromEntries(data.map((s: { id: string; status: string }) => [s.id, s.status]))
      expect(status).toEqual({ [stale]: 'expiree', [fresh]: 'ouverte' })
    })
  })

  describe('updateTestSessionContact (back to step 1, decision of 21 Dec)', () => {
    it('new phone and country → the SAME open session, its attempts still attached, no new session', async () => {
      const sessionId = await startTestCheckoutSession(linkWithPrice, { email: email('edit'), phone: '+22966000010', country: 'BJ' })
      const { data: session } = await db.from('checkout_sessions').select('space_id, customer_id').eq('id', sessionId).single()
      const { error: txErr } = await db
        .from('transactions')
        .insert({ session_id: sessionId, space_id: session.space_id, external_id: `edit-${ts}`, amount: 100, currency: 'XOF' })
      if (txErr) throw txErr
      // Cleanup in finally: a failing assertion must never leave this row behind
      // (it did once: edit-1797857024576, kept in the branch database).
      try {
        const { count: before } = await db.from('checkout_sessions').select('id', { count: 'exact', head: true }).eq('customer_id', session.customer_id)

        const result = await updateTestSessionContact(sessionId, { phone: '90000010', country: 'TG' })

        expect(result).toBe(sessionId)
        const { data: after } = await db.from('checkout_sessions').select('status, metadata, customer_id').eq('id', sessionId).single()
        expect(after).toMatchObject({ status: 'ouverte', metadata: { country: 'TG' }, customer_id: session.customer_id })
        const { data: customer } = await db.from('customers').select('phone').eq('id', session.customer_id).single()
        expect(customer.phone).toBe('90000010')
        const { data: attempts } = await db.from('transactions').select('session_id').eq('external_id', `edit-${ts}`)
        expect(attempts).toEqual([{ session_id: sessionId }])
        const { count: sessionsAfter } = await db.from('checkout_sessions').select('id', { count: 'exact', head: true }).eq('customer_id', session.customer_id)
        expect(sessionsAfter).toBe(before)
        // Step 2 now reflects the new contact.
        expect((await loadTestCheckout(sessionId))?.phone).toEqual({ number: '90000010', country: 'TG' })
      } finally {
        await db.from('transactions').delete().eq('external_id', `edit-${ts}`)
      }
    })

    it.each([
      ['country absent from `countries`', async () => startTestCheckoutSession(linkWithPrice, { email: email('edit-zz'), phone: '+22966000011', country: 'BJ' }), { phone: '0161000011', country: 'ZZ' }],
    ])('%s → TestCheckoutError, nothing changed', async (_label, open, contact) => {
      const sessionId = await open()
      await expect(updateTestSessionContact(sessionId, contact)).rejects.toBeInstanceOf(TestCheckoutError)
      const { data } = await db.from('checkout_sessions').select('metadata').eq('id', sessionId).single()
      expect(data.metadata).toEqual({ country: 'BJ' })
    })

    it('closed session, session past its deadline, or a real (non-test) session → refused, nothing changed', async () => {
      const closed = await startTestCheckoutSession(linkWithPrice, { email: email('edit-closed'), phone: '+22966000012', country: 'BJ' })
      await db.from('checkout_sessions').update({ status: 'expiree' }).eq('id', closed)
      const late = await startTestCheckoutSession(linkWithPrice, { email: email('edit-late'), phone: '+22966000013', country: 'BJ' })
      await db.from('checkout_sessions').update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq('id', late)
      const real = await startTestCheckoutSession(linkWithPrice, { email: email('edit-real'), phone: '+22966000014', country: 'BJ' })
      await db.from('checkout_sessions').update({ is_test: false }).eq('id', real)

      for (const sessionId of [closed, late, real]) {
        await expect(updateTestSessionContact(sessionId, { phone: '0161000099', country: 'BJ' })).rejects.toBeInstanceOf(TestCheckoutError)
      }
      const { data } = await db.from('customers').select('phone').eq('space_id', spaceId).eq('phone', '0161000099')
      expect(data).toHaveLength(0)
    })
  })

  describe('loadTestCheckout (step 2)', () => {
    it('test session → title, price with its currency (link price), phone with country, direct methods only (policy enabled), sorted', async () => {
      const sessionId = await startTestCheckoutSession(linkWithPrice, { email: email('view'), phone: '+22966000003', country: 'BJ' })
      const view = await loadTestCheckout(sessionId)

      expect(view).toEqual({
        status: 'ouverte',
        title: 'Link with its own price',
        price: { amount: 100, currency: 'XOF' },
        phone: { number: '+22966000003', country: 'BJ' },
        // widget-only and disabled-direct methods go through the widget; the
        // other country's direct method is not offered to this buyer
        choices: [{ paymentMethodId: m.direct, name: `Zeta direct ${ts}`, redirects: false }],
        otherMeans: 'widget',
        nameRequired: false,
        redirectPending: false,
      })
    })

    it('link without its own price → the offer price and currency', async () => {
      const sessionId = await startTestCheckoutSession(linkWithoutPrice, { email: email('inherit'), phone: '+22966000004', country: 'BJ' })
      const view = await loadTestCheckout(sessionId)
      expect(view?.price).toEqual({ amount: 250, currency: 'XOF' })
    })

    it('two direct methods → both offered, sorted by name', async () => {
      const { error } = await db
        .from('gateway_method_policies')
        .update({ is_enabled: true, changed_by: 'integration-test' })
        .eq('gateway_code', gatewayCode)
        .eq('payment_method_id', m.disabled)
      if (error) throw error
      try {
        const sessionId = await startTestCheckoutSession(linkWithPrice, { email: email('two'), phone: '+22966000005', country: 'BJ' })
        const view = await loadTestCheckout(sessionId)
        expect(view?.choices.map((c) => c.paymentMethodId)).toEqual([m.disabled, m.direct])
      } finally {
        await db
          .from('gateway_method_policies')
          .update({ is_enabled: false, changed_by: 'integration-test' })
          .eq('gateway_code', gatewayCode)
          .eq('payment_method_id', m.disabled)
      }
    })

    it('country chosen at step 1 → only that country’s direct methods (from our data); another country → its own', async () => {
      const bj = await startTestCheckoutSession(linkWithPrice, { email: email('country-bj'), phone: '+22966000007', country: 'BJ' })
      const tg = await startTestCheckoutSession(linkWithPrice, { email: email('country-tg'), phone: '+22890000007', country: 'TG' })
      expect((await loadTestCheckout(bj))?.choices.map((c) => c.paymentMethodId)).toEqual([m.direct])
      expect((await loadTestCheckout(tg))?.choices.map((c) => c.paymentMethodId)).toEqual([m.otherCountry])
    })

    it('ONE read of the capture strategies whatever the number of methods (21 Dec, performance): same request count for 3 methods (BJ) and 1 (TG)', async () => {
      const realFetch = globalThis.fetch
      const count = async (sessionId: string) => {
        const tables: string[] = []
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
          if (url.pathname.startsWith('/rest/v1/')) tables.push(url.pathname.slice('/rest/v1/'.length))
          return realFetch(input, init)
        }) as typeof fetch
        try {
          await loadTestCheckout(sessionId)
        } finally {
          globalThis.fetch = realFetch
        }
        return tables
      }
      const bj = await startTestCheckoutSession(linkWithPrice, { email: email('count-bj'), phone: '+22966000020', country: 'BJ' })
      const tg = await startTestCheckoutSession(linkWithPrice, { email: email('count-tg'), phone: '+22890000020', country: 'TG' })

      const bjTables = await count(bj)
      const tgTables = await count(tg)

      // session, link, buyer, gateway credential, then ONE strategies read
      // and ONE read of what the gateway can do (is there a widget?); since
      // 31 Dec, what it asks for (name) and the last attempt (redirection).
      expect(bjTables.sort()).toEqual(['checkout_sessions', 'customers', 'gateway_credentials', 'gateway_methods', 'gateway_strategies', 'gateways', 'payment_links', 'transactions'])
      expect(tgTables.sort()).toEqual(bjTables)
      for (const table of ['gateway_method_strategies', 'gateway_method_policies', 'space_gateway_method_preferences']) {
        expect(bjTables).not.toContain(table)
      }
    })

    it('a session that is NOT a test session → null (the page never shows it)', async () => {
      const sessionId = await startTestCheckoutSession(linkWithPrice, { email: email('real'), phone: '+22966000006', country: 'BJ' })
      const { error } = await db.from('checkout_sessions').update({ is_test: false }).eq('id', sessionId)
      if (error) throw error
      expect(await loadTestCheckout(sessionId)).toBeNull()
    })

    it('unknown session id → null', async () => {
      expect(await loadTestCheckout('00000000-0000-4000-8000-000000000000')).toBeNull()
    })
  })
})
