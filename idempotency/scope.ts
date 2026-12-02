import { isPromise } from 'node:util/types'

import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from './errors.js'

// The parts of `scope`, checked whatever its type says: a part JSON writes alike for every caller would put them all in
// one scope, where one receives another's outcome. `operation` names the `@Idempotent` method in the message, never a
// part, which is the caller's data.
export function scopeParts(scope: unknown, operation?: string): readonly string[] {
  const given: readonly unknown[] = Array.isArray(scope) ? (scope as unknown[]) : [scope]
  // By index: a hole reads as `undefined`, and an iterator may be the array's own.
  return Array.from({ length: given.length }, (_, i) => {
    const part = given[i]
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

  if (isPromise(value)) {
    value.catch(() => undefined)
    return 'a Promise'
  }

  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}
