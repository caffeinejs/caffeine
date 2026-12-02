import { createHash } from 'node:crypto'
import { isPromise } from 'node:util/types'

import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from './errors.js'

// `v1.` and the SHA-256, base64url, of the canonical JSON of `value`: object keys sorted by code unit, array order
// kept, `undefined` members dropped. Typed values are tagged objects (`$bytes` by their own SHA-256 for any buffer or
// view, `$date`, `$bigint`, `$number` for NaN and the infinities, `$params` for URLSearchParams, `$map` of sorted
// entries, `$set` of sorted items), and
// a plain key that starts with `$` gains one more, so a plain object never encodes like a typed value. Equal requests hash equal however their keys were ordered.
//
// Any other object is read through `toJSON` or its own enumerable keys: a class that keeps its data in `#private` fields
// reads as `{}`, so such a value needs a fingerprint built from plain data.
//
// @throws ErrIdempotencyConfiguration for a function, a symbol, a Promise or a cycle, naming the member path.
export function fingerprintOf(value: unknown): string {
  const hash = createHash('sha256')
    .update(canonicalOrNull(value, '$', new Set()))
    .digest('base64url')
  return `v1.${hash}`
}

// `undefined` means "leave the member out", as JSON does.
function canonical(value: unknown, path: string, ancestors: Set<object>): string | undefined {
  switch (typeof value) {
    case 'undefined':
      return undefined
    case 'string':
    case 'boolean':
      return JSON.stringify(value)
    case 'number':
      // JSON writes every one of these as null.
      return Number.isFinite(value) ? JSON.stringify(value) : `{"$number":"${String(value)}"}`
    case 'bigint':
      return `{"$bigint":${JSON.stringify(value.toString())}}`
    case 'function':
    case 'symbol':
      throw unsupported(path, `a ${typeof value}`)
    default:
      break
  }

  if (value === null) {
    return 'null'
  }

  const object = value as object

  if (object instanceof Date) {
    return `{"$date":${JSON.stringify(Number.isNaN(object.getTime()) ? null : object.toISOString())}}`
  }

  if (object instanceof ArrayBuffer || ArrayBuffer.isView(object)) {
    const bytes =
      object instanceof ArrayBuffer
        ? new Uint8Array(object)
        : new Uint8Array(object.buffer, object.byteOffset, object.byteLength)
    return `{"$bytes":"${createHash('sha256').update(bytes).digest('hex')}"}`
  }

  // What an async fingerprint returns: it has no members, so every one would hash as `{}`. Its rejection is handled
  // here, or Node would end the process on it.
  if (isPromise(object)) {
    object.catch(() => undefined)
    throw unsupported(path, 'a Promise')
  }

  if (ancestors.has(object)) {
    throw unsupported(path, 'a cycle')
  }

  ancestors.add(object)
  try {
    return canonicalMembers(object, path, ancestors)
  } finally {
    ancestors.delete(object)
  }
}

// An array item, a Map key or value, or a Set item, which JSON writes as null when it is `undefined`.
function canonicalOrNull(value: unknown, path: string, ancestors: Set<object>): string {
  return canonical(value, path, ancestors) ?? 'null'
}

// An object that is not bytes or a Date, already among `ancestors`.
function canonicalMembers(object: object, path: string, ancestors: Set<object>): string | undefined {
  if (Array.isArray(object)) {
    // By index: `map` skips a hole, so `[,]` would hash as `[]`, and an iterator may be the array's own.
    const array = object as unknown[]
    const items = Array.from({ length: array.length }, (_, i) => canonicalOrNull(array[i], `${path}[${i}]`, ancestors))
    return `[${items.join(',')}]`
  }

  if (object instanceof Map) {
    const entries = [...object].map(([k, v], i) => {
      const key = canonicalOrNull(k, `${path}<key ${i}>`, ancestors)
      const member = canonicalOrNull(v, `${path}<value ${i}>`, ancestors)
      return `[${key},${member}]`
    })
    return `{"$map":[${entries.toSorted(byCodeUnit).join(',')}]}`
  }

  if (object instanceof Set) {
    const items = [...object].map((item, i) => canonicalOrNull(item, `${path}<item ${i}>`, ancestors))
    return `{"$set":[${items.toSorted(byCodeUnit).join(',')}]}`
  }

  // Its pairs live outside its enumerable keys: hashed by its keys, every one would read `{}`.
  if (object instanceof URLSearchParams) {
    const params: URLSearchParams = object
    return `{"$params":${JSON.stringify(params.toString())}}`
  }

  const toJSON = (object as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') {
    return canonical(toJSON.call(object), path, ancestors)
  }

  const members: string[] = []
  for (const key of Object.keys(object).toSorted(byCodeUnit)) {
    const member = canonical((object as Record<string, unknown>)[key], `${path}.${key}`, ancestors)
    if (member !== undefined) {
      const name = key.startsWith('$') ? `$${key}` : key
      members.push(`${JSON.stringify(name)}:${member}`)
    }
  }

  return `{${members.join(',')}}`
}

// By UTF-16 code unit, the default sort's order: a locale-aware order would make the hash depend on the host.
function byCodeUnit(a: string, b: string): number {
  if (a === b) {
    return 0
  }

  return a < b ? -1 : 1
}

function unsupported(path: string, what: string): ErrIdempotencyConfiguration {
  return new ErrIdempotencyConfiguration(
    errMessage(`Cannot fingerprint the call: ${path} is ${what}`)
      .solutions('Pass a fingerprint built from plain data, such as the fields that make the call what it is')
      .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
      .build(),
  )
}
