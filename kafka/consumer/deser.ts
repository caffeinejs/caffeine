import type { KafkaDeserializers, KafkaMessage } from '../config.js'

/** Marks the value a wrapped deserializer returns in place of a key or value it could not read. */
export const kDeserError = Symbol('@caffeinejs/kafka:deser-error')

/** A captured deserialization failure, carried on the record via the {@link kDeserError} sentinel. */
export interface DeserError {
  payloadType: 'key' | 'value'
  rawKey?: Buffer
  rawValue?: Buffer
  error: unknown
}

/**
 * Marks, on a record's `metadata`, the {@link RawRecord} the wrapped deserializers kept: what the engine needs to
 * forward the record as the broker sent it.
 */
export const kRaw = Symbol('@caffeinejs/kafka:raw')

// Carries the key snapshot from the key wrapper to the value wrapper through the library's per-record input.
const kKey = Symbol('@caffeinejs/kafka:raw-key')

// Set on the library's per-record input once a part of the record failed.
const kFailed = Symbol('@caffeinejs/kafka:failed')

/**
 * What the wrapped deserializers kept of a record: copies of its bytes when `captured`, and `orderKey`, which orders
 * the records of a partition.
 */
export interface RawRecord {
  captured: boolean
  orderKey?: string
  key?: Buffer | null
  value?: Buffer | null
}

interface RawInput {
  topic?: string
  key?: Buffer | null
  value?: Buffer | null
  metadata?: Record<PropertyKey, unknown>
  [kKey]?: { orderKey?: string; key?: Buffer | null }
  [kFailed]?: boolean
}

type RawDeserializer = (data?: Buffer, headers?: unknown, message?: unknown) => unknown

const copy = (bytes?: Buffer | null): Buffer | null | undefined =>
  bytes === null || bytes === undefined ? bytes : Buffer.from(bytes)

// Wraps a deserializer so a throw becomes a sentinel value instead of crashing the stream. The value of a record whose
// key failed is not deserialized.
function wrap(inner: RawDeserializer | undefined, payloadType: DeserError['payloadType']): RawDeserializer {
  return (data, headers, message) => {
    // The library hands both deserializers the record itself, with the bytes of its key and value.
    const record = message as RawInput
    if (record[kFailed] === true) {
      return undefined
    }
    try {
      return inner === undefined ? data : inner(data, headers, message)
    } catch (error) {
      record[kFailed] = true
      return {
        [kDeserError]: {
          error,
          payloadType,
          rawKey: record.key ?? undefined,
          rawValue: record.value ?? undefined,
        } satisfies DeserError,
      }
    }
  }
}

/**
 * Wraps the deserializers so that a failure travels on the record, the record keeps its bytes when `keepBytes`, and a
 * record of a topic in `sources` is read as one of the topic it maps to.
 */
export function wrapDeserializers(
  deserializers: KafkaDeserializers,
  keepBytes: boolean,
  sources?: ReadonlyMap<string, string>,
): KafkaDeserializers {
  const key = wrap(deserializers.key as RawDeserializer | undefined, 'key')
  const value = wrap(deserializers.value as RawDeserializer | undefined, 'value')

  // Calls `inner` with the record's topic set to its source topic, then restores it: the library reads the topic of the
  // record it builds from its own variable, so only the deserializers see the source.
  const asSource = (inner: RawDeserializer, data?: Buffer, headers?: unknown, input?: unknown): unknown => {
    const raw = input as RawInput | undefined
    const source = raw?.topic === undefined ? undefined : sources?.get(raw.topic)
    if (raw === undefined || source === undefined) {
      return inner(data, headers, input)
    }
    const topic = raw.topic
    raw.topic = source
    try {
      return inner(data, headers, input)
    } finally {
      raw.topic = topic
    }
  }

  // The library calls the key deserializer, then the value one, with the same `input` object.
  const wrappedKey: RawDeserializer = (data, headers, input) => {
    ;(input as RawInput)[kKey] = { orderKey: data?.toString('latin1'), ...(keepBytes ? { key: copy(data) } : {}) }
    return asSource(key, data, headers, input)
  }
  const wrappedValue: RawDeserializer = (data, headers, input) => {
    const bytes = keepBytes ? copy(data) : undefined
    try {
      return asSource(value, data, headers, input)
    } finally {
      const raw = input as RawInput
      ;(raw.metadata ??= {})[kRaw] = { captured: keepBytes, ...raw[kKey], ...(keepBytes ? { value: bytes } : {}) }
    }
  }

  return { ...deserializers, key: wrappedKey as never, value: wrappedValue as never }
}

/** Returns what the wrapped deserializers kept of this record, or `undefined` for a record they did not see. */
export function rawOf(message: KafkaMessage): RawRecord | undefined {
  return (message.metadata as Record<PropertyKey, unknown> | undefined)?.[kRaw] as RawRecord | undefined
}

/** Returns the captured deserialization error if this record's key or value failed to deserialize. */
export function extractDeserError(message: KafkaMessage): DeserError | undefined {
  return readDeserError(message.value) ?? readDeserError(message.key)
}

function readDeserError(candidate: unknown): DeserError | undefined {
  if (candidate !== null && typeof candidate === 'object' && kDeserError in candidate) {
    return (candidate as Record<symbol, DeserError>)[kDeserError]
  }
  return undefined
}
