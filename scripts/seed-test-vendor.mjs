// Test vendor for the S4 test page, on a Supabase PREVIEW BRANCH only.
//
//   npm run seed:test-vendor        (reads .env.test.local, never .env.local)
//
// Idempotent: each row is looked up by a fixed natural key and created only
// if missing, so running it twice changes nothing. Refuses to start against
// production (same guard as the integration tests). Prints ids, no secret.
// The vendor's FedaPay keys are NOT seeded: they are entered on the deployed
// test page (encrypted with that deployment's ENCRYPTION_KEY).
import { createClient } from '@supabase/supabase-js'
import { assertIntegrationTarget } from '../test/integration-target.ts'

assertIntegrationTarget(process.env)

const VENDOR = {
  email: 'vendeur-test@siopay-integration.test',
  currency: 'XOF',
  spaceName: 'Vendeur de test S4',
  spaceSlug: 'vendeur-test-s4',
  offerTitle: 'Offre de test S4',
  price: 200, // PayDunya's minimum
  linkTitle: 'Paiement de test S4',
  linkSlug: 'paiement-test-s4',
}

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
})

function check(step, error) {
  // Code only: a PostgREST message could echo row content.
  if (error) throw new Error(`seed-test-vendor: ${step} failed${error.code ? ` (${error.code})` : ''}`)
}

async function findUser(email) {
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 })
    check('user lookup', error)
    const user = data.users.find((u) => u.email === email)
    if (user) return user
    if (data.users.length < 1000) return null
  }
}

async function findOrCreate(label, find, create) {
  const found = await find()
  if (found) return { id: found.id, created: false }
  const made = await create()
  return { id: made.id, created: true }
}

const user = await findOrCreate(
  'user',
  () => findUser(VENDOR.email),
  async () => {
    const { data, error } = await db.auth.admin.createUser({ email: VENDOR.email, email_confirm: true })
    check('user creation', error)
    return data.user
  },
)

const account = await findOrCreate(
  'account',
  async () => {
    const { data, error } = await db.from('accounts').select('id').eq('user_id', user.id).maybeSingle()
    check('account lookup', error)
    return data
  },
  async () => {
    const { data, error } = await db
      .from('accounts')
      .insert({ user_id: user.id, currency_zone: VENDOR.currency, display_currency: VENDOR.currency })
      .select('id')
      .single()
    check('account creation', error)
    return data
  },
)

const space = await findOrCreate(
  'space',
  async () => {
    const { data, error } = await db.from('spaces').select('id, account_id').eq('slug', VENDOR.spaceSlug).maybeSingle()
    check('space lookup', error)
    if (data && data.account_id !== account.id) throw new Error('seed-test-vendor: the space slug belongs to another account')
    return data
  },
  async () => {
    const { data, error } = await db.from('spaces').insert({ account_id: account.id, name: VENDOR.spaceName, slug: VENDOR.spaceSlug }).select('id').single()
    check('space creation', error)
    return data
  },
)

const offer = await findOrCreate(
  'offer',
  async () => {
    const { data, error } = await db.from('offers').select('id').eq('space_id', space.id).eq('title', VENDOR.offerTitle).maybeSingle()
    check('offer lookup', error)
    return data
  },
  async () => {
    const { data, error } = await db
      .from('offers')
      .insert({
        space_id: space.id,
        title: VENDOR.offerTitle,
        delivery_config: { type: 'manual' },
        base_price_amount: VENDOR.price,
        base_price_currency: VENDOR.currency,
        payment_mode: 'unique',
      })
      .select('id')
      .single()
    check('offer creation', error)
    return data
  },
)

const link = await findOrCreate(
  'payment link',
  async () => {
    const { data, error } = await db.from('payment_links').select('id').eq('space_id', space.id).eq('slug', VENDOR.linkSlug).maybeSingle()
    check('payment link lookup', error)
    return data
  },
  async () => {
    const { data, error } = await db.from('payment_links').insert({ offer_id: offer.id, space_id: space.id, title: VENDOR.linkTitle, slug: VENDOR.linkSlug }).select('id').single()
    check('payment link creation', error)
    return data
  },
)

const status = (row) => (row.created ? 'créé' : 'déjà présent')
console.log(`utilisateur     ${user.id}  (${status(user)})`)
console.log(`compte          ${account.id}  (${status(account)})`)
console.log(`espace          ${space.id}  (${status(space)})`)
console.log(`offre           ${offer.id}  (${status(offer)}, ${VENDOR.price} ${VENDOR.currency})`)
console.log(`lien paiement   ${link.id}  (${status(link)})`)
console.log(`page de test    /test-checkout?link=${link.id}`)
