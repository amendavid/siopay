import { randomBytes } from 'node:crypto'
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

// Minimal fake of the Supabase query builder: every chained call is recorded,
// and awaiting a query resolves the next answer queued for its table.
type Answer = { data: unknown; error: unknown }
type Op = [string, unknown[]]
let queries: { table: string; ops: Op[] }[]
let answers: Record<string, Answer[]>

function fakeQuery(table: string): unknown {
  const entry = { table, ops: [] as Op[] }
  queries.push(entry)
  const proxy: unknown = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          const answer = answers[table]?.shift() ?? { data: null, error: null }
          return (resolve: (value: Answer) => void) => resolve(answer)
        }
        return (...args: unknown[]) => {
          entry.ops.push([String(prop), args])
          return proxy
        }
      },
    },
  )
  return proxy
}

vi.mock('@/lib/db/client', () => ({ createServerClient: () => ({ from: (table: string) => fakeQuery(table) }) }))

import { decryptJson, encryptJson, fromBytea, toBytea } from '@/lib/crypto/encrypt'
import { parseFeexPayKeys, parseGatewayKeys, saveTestFeexPayKeys, saveTestGatewayKeys, loadTestGatewayKeysStatus } from '../test-gateway-keys'
import { TestCheckoutError } from '../test-checkout'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const SPACE = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const KEYS = { publicKey: 'pk_live_GUARD_public', secretKey: 'sk_live_GUARD_secret' }
const SAVED_AT = '2026-12-19T15:20:00.000Z'

const opsOf = (table: string, op: string) =>
  queries.filter((q) => q.table === table).flatMap((q) => q.ops.filter(([name]) => name === op).map(([, args]) => args))

beforeAll(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64')
})

let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
beforeEach(() => {
  queries = []
  answers = {}
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((s) => vi.spyOn(console, s))
})
afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

function expectNoKeyInConsole() {
  const printed = JSON.stringify(consoleSpies.map((s) => s.mock.calls))
  expect(printed).not.toContain(KEYS.secretKey)
  expect(printed).not.toContain(KEYS.publicKey)
}

describe('parseGatewayKeys — the vendor keys form', () => {
  it('removes EVERY whitespace (ends, inside, line breaks — copy-paste); no environment anywhere (live only)', () => {
    expect(parseGatewayKeys({ publicKey: ` pk_live_ GUARD_\npublic `, secretKey: `sk_live_GUARD\t_secret\n` })).toEqual({ ok: true, keys: KEYS })
  })

  it.each([
    ['public key missing', { publicKey: '', secretKey: 'sk_live_x' }, 'publicKey'],
    ['public key not starting with pk_live_', { publicKey: 'pk_test_x', secretKey: 'sk_live_x' }, 'publicKey'],
    ['public key given in the secret field', { publicKey: 'sk_live_x', secretKey: 'sk_live_y' }, 'publicKey'],
    ['public key that is the prefix alone', { publicKey: 'pk_live_', secretKey: 'sk_live_x' }, 'publicKey'],
    ['secret key missing', { publicKey: 'pk_live_x', secretKey: '  ' }, 'secretKey'],
    ['secret key not starting with sk_live_', { publicKey: 'pk_live_x', secretKey: 'pk_live_y' }, 'secretKey'],
    ['sandbox public key (documented prefix pk_sandbox_)', { publicKey: 'pk_sandbox_x', secretKey: 'sk_live_x' }, 'sandbox'],
    ['sandbox secret key (documented prefix sk_sandbox_)', { publicKey: 'pk_live_x', secretKey: 'sk_sandbox_x' }, 'sandbox'],
  ])('%s → refused on that field', (_label, raw, field) => {
    expect(parseGatewayKeys(raw)).toEqual({ ok: false, field })
  })
})

