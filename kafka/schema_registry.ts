import {
  type BeforeDeserializationHook,
  type BeforeHookPayloadType,
  type BeforeSerializationHook,
  type ConfluentSchemaRegistry,
  trackConsumedPayloadLength,
  trackConsumedSchemaId,
} from '@platformatic/kafka'

import type { KafkaDeserializers, KafkaHeaderValue, KafkaSerializers } from './config.js'
import { ErrKafkaSchemaFetch, ErrKafkaSchemaFormat } from './errors.js'

// What a key or a value in the registry's wire format starts with: a zero byte, then the schema id in 4 bytes.
const MAGIC_BYTE = 0
const PREFIX_LENGTH = 5

// The registry's own code for a schema id it does not hold.
const SCHEMA_NOT_FOUND = 40403

type Part = 'key' | 'value'

/** How an instance writes and reads keys and values through a schema registry, which headers never go through. */
export interface RegistrySerde {
  readonly serializer: NonNullable<KafkaSerializers['value']>
  readonly deserializer: NonNullable<KafkaDeserializers['value']>
  /** Writes a key with the schema its record names, and any other with the instance's own key serializer. */
  readonly keySerializer: NonNullable<KafkaSerializers['key']>
  /** Unset when the instance does not read keys with their schema. */
  readonly keyDeserializer?: NonNullable<KafkaDeserializers['key']>
  /** Fetches the schemas a record is sent with, when the registry object does not hold them yet. */
  readonly beforeSerialization: BeforeSerializationHook<string, unknown, string, KafkaHeaderValue | undefined>
  /** The hook that fetches the schemas of what `deserializers` reads with the registry; none when that is nothing. */
  beforeDeserialization(deserializers: KafkaDeserializers): BeforeDeserializationHook | undefined
}

