import { createHash } from 'node:crypto'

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
// @throws ErrIdempotencyConfiguration for a function, a symbol or a cycle, naming the member path.
export function fingerprintOf(value: unknown): string {
  const hash = createHash('sha256')
    .update(canonical(value, '$', new Set()) ?? 'null')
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

  if (ancestors.has(object)) {
    throw unsupported(path, 'a cycle')
  }

  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      return `[${object.map((item, i) => canonical(item, `${path}[${i}]`, ancestors) ?? 'null').join(',')}]`
    }

    if (object instanceof Map) {
      const entries = [...object].map(
        ([k, v], i) =>
          `[${canonical(k, `${path}<key ${i}>`, ancestors) ?? 'null'},${canonical(v, `${path}<value ${i}>`, ancestors) ?? 'null'}]`,
      )
      return `{"$map":[${entries.toSorted().join(',')}]}`
    }

    if (object instanceof Set) {
      const items = [...object].map((item, i) => canonical(item, `${path}<item ${i}>`, ancestors) ?? 'null')
      return `{"$set":[${items.toSorted().join(',')}]}`
    }

    // Its pairs live outside its enumerable keys: hashed by its keys, every one would read `{}`.
    if (object instanceof URLSearchParams) {
      return `{"$params":${JSON.stringify(object.toString())}}`
    }

    const toJSON = (object as { toJSON?: unknown }).toJSON
    if (typeof toJSON === 'function') {
      return canonical(toJSON.call(object), path, ancestors)
    }

    const members: string[] = []
    for (const key of Object.keys(object).toSorted()) {
      const member = canonical((object as Record<string, unknown>)[key], `${path}.${key}`, ancestors)
      if (member !== undefined) {
        members.push(`${JSON.stringify(key.startsWith('$') ? `$${key}` : key)}:${member}`)
      }
    }

    return `{${members.join(',')}}`
  } finally {
    ancestors.delete(object)
  }
}

function unsupported(path: string, what: string): ErrIdempotencyConfiguration {
  return new ErrIdempotencyConfiguration(
    errMessage(`Cannot fingerprint the call: ${path} is ${what}`)
      .solutions('Pass a fingerprint built from plain data, such as the fields that make the call what it is')
      .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
      .build(),
  )
}
