import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  encryptJson,
  decryptJson,
  assertEncryptionKey,
  toBytea,
  fromBytea,
  EncryptionKeyError,
  DecryptionError,
} from '../encrypt'

// 32 random bytes, base64 — crypto_secretbox_KEYBYTES = 32.
const TEST_KEY = 'q7m2Vx0Yb3rK9pT1sW4uZ6cE8gH0jL2nP5qR7tV9xA0='
const OTHER_KEY = 'Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE='

const credentials = { secret_key: 'sk_sandbox_abc', public_key: 'pk_sandbox_xyz', environment: 'sandbox' }

let savedKey: string | undefined

beforeEach(() => {
  savedKey = process.env.ENCRYPTION_KEY
  process.env.ENCRYPTION_KEY = TEST_KEY
})

afterEach(() => {
  if (savedKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = savedKey
})

describe('encryptJson / decryptJson — round trip', () => {
  it('decrypts back to the exact structured object', async () => {
    const blob = await encryptJson(credentials)
    expect(await decryptJson(blob)).toEqual(credentials)
  })

  it('stores the whole object as one opaque block (no plaintext field leaks)', async () => {
    const blob = await encryptJson(credentials)
    const asText = Buffer.from(blob).toString('latin1')
    expect(asText).not.toContain('sk_sandbox_abc')
    expect(asText).not.toContain('secret_key')
  })

  it('uses a fresh random nonce: same input → different ciphertexts', async () => {
    const a = await encryptJson(credentials)
    const b = await encryptJson(credentials)
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false)
  })

  it('layout is nonce (24 bytes) || MAC (16 bytes) || ciphertext — XSalsa20-Poly1305', async () => {
    const plaintextLength = Buffer.byteLength(JSON.stringify(credentials))
    const blob = await encryptJson(credentials)
    expect(blob.length).toBe(24 + 16 + plaintextLength)
  })

  it('survives the bytea round trip used by PostgREST (\\x-prefixed hex)', async () => {
    const blob = await encryptJson(credentials)
    const bytea = toBytea(blob)
    expect(bytea.startsWith('\\x')).toBe(true)
    expect(await decryptJson(fromBytea(bytea))).toEqual(credentials)
  })
})

describe('decryptJson — tampering and wrong key', () => {
  it('rejects a ciphertext with one flipped byte (Poly1305 authentication)', async () => {
    const blob = await encryptJson(credentials)
    blob[blob.length - 1] ^= 0x01
    await expect(decryptJson(blob)).rejects.toBeInstanceOf(DecryptionError)
  })

  it('rejects a ciphertext encrypted under another key', async () => {
    const blob = await encryptJson(credentials)
    process.env.ENCRYPTION_KEY = OTHER_KEY
    await expect(decryptJson(blob)).rejects.toBeInstanceOf(DecryptionError)
  })

  it('rejects a blob shorter than nonce + MAC', async () => {
    await expect(decryptJson(new Uint8Array(10))).rejects.toBeInstanceOf(DecryptionError)
  })

  it('never includes the plaintext or the key in the error message', async () => {
    const blob = await encryptJson(credentials)
    process.env.ENCRYPTION_KEY = OTHER_KEY
    const err = await decryptJson(blob).catch((e: Error) => e)
    expect(String(err)).not.toContain('sk_sandbox_abc')
    expect(String(err)).not.toContain(OTHER_KEY)
  })
})

describe('ENCRYPTION_KEY — explicit failure', () => {
  it('assertEncryptionKey() throws when the variable is missing (startup check)', async () => {
    delete process.env.ENCRYPTION_KEY
    await expect(assertEncryptionKey()).rejects.toBeInstanceOf(EncryptionKeyError)
  })

  it('assertEncryptionKey() throws when the key is not 32 bytes', async () => {
    process.env.ENCRYPTION_KEY = Buffer.from('too-short').toString('base64')
    await expect(assertEncryptionKey()).rejects.toBeInstanceOf(EncryptionKeyError)
  })

  it('assertEncryptionKey() resolves with a valid key', async () => {
    await expect(assertEncryptionKey()).resolves.toBeUndefined()
  })

  it('encryptJson throws instead of encrypting with an empty/absent key', async () => {
    delete process.env.ENCRYPTION_KEY
    await expect(encryptJson(credentials)).rejects.toBeInstanceOf(EncryptionKeyError)
  })

  it('decryptJson throws when the key is absent', async () => {
    const blob = await encryptJson(credentials)
    delete process.env.ENCRYPTION_KEY
    await expect(decryptJson(blob)).rejects.toBeInstanceOf(EncryptionKeyError)
  })
})
