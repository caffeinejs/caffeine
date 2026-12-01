import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration, ErrIdempotencyRecordUnreadable } from './errors.js'

export type OutcomeKind = 'value' | 'error' | 'unavailable'

export interface Sealer {
  seal(plain: Uint8Array, recordKey: string): Uint8Array
  open(sealed: Uint8Array, recordKey: string): Uint8Array
}

const PLAIN = 0x01
const SEALED = 0x02
const IV_LENGTH = 12
const TAG_LENGTH = 16
const MIN_SECRET_LENGTH = 32
const INFO = 'caffeinejs.idempotency.v1'

const KIND_BYTE: Record<OutcomeKind, number> = { value: 0x01, error: 0x02, unavailable: 0x03 }
const BYTE_KIND: Record<number, OutcomeKind> = { 0x01: 'value', 0x02: 'error', 0x03: 'unavailable' }

// AES-256-GCM over the given secrets: the first seals, `open` tries each in order, so a secret is rotated by
// putting the new one first and keeping the old one until its records expire.
export function newSealer(secrets: readonly (string | Uint8Array)[]): Sealer {
  if (secrets.length === 0) {
    throw invalidSecret('Cannot seal idempotency records: no encryption secret was given')
  }

  const keys = secrets.map((secret, i) => {
    const length = typeof secret === 'string' ? secret.length : secret.byteLength
    if ((typeof secret !== 'string' && !(secret instanceof Uint8Array)) || length < MIN_SECRET_LENGTH) {
      throw invalidSecret(
        `Cannot seal idempotency records: encryption secret ${i + 1} is shorter than ${MIN_SECRET_LENGTH} ${typeof secret === 'string' ? 'characters' : 'bytes'}`,
      )
    }

    return Buffer.from(hkdfSync('sha256', secret, '', INFO, 32))
  })

  return {
    seal(plain, recordKey) {
      const iv = randomBytes(IV_LENGTH)
      const cipher = createCipheriv('aes-256-gcm', keys[0]!, iv, { authTagLength: TAG_LENGTH })
      cipher.setAAD(Buffer.from(recordKey, 'utf8'))
      const body = Buffer.concat([cipher.update(plain), cipher.final()])
      return Buffer.concat([Buffer.of(SEALED), iv, body, cipher.getAuthTag()])
    },
    open(sealed, recordKey) {
      if (sealed.byteLength < 1 + IV_LENGTH + TAG_LENGTH || sealed[0] !== SEALED) {
        throw new ErrIdempotencyRecordUnreadable()
      }

      const iv = sealed.subarray(1, 1 + IV_LENGTH)
      const body = sealed.subarray(1 + IV_LENGTH, sealed.byteLength - TAG_LENGTH)
      const tag = sealed.subarray(sealed.byteLength - TAG_LENGTH)

      for (const key of keys) {
        try {
          const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH })
          decipher.setAAD(Buffer.from(recordKey, 'utf8'))
          decipher.setAuthTag(tag)
          return Buffer.concat([decipher.update(body), decipher.final()])
        } catch {
          // Another secret may have sealed it.
        }
      }

      throw new ErrIdempotencyRecordUnreadable()
    },
  }
}

// Frames an outcome for the store. Plain: `0x01 | kind | payload`. Sealed: `0x02 | iv | ciphertext of (kind |
// payload) | tag`, with the record key as additional authenticated data, so a record cannot be moved to another key.
export function frame(
  kind: OutcomeKind,
  payload: Uint8Array,
  recordKey: string,
  sealer: Sealer | undefined,
): Uint8Array {
  const inner = Buffer.concat([Buffer.of(KIND_BYTE[kind]), payload])
  return view(sealer === undefined ? Buffer.concat([Buffer.of(PLAIN), inner]) : sealer.seal(inner, recordKey))
}

// Reads back what frame wrote.
//
// @throws ErrIdempotencyRecordUnreadable for an unknown layout, a sealed record with no sealer, one no
// secret opens, and a plain record once a sealer is configured: plaintext is never accepted with encryption on.
export function unframe(
  bytes: Uint8Array,
  recordKey: string,
  sealer: Sealer | undefined,
): { kind: OutcomeKind; payload: Uint8Array } {
  let inner: Uint8Array
  if (bytes[0] === SEALED && sealer !== undefined) {
    inner = sealer.open(bytes, recordKey)
  } else if (bytes[0] === PLAIN && sealer === undefined) {
    inner = bytes.subarray(1)
  } else {
    throw new ErrIdempotencyRecordUnreadable()
  }

  const kind = inner.byteLength > 0 ? BYTE_KIND[inner[0]!] : undefined
  if (kind === undefined) {
    throw new ErrIdempotencyRecordUnreadable()
  }

  return { kind, payload: view(inner.subarray(1)) }
}

// A plain `Uint8Array` over the same memory: what the SPI and the codecs deal in, never a `Buffer`.
function view(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function invalidSecret(message: string): ErrIdempotencyConfiguration {
  return new ErrIdempotencyConfiguration(
    errMessage(message)
      .solutions('Pass secrets of at least 32 characters or 32 bytes, such as randomBytes(32)')
      .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
      .build(),
  )
}