describe('saveTestGatewayKeys — encrypted with lib/crypto/encrypt.ts, never returned', () => {
  it('no default credential yet → INSERT of one encrypted block (secret_key, public_key), default, currency of the offer', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: null, error: null }, { data: { updated_at: SAVED_AT }, error: null }]

    const result = await saveTestGatewayKeys(LINK, KEYS)

    expect(result).toEqual({ savedAt: SAVED_AT })
    const [row] = opsOf('gateway_credentials', 'insert')[0] as [Record<string, unknown>]
    expect(row).toMatchObject({ space_id: SPACE, gateway: 'fedapay', currency: 'XOF', is_default: true })
    expect(Object.keys(row).sort()).toEqual(['credentials_encrypted', 'currency', 'gateway', 'is_default', 'space_id'])
    // Stored as an opaque block: no key in clear, decrypts to the structured JSON.
    const stored = String(row.credentials_encrypted)
    expect(stored).not.toContain(KEYS.secretKey)
    expect(stored).not.toContain(Buffer.from(KEYS.secretKey).toString('hex'))
    expect(await decryptJson(fromBytea(stored))).toEqual({ secret_key: KEYS.secretKey, public_key: KEYS.publicKey })
    // Only the save time comes back, and only updated_at is read back.
    expect(JSON.stringify(result)).not.toContain('GUARD')
    expect(opsOf('gateway_credentials', 'select').flat()).not.toContain('credentials_encrypted')
    expectNoKeyInConsole()
  })

  it('a FedaPay credential already exists → UPDATE of that row only (new block, status active), no second row', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: { id: 'cred-1' }, error: null }, { data: null, error: null }, { data: { updated_at: SAVED_AT }, error: null }]

    const result = await saveTestGatewayKeys(LINK, KEYS)

    expect(result).toEqual({ savedAt: SAVED_AT })
    expect(opsOf('gateway_credentials', 'insert')).toHaveLength(0)
    const [changes] = opsOf('gateway_credentials', 'update')[1] as [Record<string, unknown>]
    expect(Object.keys(changes).sort()).toEqual(['credentials_encrypted', 'is_default', 'status'])
    expect(changes).toMatchObject({ status: 'active', is_default: true })
    expect(await decryptJson(fromBytea(String(changes.credentials_encrypted)))).toEqual({ secret_key: KEYS.secretKey, public_key: KEYS.publicKey })
    expect(opsOf('gateway_credentials', 'eq')).toContainEqual(['id', 'cred-1'])
    expectNoKeyInConsole()
  })

  it('FeexPay keys → one encrypted block { api_key, shop_id }, default; the other gateway steps down first, its keys untouched', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: null, error: null }, { data: { updated_at: SAVED_AT }, error: null }]

    expect(await saveTestFeexPayKeys(LINK, { apiKey: 'fp_GUARD_key', shopId: 'shopGUARD' })).toEqual({ savedAt: SAVED_AT })

    expect(opsOf('gateway_credentials', 'update')).toEqual([[{ is_default: false }]])
    expect(opsOf('gateway_credentials', 'neq')).toEqual([['gateway', 'feexpay']])
    const [row] = opsOf('gateway_credentials', 'insert')[0] as [Record<string, unknown>]
    expect(row).toMatchObject({ gateway: 'feexpay', is_default: true })
    expect(String(row.credentials_encrypted)).not.toContain('GUARD')
    expect(await decryptJson(fromBytea(String(row.credentials_encrypted)))).toEqual({ api_key: 'fp_GUARD_key', shop_id: 'shopGUARD' })
    expect(JSON.stringify(consoleSpies.map((s) => s.mock.calls))).not.toContain('GUARD')
  })

  it.each([
    ['test key', { apiKey: 'test_abc', shopId: 'shop1' }, 'apiKey'],
    ['prefix alone', { apiKey: 'fp_', shopId: 'shop1' }, 'apiKey'],
    ['shop id missing', { apiKey: 'fp_abc', shopId: ' ' }, 'shopId'],
    ['shop id with unexpected characters', { apiKey: 'fp_abc', shopId: 'a/b?c' }, 'shopId'],
  ])('FeexPay %s → refused on that field (live only)', (_label, raw, field) => {
    expect(parseFeexPayKeys(raw)).toEqual({ ok: false, field })
  })

  it('FeexPay keys pasted with spaces and line breaks → cleaned', () => {
    expect(parseFeexPayKeys({ apiKey: ' fp_a\nbc ', shopId: 'shop 1' })).toEqual({ ok: true, keys: { apiKey: 'fp_abc', shopId: 'shop1' } })
  })

  it('unknown payment link → TestCheckoutError, nothing written', async () => {
    answers.payment_links = [{ data: null, error: null }]
    await expect(saveTestGatewayKeys(LINK, KEYS)).rejects.toBeInstanceOf(TestCheckoutError)
    expect(queries.filter((q) => q.table === 'gateway_credentials')).toHaveLength(0)
  })

  it('database error → the error never carries a key', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: null, error: null }, { data: null, error: { message: 'insert failed', code: '23505' } }]

    const error = await saveTestGatewayKeys(LINK, KEYS).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(JSON.stringify(error)).not.toContain('GUARD')
    expect(String((error as Error).message)).not.toContain('GUARD')
  })
})

