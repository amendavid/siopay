import sodium from 'libsodium-wrappers'

// Application-level encryption for every `credentials_encrypted` column
// (gateway_credentials, integrations, and any future table of the same kind).
//
// Algorithm — verified against libsodium-wrappers, not assumed:
//   crypto_secretbox_easy = XSalsa20 stream cipher + Poly1305 MAC
//   (authenticated encryption; NOT AES-256-GCM).
//   key 32 bytes, nonce 24 bytes (random per message), MAC 16 bytes.
//
// Stored layout (one opaque bytea block): nonce (24) || MAC (16) || ciphertext.
// The plaintext is a structured JSON object, encrypted as a whole — never one
// column per secret field.
//
// Key: ENCRYPTION_KEY, base64 of 32 bytes, server-side env var only.
// Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

export class EncryptionKeyError extends Error {
  name = 'EncryptionKeyError'
}

export class DecryptionError extends Error {
  name = 'DecryptionError'
}

async function getKey(): Promise<Uint8Array> {
  await sodium.ready
  const raw = process.env.ENCRYPTION_KEY
  if (!raw) {
    throw new EncryptionKeyError('ENCRYPTION_KEY is not set')
  }
  const key = new Uint8Array(Buffer.from(raw, 'base64'))
  if (key.length !== sodium.crypto_secretbox_KEYBYTES) {
    throw new EncryptionKeyError(
      `ENCRYPTION_KEY must decode to ${sodium.crypto_secretbox_KEYBYTES} bytes (base64)`,
    )
  }
  return key
}

/** Startup check — throws EncryptionKeyError if the key is missing or malformed. */
export async function assertEncryptionKey(): Promise<void> {
  await getKey()
}

export async function encryptJson(value: unknown): Promise<Uint8Array> {
  const key = await getKey()
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES)
  const plaintext = sodium.from_string(JSON.stringify(value))
  const boxed = sodium.crypto_secretbox_easy(plaintext, nonce, key)

  const out = new Uint8Array(nonce.length + boxed.length)
  out.set(nonce, 0)
  out.set(boxed, nonce.length)
  return out
}

export async function decryptJson<T = unknown>(blob: Uint8Array): Promise<T> {
  const key = await getKey()
  const nonceBytes = sodium.crypto_secretbox_NONCEBYTES
  if (blob.length < nonceBytes + sodium.crypto_secretbox_MACBYTES) {
    throw new DecryptionError('Encrypted blob is too short')
  }

  const nonce = blob.subarray(0, nonceBytes)
  const boxed = blob.subarray(nonceBytes)
  let plaintext: Uint8Array
  try {
    plaintext = sodium.crypto_secretbox_open_easy(boxed, nonce, key)
  } catch {
    // Wrong key or tampered ciphertext — never echo key or payload.
    throw new DecryptionError('Decryption failed: wrong key or corrupted data')
  }

  try {
    return JSON.parse(sodium.to_string(plaintext)) as T
  } catch {
    throw new DecryptionError('Decrypted payload is not valid JSON')
  }
}

/** Uint8Array → PostgREST bytea literal (\x-prefixed hex). */
export function toBytea(bytes: Uint8Array): string {
  return '\\x' + Buffer.from(bytes).toString('hex')
}

/** PostgREST bytea literal (\x-prefixed hex) → Uint8Array. */
export function fromBytea(value: string): Uint8Array {
  if (!value.startsWith('\\x')) {
    throw new DecryptionError('Unexpected bytea format')
  }
  return new Uint8Array(Buffer.from(value.slice(2), 'hex'))
}
