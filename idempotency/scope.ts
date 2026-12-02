import { isPromise } from 'node:util/types'

import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from './errors.js'
import { handled } from './rejection.js'

// What `scope` holds, unchecked, each part read once and its rejection handled: a later read could find another value than
// the one checked. By index: a hole reads as `undefined`, and an iterator may be the array's own.
export function givenParts(scope: unknown): readonly unknown[] {
  const given: readonly unknown[] = Array.isArray(scope) ? (scope as unknown[]) : [scope]
  return Array.from({ length: given.length }, (_, i) => handled(given[i]))
}

// The parts of `scope`, checked whatever its type says: a part JSON writes alike for every caller would put them all in
// one scope, where one receives another's outcome. `operation` names the `@Idempotent` method in the message, never a
// part, which is the caller's data.
export function scopeParts(scope: unknown, operation?: string): readonly string[] {
  return givenParts(scope).map((part, i) => {
    if (typeof part === 'string') {
      return part
    }

    const of = operation === undefined ? '' : ` of "${operation}"`
    throw new ErrIdempotencyConfiguration(
      errMessage(`Cannot scope the idempotency key${of}: scope part ${i} is ${kindOfScope(part)}, not a string`)
        .solutions('Return a string or an array of strings from a synchronous scope function')
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  })
}

// What a refused scope value is, for a message. A Promise's rejection is handled here, or Node would end the process on
// it.
export function kindOfScope(value: unknown): string {
  if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    return String(value)
  }

  if (isPromise(handled(value))) {
    return 'a Promise'
  }

  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}
