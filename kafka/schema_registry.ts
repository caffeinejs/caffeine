import {
  type BeforeDeserializationHook,
  type BeforeSerializationHook,
  type ConfluentSchemaRegistry,
  trackConsumedPayloadLength,
  trackConsumedSchemaId,
} from '@platformatic/kafka'

import type { KafkaDeserializers, KafkaHeaderValue, KafkaSerializers } from './config.js'
import { ErrKafkaSchemaFetch, ErrKafkaSchemaFormat } from './errors.js'

// What a value in the registry's wire format starts with: a zero byte, then the schema id in 4 bytes.
const MAGIC_BYTE = 0
const PREFIX_LENGTH = 5

// The registry's own code for a schema id it does not hold.
const SCHEMA_NOT_FOUND = 40403

/** How an instance reads and writes values through a schema registry, which keys and headers never go through. */
export interface RegistrySerde {
  readonly serializer: NonNullable<KafkaSerializers['value']>
  readonly deserializer: NonNullable<KafkaDeserializers['value']>
  /** Fetches the schema a record is sent with, when the registry object does not hold it yet. */
  readonly beforeSerialization: BeforeSerializationHook<string, unknown, string, KafkaHeaderValue | undefined>
  /** Fetches the schema a consumed value names, when the registry object does not hold it yet. */
  readonly beforeDeserialization: BeforeDeserializationHook
}

export function registrySerde(registry: ConfluentSchemaRegistry<any, any, any, any>): RegistrySerde {
  const encode = registry.getSerializers().value
  const decode = registry.getDeserializers().value
  const fetchToSend = registry.getBeforeSerializationHook()
  const fetchToRead = registry.getBeforeDeserializationHook()

  // Whether a schema is Avro `bytes` with nothing around it. Confluent's serializers write such a value as it is, where
  // the library puts its length first, as Avro does for `bytes` inside another type.
  const isAvroBytes = (schemaID: number | undefined): boolean => {
    const schema = schemaID === undefined ? undefined : registry.get(schemaID)
    return schema?.type === 'avro' && (schema.schema as { typeName?: unknown }).typeName === 'bytes'
  }

  return {
    // The library writes a missing value as an empty one, and hands `null` to the encoder: both are a tombstone here.
    serializer: (data, headers, message) => {
      if (data === null || data === undefined) {
        return undefined
      }
      const encoded = encode(data, headers, message)
      // The library refused anything but a `Buffer` for this schema.
      return encoded !== undefined && message !== undefined && isAvroBytes(registry.getSchemaId(message, 'value'))
        ? Buffer.concat([encoded.subarray(0, PREFIX_LENGTH), data as Buffer])
        : encoded
    },

    deserializer: (data, headers, message) => {
      if (data === undefined) {
        return undefined
      }
      if (!isWireFormat(data)) {
        throw new ErrKafkaSchemaFormat()
      }
      const schemaID = data.readInt32BE(1)
      if (isAvroBytes(schemaID)) {
        trackConsumedSchemaId(message, 'value', schemaID)
        trackConsumedPayloadLength(message, 'value', data)
        // A copy, as the library gives: a view would keep the whole fetched buffer alive.
        return Buffer.from(data.subarray(PREFIX_LENGTH))
      }
      return decode(data, headers, message)
    },

    // Neither hook may return a promise: the library would then call back a second time once it settles.
    beforeSerialization: (payload, type, message, callback) => {
      if (type !== 'value' || payload === null || payload === undefined) {
        callback(null)
        return
      }
      void fetchToSend(payload, type, message, error => {
        // The library fetches nothing for a record without a schema id, so a failure always has one.
        callback(error ? new ErrKafkaSchemaFetch(registry.getSchemaId(message, type)!, { cause: error }) : null)
      })
    },

    beforeDeserialization: (payload, type, message, callback) => {
      if (type !== 'value' || payload === null || !isWireFormat(payload)) {
        callback(null)
        return
      }
      const schemaID = payload.readInt32BE(1)
      // The library takes id 0 for no schema: it fetches nothing, and the deserializer then fails the record.
      if (schemaID === 0 || registry.get(schemaID) !== undefined) {
        callback(null)
        return
      }
      void fetchToRead(payload, type, message, error => {
        // An unknown schema is this record's failure: its deserializer then throws. Any other failure says nothing about
        // the record, so it fails the stream. The library gives no error for a schema type it does not know.
        const unread = error ? !isUnknownSchema(error) : registry.get(schemaID) === undefined
        callback(unread ? new ErrKafkaSchemaFetch(schemaID, { cause: error ?? undefined }) : null)
      })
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