describe('loadTestGatewayKeysStatus — "saved on …" and the SHAPE of the public key, never a key', () => {
  it('FedaPay default credential → save time + public key prefix and length (decrypted server-side), no value', async () => {
    const stored = toBytea(await encryptJson({ secret_key: KEYS.secretKey, public_key: KEYS.publicKey }))
    answers.payment_links = [{ data: { space_id: SPACE }, error: null }]
    answers.gateway_credentials = [{ data: { gateway: 'fedapay', updated_at: SAVED_AT, credentials_encrypted: stored }, error: null }]

    const status = await loadTestGatewayKeysStatus(LINK)

    expect(status).toEqual({ gateway: 'fedapay', savedAt: SAVED_AT, publicKey: { prefix: 'pk_live_', length: KEYS.publicKey.length } })
    expect(JSON.stringify(status)).not.toContain('GUARD')
    expectNoKeyInConsole()
  })

  it('credentials that cannot be decrypted on this deployment (another ENCRYPTION_KEY) → saved time, publicKey null', async () => {
    answers.payment_links = [{ data: { space_id: SPACE }, error: null }]
    answers.gateway_credentials = [{ data: { gateway: 'fedapay', updated_at: SAVED_AT, credentials_encrypted: '\\x00ff' }, error: null }]
    expect(await loadTestGatewayKeysStatus(LINK)).toEqual({ gateway: 'fedapay', savedAt: SAVED_AT, publicKey: null })
  })

  it.each([
    ['as expected', 'live_private_GUARD-1_a', true],
    ['with a control character', 'live_private_GUARD\u0000', false],
    ['of the test mode', 'test_private_GUARD', false],
  ])('PayDunya private key %s → only yes or no, never the key', async (_label, privateKey, expected) => {
    const stored = toBytea(await encryptJson({ master_key: 'GUARDmaster', private_key: privateKey, token: 'GUARDtoken' }))
    answers.payment_links = [{ data: { space_id: SPACE }, error: null }]
    answers.gateway_credentials = [{ data: { gateway: 'paydunya', updated_at: SAVED_AT, credentials_encrypted: stored }, error: null }]
    const status = await loadTestGatewayKeysStatus(LINK)
    expect(status).toEqual({ gateway: 'paydunya', savedAt: SAVED_AT, publicKey: null, wellFormed: expected })
    expect(JSON.stringify(status)).not.toContain('GUARD')
  })

  it('no default credential, or another gateway → null', async () => {
    answers.payment_links = [{ data: { space_id: SPACE }, error: null }, { data: { space_id: SPACE }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: { gateway: 'other_gateway', updated_at: SAVED_AT }, error: null }]
    expect(await loadTestGatewayKeysStatus(LINK)).toBeNull()
    expect(await loadTestGatewayKeysStatus(LINK)).toBeNull()
  })
})
