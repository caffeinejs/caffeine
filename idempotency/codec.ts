/**
 * Turns an outcome into the bytes a store keeps, and back.
 *
 * Whatever `encode` throws, the outcome is stored as unavailable: a duplicate is refused, never run again.
 */
export interface IdempotencyCodec<T> {
  encode(value: T): Uint8Array
  decode(bytes: Uint8Array): T
}

const TAG = '$caffeine'

type Tagged = { [TAG]: string; value?: unknown }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * UTF-8 JSON that round-trips `Date`, `bigint`, `Uint8Array`, `Map` and `Set` anywhere in the value, and
 * `undefined` at the top level. Each is written as `{ "$caffeine": "<type>", "value": ... }`; a plain object that
 * has a `$caffeine` key of its own is escaped, so it decodes as written. Other members follow JSON: an `undefined`
 * member is dropped, and a class instance keeps only its own enumerable properties.
 *
 * `encode` throws `TypeError` for a function, a symbol, a stream, an invalid `Date` or a cycle.
 */
export const jsonCodec: IdempotencyCodec<unknown> = {
  encode(value) {
    const tree = value === undefined ? { [TAG]: 'undefined' } : toTagged(value, new Set())
    return encoder.encode(JSON.stringify(tree))
  },
  decode(bytes) {
    return fromTagged(JSON.parse(decoder.decode(bytes)))
  },
}

function toTagged(value: unknown, path: Set<object>): unknown {
  switch (typeof value) {
    case 'function':
      throw new TypeError('Cannot encode the outcome: it contains a function')
    case 'symbol':
      throw new TypeError('Cannot encode the outcome: it contains a symbol')
    case 'bigint':
      return { [TAG]: 'bigint', value: value.toString() }
    case 'object':
      break
    default:
      return value
  }

  if (value === null) {
    return null
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new TypeError('Cannot encode the outcome: it contains an invalid Date')
    }

    return { [TAG]: 'date', value: value.toISOString() }
  }

  if (value instanceof Uint8Array) {
    return { [TAG]: 'bytes', value: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') }
  }

  if (isStream(value)) {
    throw new TypeError('Cannot encode the outcome: it contains a stream')
  }

  if (path.has(value)) {
    throw new TypeError('Cannot encode the outcome: it contains a cycle')
  }

  path.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => (item === undefined ? null : toTagged(item, path)))
    }

    if (value instanceof Map) {
      return { [TAG]: 'map', value: [...value].map(([k, v]) => [toEntry(k, path), toEntry(v, path)]) }
    }

    if (value instanceof Set) {
      return { [TAG]: 'set', value: [...value].map(item => toEntry(item, path)) }
    }

    const out: Record<string, unknown> = {}
    for (const [key, member] of Object.entries(value)) {
      if (member !== undefined) {
        define(out, key, toTagged(member, path))
      }
    }

    return Object.hasOwn(value, TAG) ? { [TAG]: 'object', value: out } : out
  } finally {
    path.delete(value)
  }
}

// A Map key or value, or a Set item, keeps `undefined` apart from `null`: both are valid and distinct there.
function toEntry(value: unknown, path: Set<object>): unknown {
  return value === undefined ? { [TAG]: 'undefined' } : toTagged(value, path)
}

function fromTagged(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(fromTagged)
  }

  if (value === null || typeof value !== 'object') {
    return value
  }

  if (!Object.hasOwn(value, TAG)) {
    return fromObject(value as Record<string, unknown>)
  }

  const tagged = value as Tagged
  switch (tagged[TAG]) {
    case 'undefined':
      return undefined
    case 'date':
      return new Date(tagged.value as string)
    case 'bigint':
      return BigInt(tagged.value as string)
    case 'bytes':
      return new Uint8Array(Buffer.from(tagged.value as string, 'base64'))
    case 'map':
      return new Map((tagged.value as [unknown, unknown][]).map(([k, v]) => [fromTagged(k), fromTagged(v)]))
    case 'set':
      return new Set((tagged.value as unknown[]).map(fromTagged))
    case 'object':
      return fromObject(tagged.value as Record<string, unknown>)
    default:
      throw new TypeError(`Cannot decode the outcome: unknown tag "${tagged[TAG]}"`)
  }
}

function fromObject(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, member] of Object.entries(value)) {
    define(out, key, fromTagged(member))
  }

  return out
}

// A member named `__proto__` stays a member: an assignment would set the object's prototype instead.
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function isStream(value: object): boolean {
  const candidate = value as { pipe?: unknown; getReader?: unknown; [Symbol.asyncIterator]?: unknown }
  return (
    typeof candidate.pipe === 'function' ||
    typeof candidate.getReader === 'function' ||
    typeof candidate[Symbol.asyncIterator] === 'function'
  )
}