export function registrySerde(
  registry: ConfluentSchemaRegistry<any, any, any, any>,
  ownKeySerializer: NonNullable<KafkaSerializers['key']>,
  keys: boolean,
): RegistrySerde {
  const encoders = registry.getSerializers()
  const decoders = registry.getDeserializers()
  const fetchToSend = registry.getBeforeSerializationHook()

  // Whether a schema is Avro `bytes` with nothing around it. Confluent's serializers write such a key or value as it
  // is, where the library puts its length first, as Avro does for `bytes` inside another type.
  const isAvroBytes = (schemaID: number | undefined): boolean => {
    const schema = schemaID === undefined ? undefined : registry.get(schemaID)
    return schema?.type === 'avro' && (schema.schema as { typeName?: unknown }).typeName === 'bytes'
  }

  const write =
    (part: Part): NonNullable<KafkaSerializers['value']> =>
    (data, headers, message) => {
      // The library writes a missing key or value as an empty one, and hands `null` to the encoder: both are none here.
      if (data === null || data === undefined) {
        return undefined
      }
      const encoded = encoders[part](data, headers, message)
      // The library refused anything but a `Buffer` for this schema.
      return encoded !== undefined && message !== undefined && isAvroBytes(registry.getSchemaId(message, part))
        ? Buffer.concat([encoded.subarray(0, PREFIX_LENGTH), data as Buffer])
        : encoded
    }

  const read =
    (part: Part, decode: typeof decoders.value): NonNullable<KafkaDeserializers['value']> =>
    (data, headers, message) => {
      if (data === undefined) {
        return undefined
      }
      if (!isWireFormat(data)) {
        throw new ErrKafkaSchemaFormat(part)
      }
      const schemaID = data.readInt32BE(1)
      if (isAvroBytes(schemaID)) {
        trackConsumedSchemaId(message, part, schemaID)
        trackConsumedPayloadLength(message, part, data)
        // A copy, as the library gives: a view would keep the whole fetched buffer alive.
        return Buffer.from(data.subarray(PREFIX_LENGTH))
      }
      return decode(data, headers, message)
    }

  // The library reads the bytes of a key as text: its deserializer asks `getSchemaId`, which answers for a value alone.
  // For the length of this call it answers for this key too.
  const decodeKey: typeof decoders.key = (data, headers, message) => {
    const schemaID = data!.readInt32BE(1)
    // No registry gives id 0, which the library takes for no schema.
    if (schemaID === 0) {
      throw new ErrKafkaSchemaFormat('key')
    }
    const own = Object.getOwnPropertyDescriptor(registry, 'getSchemaId')
    const answer = registry.getSchemaId.bind(registry)
    registry.getSchemaId = (asked, type) => (asked === data ? schemaID : answer(asked, type))
    try {
      return decoders.key(data, headers, message)
    } finally {
      // The object is the application's: it gets back what it had, which is the method of its class unless it set one.
      if (own === undefined) {
        Reflect.deleteProperty(registry, 'getSchemaId')
      } else {
        Object.defineProperty(registry, 'getSchemaId', own)
      }
    }
  }

  const writeKey = write('key')
  const deserializer = read('value', decoders.value)
  const keyDeserializer = keys ? (read('key', decodeKey) as NonNullable<KafkaDeserializers['key']>) : undefined

  return {
    serializer: write('value'),
    deserializer,
    keySerializer: (key, headers, message) =>
      message !== undefined && registry.getSchemaId(message, 'key')
        ? writeKey(key, headers, message)
        : ownKeySerializer(key, headers, message),
    keyDeserializer,

    // Neither this hook nor the one below may return a promise: the library would then call back a second time once it
    // settles.
    beforeSerialization: (payload, type, message, callback) => {
      if ((type !== 'key' && type !== 'value') || payload === null || payload === undefined) {
        callback(null)
        return
      }
      void fetchToSend(payload, type, message, error => {
        // The library fetches nothing for a record without a schema id, so a failure always has one.
        callback(error ? new ErrKafkaSchemaFetch(registry.getSchemaId(message, type)!, { cause: error }) : null)
      })
    },

    beforeDeserialization: deserializers => {
      const reads: Partial<Record<BeforeHookPayloadType, boolean>> = {
        key: keys && deserializers.key === keyDeserializer,
        value: deserializers.value === deserializer,
      }
      if (!reads.key && !reads.value) {
        return undefined
      }
      return (payload, type, message, callback) => {
        if (!reads[type] || payload === null || !isWireFormat(payload)) {
          callback(null)
          return
        }
        const schemaID = payload.readInt32BE(1)
        // Id 0 is no schema: nothing is fetched, and the deserializer then fails the record.
        if (schemaID === 0 || registry.get(schemaID) !== undefined) {
          callback(null)
          return
        }
        trackConsumedSchemaId(message, type, schemaID)
        void registry.fetchSchema(schemaID, error => {
          // An unknown schema is this record's failure: its deserializer then throws. Any other failure says nothing
          // about the record, so it fails the stream. The library gives no error for a schema type it does not know.
          const unread = error ? !isUnknownSchema(error) : registry.get(schemaID) === undefined
          callback(unread ? new ErrKafkaSchemaFetch(schemaID, { cause: error ?? undefined }) : null)
        })
      }
    },
  }
}

function isWireFormat(data: Buffer): boolean {
  return data.length >= PREFIX_LENGTH && data[0] === MAGIC_BYTE
}

// Whether the registry itself answered that it does not hold the schema: not a proxy's 404, nor another refusal. The
// library gives the status in the message only, the body in `response`, and after retries one error per attempt.
function isUnknownSchema(error: Error): boolean {
  const attempts = (error as { errors?: unknown }).errors
  const last = (Array.isArray(attempts) ? attempts.at(-1) : error) as { message?: unknown; response?: unknown }
  if (!String(last?.message).includes('[HTTP 404]') || typeof last.response !== 'string') {
    return false
  }
  try {
    return (JSON.parse(last.response) as { error_code?: unknown } | null)?.error_code === SCHEMA_NOT_FOUND
  } catch {
    return false
  }
}
