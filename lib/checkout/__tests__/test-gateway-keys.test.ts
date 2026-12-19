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

import { decryptJson, fromBytea } from '@/lib/crypto/encrypt'
import { parseGatewayKeys, saveTestGatewayKeys, loadTestGatewayKeysStatus } from '../test-gateway-keys'
import { TestCheckoutError } from '../test-checkout'

const LINK = '0b1c2d3e-4f50-4617-8899-aabbccddeeff'
const SPACE = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const KEYS = { publicKey: 'pk_sandbox_GUARD_public', secretKey: 'sk_sandbox_GUARD_secret', environment: 'sandbox' as const }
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
  it('trims both keys and keeps the environment', () => {
    expect(parseGatewayKeys({ publicKey: ` ${KEYS.publicKey} `, secretKey: `${KEYS.secretKey}\n`, environment: 'sandbox' })).toEqual({ ok: true, keys: KEYS })
  })

  it.each([
    ['public key missing', { publicKey: '', secretKey: 'sk', environment: 'live' }, 'publicKey'],
    ['public key with inner spaces', { publicKey: 'pk live', secretKey: 'sk', environment: 'live' }, 'publicKey'],
    ['secret key missing', { publicKey: 'pk', secretKey: '  ', environment: 'live' }, 'secretKey'],
    ['secret key with inner spaces', { publicKey: 'pk', secretKey: 'sk x', environment: 'live' }, 'secretKey'],
    ['environment missing', { publicKey: 'pk', secretKey: 'sk', environment: '' }, 'environment'],
    ['environment unknown', { publicKey: 'pk', secretKey: 'sk', environment: 'prod' }, 'environment'],
  ])('%s → refused on that field', (_label, raw, field) => {
    expect(parseGatewayKeys(raw)).toEqual({ ok: false, field })
  })
})

describe('saveTestGatewayKeys — encrypted with lib/crypto/encrypt.ts, never returned', () => {
  it('no default credential yet → INSERT of one encrypted block (secret_key, public_key, environment), default, currency of the offer', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: { updated_at: SAVED_AT }, error: null }]

    const result = await saveTestGatewayKeys(LINK, KEYS)

    expect(result).toEqual({ savedAt: SAVED_AT })
    const [row] = opsOf('gateway_credentials', 'insert')[0] as [Record<string, unknown>]
    expect(row).toMatchObject({ space_id: SPACE, gateway: 'fedapay', currency: 'XOF', is_default: true })
    expect(Object.keys(row).sort()).toEqual(['credentials_encrypted', 'currency', 'gateway', 'is_default', 'space_id'])
    // Stored as an opaque block: no key in clear, decrypts to the structured JSON.
    const stored = String(row.credentials_encrypted)
    expect(stored).not.toContain(KEYS.secretKey)
    expect(stored).not.toContain(Buffer.from(KEYS.secretKey).toString('hex'))
    expect(await decryptJson(fromBytea(stored))).toEqual({ secret_key: KEYS.secretKey, public_key: KEYS.publicKey, environment: 'sandbox' })
    // Only the save time comes back, and only updated_at is read back.
    expect(JSON.stringify(result)).not.toContain('GUARD')
    expect(opsOf('gateway_credentials', 'select').flat()).not.toContain('credentials_encrypted')
    expectNoKeyInConsole()
  })

  it('a FedaPay default credential already exists → UPDATE of that row only (new block, status active), no second row', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: { id: 'cred-1', gateway: 'fedapay' }, error: null }, { data: { updated_at: SAVED_AT }, error: null }]

    const result = await saveTestGatewayKeys(LINK, { ...KEYS, environment: 'live' })

    expect(result).toEqual({ savedAt: SAVED_AT })
    expect(opsOf('gateway_credentials', 'insert')).toHaveLength(0)
    const [changes] = opsOf('gateway_credentials', 'update')[0] as [Record<string, unknown>]
    expect(Object.keys(changes).sort()).toEqual(['credentials_encrypted', 'status'])
    expect(changes.status).toBe('active')
    expect(await decryptJson(fromBytea(String(changes.credentials_encrypted)))).toMatchObject({ environment: 'live' })
    expect(opsOf('gateway_credentials', 'eq')).toContainEqual(['id', 'cred-1'])
    expectNoKeyInConsole()
  })

  it('the default credential of the space is another gateway → refused, nothing written', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: { id: 'cred-2', gateway: 'other_gateway' }, error: null }]

    await expect(saveTestGatewayKeys(LINK, KEYS)).rejects.toBeInstanceOf(TestCheckoutError)
    expect(opsOf('gateway_credentials', 'insert')).toHaveLength(0)
    expect(opsOf('gateway_credentials', 'update')).toHaveLength(0)
  })

  it('unknown payment link → TestCheckoutError, nothing written', async () => {
    answers.payment_links = [{ data: null, error: null }]
    await expect(saveTestGatewayKeys(LINK, KEYS)).rejects.toBeInstanceOf(TestCheckoutError)
    expect(queries.filter((q) => q.table === 'gateway_credentials')).toHaveLength(0)
  })

  it('database error → the error never carries a key', async () => {
    answers.payment_links = [{ data: { space_id: SPACE, offers: { base_price_currency: 'XOF' } }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: null, error: { message: 'insert failed', code: '23505' } }]

    const error = await saveTestGatewayKeys(LINK, KEYS).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(JSON.stringify(error)).not.toContain('GUARD')
    expect(String((error as Error).message)).not.toContain('GUARD')
  })
})

describe('loadTestGatewayKeysStatus — only "saved on …", never the keys', () => {
  it('FedaPay default credential → its save time, reading updated_at only', async () => {
    answers.payment_links = [{ data: { space_id: SPACE }, error: null }]
    answers.gateway_credentials = [{ data: { gateway: 'fedapay', updated_at: SAVED_AT }, error: null }]

    expect(await loadTestGatewayKeysStatus(LINK)).toEqual({ savedAt: SAVED_AT })
    expect(opsOf('gateway_credentials', 'select').flat().join(',')).not.toContain('credentials_encrypted')
  })

  it('no default credential, or another gateway → null', async () => {
    answers.payment_links = [{ data: { space_id: SPACE }, error: null }, { data: { space_id: SPACE }, error: null }]
    answers.gateway_credentials = [{ data: null, error: null }, { data: { gateway: 'other_gateway', updated_at: SAVED_AT }, error: null }]
    expect(await loadTestGatewayKeysStatus(LINK)).toBeNull()
    expect(await loadTestGatewayKeysStatus(LINK)).toBeNull()
  })
})
