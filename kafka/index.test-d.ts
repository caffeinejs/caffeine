import type { InferConfig } from '@caffeinejs/application/config'
import { stringSerializer } from '@platformatic/kafka'
import { expectTypeOf } from 'vitest'

import { KafkaConfigSchema } from './_spectypes/index.js'
import * as kafka from './index.js'

/**
 * The package entry offers no way to hand the integration other clients: `Kafka()` takes no options, and the builder
 * is published as a type only, so its constructor cannot be reached. Nothing at run time checks it, so
 * `npm run test:typecheck` is the test.
 */

const clients = {}

// @ts-expect-error — the default instance takes no options argument.
kafka.Kafka(k => k, { clients })

// @ts-expect-error — nor does a named instance.
kafka.Kafka('orders', k => k, { clients })

// @ts-expect-error — the builder is a type only.
void kafka.KafkaBuilder

// The start position is published with the entry, so an application can type the value it configures.
const fallbackMode: kafka.KafkaFallbackMode = 'earliest'
void fallbackMode

// @ts-expect-error — only the start positions `@platformatic/kafka` knows are accepted.
const unknownFallbackMode: kafka.KafkaFallbackMode = 'committed'
void unknownFallbackMode

// The configuration block carries data only: what the instance runs on is set on the builder.
expectTypeOf<keyof kafka.KafkaConfig>().toEqualTypeOf<
  | 'brokers'
  | 'clientId'
  | 'sasl'
  | 'tls'
  | 'producer'
  | 'consumer'
  | 'groupId'
  | 'ackMode'
  | 'fallbackMode'
  | 'drainTimeout'
  | 'retry'
  | 'topicProvisioning'
  | 'deadLetter'
  | 'maxRecoveryFailures'
  | 'concurrency'
  | 'maxBuffered'
>()
expectTypeOf<kafka.KafkaConfig['deadLetter']>().toEqualTypeOf<boolean | undefined>()

// A deserializer sees the headers as bytes: a header sent with a null value is present as `undefined`.
expectTypeOf<Parameters<NonNullable<kafka.KafkaDeserializers['value']>>[1]>().toEqualTypeOf<
  Map<string, Buffer | undefined> | undefined
>()

// A consumed header is bytes, or `undefined` when it was sent with a null value.
expectTypeOf<kafka.KafkaMessage['headers']>().toEqualTypeOf<Map<string, Buffer | undefined>>()

// Header encoding is the package's: a custom serializer cannot replace it and break the retry headers.
// @ts-expect-error — `headerValue` is not a member of the key and value serializers.
const headerSerializer: kafka.KafkaSerializers = { headerValue: stringSerializer }
void headerSerializer

// What a configuration block carries is also what k.tls() takes.
expectTypeOf<kafka.KafkaTLSConfig>().toExtend<kafka.KafkaTLSOptions>()

// Every codec the library writes is selectable, and the schema offers exactly those.
expectTypeOf<kafka.KafkaCompression>().toEqualTypeOf<'none' | 'gzip' | 'snappy' | 'lz4' | 'zstd'>()
type SchemaProducer = NonNullable<InferConfig<typeof KafkaConfigSchema>['producer']>
expectTypeOf<NonNullable<SchemaProducer['compression']>>().toEqualTypeOf<kafka.KafkaCompression>()
