import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration, ErrIdempotencyRecordUnreadable } from '../../errors.js'
import type {
  IdempotencyAcquireResult,
  IdempotencyClaim,
  IdempotencyCompleteOptions,
  IdempotencyLease,
  IdempotencyStore,
  IdempotencyStoreCallOptions,
} from '../../store.js'

/**
 * An {@link IdempotencyStore} that seals every stored outcome with AES-256-GCM before another store keeps it.
 *
 * The first secret seals and every secret opens: to rotate, put the new one first and keep the old one until its
 * records expire. Each is at least 32 characters or 32 bytes. A sealed outcome is bound to its record key. A record
 * stored in plain text is refused rather than trusted: a key completed before this store was put in place cannot be
 * replayed, and runs again only once its `ttl` ends.
 *
 * ```ts
 * const records = new PostgresIdempotencyStore(pool)
 * app.install(Idempotency(i => i.store(new EncryptedIdempotencyStore(records, [secret, previousSecret]))))
 * ```
 *
 * Keep the inner store for what the wrapper does not have, such as `records.prune()`. For `.store(key)`, build the
 * wrapper inside the binding of that key. `maxOutcomeSize` counts the bytes before sealing, which adds 29.
 */
export class EncryptedIdempotencyStore implements IdempotencyStore {
  readonly #store: IdempotencyStore
  readonly #sealer: Sealer

  /** @throws {@link ErrIdempotencyConfiguration} for no secret, or one under 32 characters or bytes. */
  constructor(store: IdempotencyStore, secrets: readonly (string | Uint8Array)[]) {
    this.#store = store
    this.#sealer = newSealer(secrets)
  }

  /** @throws {@link ErrIdempotencyRecordUnreadable} for a completed record that is not sealed, or that no secret opens. */
  async acquire(claim: IdempotencyClaim, options?: IdempotencyStoreCallOptions): Promise<IdempotencyAcquireResult> {
    const found = await this.#store.acquire(claim, options)
    return found.state === 'completed' ? { ...found, outcome: this.#sealer.open(found.outcome, claim.key) } : found
  }

  extend(lease: IdempotencyLease, lockTTL: Duration, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    return this.#store.extend(lease, lockTTL, options)
  }

  async complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    return this.#store.complete(lease, this.#sealer.seal(outcome, lease.key), ttl, options)
  }

  release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    return this.#store.release(lease, options)
  }
}

interface Sealer {
  seal(plain: Uint8Array, recordKey: string): Uint8Array
  open(sealed: Uint8Array, recordKey: string): Uint8Array
}

// The first byte of a plain outcome is 0x01: the two are never mistaken for each other.
const SEALED = 0x02
const IV_LENGTH = 12
const TAG_LENGTH = 16
const MIN_SECRET_LENGTH = 32
const INFO = 'caffeinejs.idempotency.v2'

// AES-256-GCM over the given secrets: `0x02 | iv | ciphertext | tag`, with the record key as additional authenticated
// data, so a record cannot be moved to another key. `open` tries each secret in order.
function newSealer(secrets: readonly (string | Uint8Array)[]): Sealer {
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
      const sealed = Buffer.concat([Buffer.of(SEALED), iv, body, cipher.getAuthTag()])
      return new Uint8Array(sealed.buffer, sealed.byteOffset, sealed.byteLength)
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
          const plain = Buffer.concat([decipher.update(body), decipher.final()])
          return new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength)
        } catch {
          // Another secret may have sealed it.
        }
      }

      throw new ErrIdempotencyRecordUnreadable()
    },
  }
}

function invalidSecret(message: string): ErrIdempotencyConfiguration {
  return new ErrIdempotencyConfiguration(
    errMessage(message)
      .solutions('Pass secrets of at least 32 characters or 32 bytes, such as randomBytes(32)')
      .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
      .build(),
  )
}
