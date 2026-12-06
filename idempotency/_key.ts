import { createHash } from 'node:crypto'

import { ErrIdempotencyKeyInvalid } from './errors.js'

const MAX_KEY_LENGTH = 255

// Checks the one key rule everywhere: 1 to 255 characters, each printable ASCII (`0x20` to `0x7e`).
export function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string') {
    throw new ErrIdempotencyKeyInvalid('it must be a string')
  }

  if (key.length === 0) {
    throw new ErrIdempotencyKeyInvalid('it is empty')
  }

  if (key.length > MAX_KEY_LENGTH) {
    throw new ErrIdempotencyKeyInvalid(`it is longer than ${MAX_KEY_LENGTH} characters`)
  }

  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) {
      throw new ErrIdempotencyKeyInvalid('it contains a character outside printable ASCII')
    }
  }
}

// The key a record is stored under: SHA-256 hex of the scope parts and the key, kept apart by JSON so
// `['a', 'bc']` and `['ab', 'c']` never meet. The key itself never reaches the store.
export function recordKey(scope: readonly string[], key: string): string {
  return createHash('sha256')
    .update(JSON.stringify([...scope, key]))
    .digest('hex')
}
