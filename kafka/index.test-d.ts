import { Socket } from 'node:net'

import type { InferConfig } from '@caffeinejs/application/config'
import { Second } from '@caffeinejs/std/duration'
import {
  ConfluentSchemaRegistry,
  type ProduceResult,
  type Producer,
  roundRobinAssigner,
  stringDeserializer,
  stringSerializer,
} from '@platformatic/kafka'
import { expectTypeOf } from 'vitest'

import { KafkaConfigSchema } from './_spectypes/index.js'
import * as kafka from './index.js'

/** The package entry offers no way to hand the integration other clients. */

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

kafka.Kafka(k => k.fallbackMode('duration', 1 * Second))

// @ts-expect-error — the duration mode needs its duration.
kafka.Kafka(k => k.fallbackMode('duration'))

// @ts-expect-error — and no other mode takes one.
kafka.Kafka(k => k.fallbackMode('latest', 1 * Second))

// The configuration block carries data only: what the instance runs on is set on the builder.
expectTypeOf<keyof kafka.KafkaConfig>().toEqualTypeOf<
  | 'brokers'
  | 'clientId'
  | 'sasl'
  | 'tls'
  | 'tlsServerName'
  | 'producer'
  | 'consumer'
  | 'client'
  | 'groupId'
  | 'ackMode'
  | 'fallbackMode'
  | 'fallbackDuration'
  | 'drainTimeout'
  | 'retry'
  | 'topicProvisioning'
  | 'deadLetter'
  | 'maxRecoveryFailures'
  | 'concurrency'
  | 'maxBuffered'
  | 'errorDetail'
  | 'lagInterval'
>()
expectTypeOf<kafka.KafkaConfig['deadLetter']>().toEqualTypeOf<boolean | undefined>()

// A deserializer sees the headers as bytes: a header sent with a null value is present as `undefined`.
expectTypeOf<Parameters<NonNullable<kafka.KafkaDeserializers['value']>>[1]>().toEqualTypeOf<
  Map<string, Buffer | undefined> | undefined
>()

// A consumed header is bytes, or `undefined` when it was sent with a null value.
expectTypeOf<kafka.KafkaMessage['headers']>().toEqualTypeOf<Map<string, Buffer | undefined>>()

// A consumed key is `undefined` when the record had none or its key could not be deserialized.
expectTypeOf<kafka.KafkaMessage['key']>().toEqualTypeOf<string | undefined>()
expectTypeOf<ReturnType<kafka.KafkaMessage['toJSON']>['key']>().toEqualTypeOf<string | undefined>()
expectTypeOf<kafka.KafkaContext['key']>().toEqualTypeOf<string | undefined>()

// Header encoding is the package's: a custom serializer cannot replace it and break the retry headers.
// @ts-expect-error — `headerValue` is not a member of the key and value serializers.
const headerSerializer: kafka.KafkaSerializers = { headerValue: stringSerializer }
void headerSerializer

// A value serializer can be typed: the application names the value it serializes.
kafka.Kafka(k => k.serializers({ value: stringSerializer }))

// A batch can be a readonly array.
expectTypeOf<Parameters<kafka.KafkaProducer['sendBatch']>[0]>().toEqualTypeOf<readonly kafka.KafkaOutboundMessage[]>()

// An outbound record's metadata names the schemas a registry writes the key and the value with.
expectTypeOf<kafka.KafkaOutboundMessage['metadata']>().toEqualTypeOf<
  { schemas?: { key?: number; value?: number } } | undefined
>()

// @ts-expect-error — a misspelled schema key.
const misspelled: kafka.KafkaOutboundMessage = { topic: 'orders', metadata: { schema: { valeu: 42 } } }
void misspelled

// send() takes the rest of the record besides its topic and value, and the settings of the send.
expectTypeOf<keyof kafka.SendOptions>().toEqualTypeOf<
  | 'key'
  | 'partition'
  | 'timestamp'
  | 'headers'
  | 'metadata'
  | 'acks'
  | 'idempotent'
  | 'compression'
  | 'sendTimeout'
  | 'autocreateTopics'
  | 'repeatOnStaleMetadata'
>()

// A send's settings are the producer settings that can differ from one send to the next.
expectTypeOf<keyof kafka.KafkaProduceOptions>().toEqualTypeOf<
  'acks' | 'idempotent' | 'compression' | 'sendTimeout' | 'autocreateTopics' | 'repeatOnStaleMetadata'
>()

// producer() is the library's producer, with the generics the package pins.
expectTypeOf<ReturnType<kafka.KafkaProducer['producer']>>().toEqualTypeOf<
  Producer<string, unknown, string, kafka.KafkaHeaderValue | undefined>
>()

// The narrow producer view and the result type it carried are gone: the library's own types replace them.
// @ts-expect-error — `ProducerClient` is no longer published.
type _ProducerClient = kafka.ProducerClient
// @ts-expect-error — `KafkaSendResult` is no longer published.
type _KafkaSendResult = kafka.KafkaSendResult

// A send resolves the library's own result.
expectTypeOf<ReturnType<kafka.KafkaProducer['send']>>().toEqualTypeOf<Promise<ProduceResult>>()
expectTypeOf<ReturnType<kafka.KafkaProducer['sendMessage']>>().toEqualTypeOf<Promise<ProduceResult>>()
expectTypeOf<ReturnType<kafka.KafkaProducer['sendBatch']>>().toEqualTypeOf<Promise<ProduceResult>>()
expectTypeOf<ReturnType<kafka.KafkaContext['send']>>().toEqualTypeOf<Promise<ProduceResult>>()

// sendMessage() and sendBatch() take the settings of the send as their second argument.
expectTypeOf<Parameters<kafka.KafkaProducer['sendMessage']>[1]>().toEqualTypeOf<kafka.KafkaProduceOptions | undefined>()
expectTypeOf<Parameters<kafka.KafkaProducer['sendBatch']>[1]>().toEqualTypeOf<kafka.KafkaProduceOptions | undefined>()

// A consumed record's headers can be sent on.
expectTypeOf<kafka.KafkaContext['headers']>().toExtend<kafka.SendOptions['headers']>()

// The context's send() takes the record's fields only: its settings are the instance's.
expectTypeOf<Parameters<kafka.KafkaContext['send']>[2]>().toEqualTypeOf<
  Omit<kafka.KafkaOutboundMessage, 'topic' | 'value'> | undefined
>()

// The retry lists take an abstract error class.
abstract class ErrDomain extends Error {}
void ErrDomain

// The registry is the library's own object: the builder takes it as it is made, and no settings for one.
kafka.Kafka(k => k.schemaRegistry(new ConfluentSchemaRegistry({ url: 'http://localhost:8081' })))

// @ts-expect-error — settings are not a registry.
kafka.Kafka(k => k.schemaRegistry({ url: 'http://localhost:8081' }))

// What a configuration block carries is also what k.tls() takes.
expectTypeOf<kafka.KafkaTLSConfig>().toExtend<kafka.KafkaTLSOptions>()

// What a configuration block carries for the clients is also what k.client() takes, which adds what only code can give.
expectTypeOf<kafka.KafkaClientConfig>().toExtend<kafka.KafkaClientOptions>()

// @ts-expect-error — the server name is set with k.tlsServerName().
kafka.Kafka(k => k.tls({ servername: 'x' }))

// @ts-expect-error — a socket factory is code, which a configuration block cannot carry.
kafka.Kafka(k => k.config({ client: { socketFactory: () => new Socket() } }))

// What a configuration block carries for the consumers is also what k.consumer() takes, which adds what only code can
// give.
expectTypeOf<kafka.KafkaConsumerConfig>().toExtend<kafka.KafkaConsumerOptions>()
kafka.Kafka(k => k.consumer({ partitionAssigner: roundRobinAssigner }))

// @ts-expect-error — an assigner is code, which a configuration block cannot carry.
kafka.Kafka(k => k.config({ consumer: { partitionAssigner: roundRobinAssigner } }))

// Every codec the library writes is selectable, and the schema offers exactly those.
expectTypeOf<kafka.KafkaCompression>().toEqualTypeOf<'none' | 'gzip' | 'snappy' | 'lz4' | 'zstd'>()
type SchemaProducer = NonNullable<InferConfig<typeof KafkaConfigSchema>['producer']>
expectTypeOf<NonNullable<SchemaProducer['compression']>>().toEqualTypeOf<kafka.KafkaCompression>()

// What a hook gets is published with the entry.
expectTypeOf<kafka.KafkaFailure['stage']>().toEqualTypeOf<kafka.KafkaFailureStage>()
expectTypeOf<kafka.KafkaFailureStage>().toEqualTypeOf<'retry' | 'recover' | 'forward' | 'dead-letter' | 'recoverer'>()
expectTypeOf<kafka.KafkaErrorDetail>().toEqualTypeOf<'minimal' | 'message' | 'debug'>()
expectTypeOf<kafka.KafkaFailure>().toExtend<kafka.KafkaRecordEvent>()

// @ts-expect-error — the error view the log lines use is the package's own.
// oxlint-disable-next-line import/namespace -- the name is not exported, which is what is tested
void kafka.errorView

// @ts-expect-error — nor is the tag the package puts on its consumers.
// oxlint-disable-next-line import/namespace -- the name is not exported, which is what is tested
void kafka.KafkaClientOwner

// @ts-expect-error — nor is the library's own admin class.
// oxlint-disable-next-line import/namespace -- the name is not exported, which is what is tested
void kafka.Admin

// The admin client is published under the package's own class, and its key injects that class.
expectTypeOf<kafka.IKafkaAdmin>().toEqualTypeOf<kafka.KafkaAdmin>()
expectTypeOf(kafka.IKafkaAdmin).toBeFunction()

// The builder's wrap hands the delivery to a wrapper that runs it at once.
expectTypeOf<Parameters<kafka.KafkaBuilder['wrap']>[0]>().toEqualTypeOf<
  <T>(event: kafka.KafkaRecordEvent, fn: () => T) => T
>()

declare const builder: kafka.KafkaBuilder

// @ts-expect-error — a wrapper cannot await before the delivery.
builder.wrap(async (_event, fn) => fn())

builder.notRetryable(ErrDomain)
builder.retryable(ErrDomain)

// An identifier spells its acronym in capitals; only the configuration keys keep `groupId` and `clientId`.
builder.clientID('svc').groupID('orders')
expectTypeOf<kafka.KafkaContext['groupID']>().toEqualTypeOf<string>()
expectTypeOf<kafka.KafkaListenerOptions['groupID']>().toEqualTypeOf<string | undefined>()

// The health options and the status they drive.
expectTypeOf<keyof kafka.KafkaHealthOptions>().toEqualTypeOf<'disconnectGrace'>()
expectTypeOf<kafka.KafkaContainerStatus>().toEqualTypeOf<
  'idle' | 'starting' | 'running' | 'rebalancing' | 'disconnected' | 'failed' | 'stopped'
>()

// A batch listener hands the method an array of records: `true` is 100, a number is the most it receives.
expectTypeOf<kafka.KafkaListenerOptions['batch']>().toEqualTypeOf<boolean | number | undefined>()
expectTypeOf<keyof kafka.KafkaBatchContext>().toEqualTypeOf<'attempt' | 'ack'>()

// @ts-expect-error — the loop that runs a batch is the package's own.
// oxlint-disable-next-line import/namespace -- the name is not exported, which is what is tested
void kafka.deliverBatch

// The events the container forwards keep the library's names: those of a consumer, and those of the stream it reads.
expectTypeOf<kafka.KafkaConsumerEvent>().toEqualTypeOf<
  | 'consumer:group:join'
  | 'consumer:group:leave'
  | 'consumer:group:rebalance'
  | 'client:broker:connect'
  | 'client:broker:disconnect'
  | 'consumer:lag'
  | 'consumer:heartbeat:stalled'
  | 'consumer:rejoin'
  | 'consumer:group:commit:skipped'
  | 'consumer:group:autocommit:error'
  | 'consumer:lag:error'
  | 'offsetRecovered'
  | 'partitionError'
  | 'fetchError'
  | 'topicDeleted'
>()

// @ts-expect-error — the events carry the library's names.
const shortName: kafka.KafkaConsumerEvent = 'join'
void shortName

// Configuration data is one of the things `k.sasl(...)` takes, and code adds functions to it.
expectTypeOf<kafka.KafkaSASLConfig>().toExtend<kafka.KafkaSASLOptions>()
builder.sasl({ mechanism: 'OAUTHBEARER', token: () => 'token' })
builder.sasl({ mechanism: 'GSSAPI', authenticate: () => undefined })

// @ts-expect-error — GSSAPI has no exchange of the library's own.
builder.sasl({ mechanism: 'GSSAPI' })

// @ts-expect-error — PLAIN needs a password.
builder.sasl({ mechanism: 'PLAIN', username: 'u' })

// @ts-expect-error — OAUTHBEARER needs a token.
builder.sasl({ mechanism: 'OAUTHBEARER' })

// @ts-expect-error — a configuration block carries no function.
builder.config({ sasl: { mechanism: 'OAUTHBEARER', token: () => 'token' } })

// @ts-expect-error — nor an authenticator.
builder.config({ sasl: { mechanism: 'PLAIN', username: 'u', password: 'p', authenticate: () => undefined } })

// A header mapper names the type of the header values it reads; the bytes sent stay in `headerEntries`.
interface Tenant {
  id: string
}
type HeadersOf<T> = Map<string, T | undefined>
expectTypeOf<kafka.KafkaMessage<unknown, Tenant>['headers']>().toEqualTypeOf<HeadersOf<Tenant>>()
expectTypeOf<kafka.KafkaMessage<unknown, Tenant>['headerEntries']>().toEqualTypeOf<
  Array<[string, Buffer | undefined]>
>()
expectTypeOf<kafka.KafkaContext<unknown, Tenant>['headers']>().toEqualTypeOf<HeadersOf<Tenant>>()
expectTypeOf<kafka.KafkaContext<unknown, Tenant>['message']>().toEqualTypeOf<kafka.KafkaMessage<unknown, Tenant>>()

builder.headerMapper({
  read: headers => new Map([...headers].map(([name, bytes]) => [name, bytes?.toString()])),
})
builder.headerMapper<Tenant>({
  write: headers =>
    new Map(
      [...headers].map(([name, value]) => [
        name,
        value === undefined || typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value),
      ]),
    ),
})

// @ts-expect-error — `read` is synchronous, as a deserializer is.
builder.headerMapper({ read: async headers => headers })

// @ts-expect-error — `write` also gets the text and the bytes other sends of the instance give.
builder.headerMapper<Tenant>({ write: (_headers: HeadersOf<Tenant>) => new Map<string, string>() })

// @ts-expect-error — `write` gives what is sent: text or bytes.
builder.headerMapper({ write: () => new Map<string, number>() })

// A producer takes header values of its own type, and of text and bytes when it names none.
declare const tenants: kafka.KafkaProducer<Tenant>
declare const plain: kafka.KafkaProducer
const tenant: Tenant = { id: 't1' }
void tenants.send('orders', 1, { headers: { tenant } })
void tenants.sendMessage({ topic: 'orders', value: 1, headers: new Map([['tenant', tenant]]) })
void tenants.sendBatch([{ topic: 'orders', value: 1, headers: { tenant } }])

// @ts-expect-error — a number is not a `Tenant`.
void tenants.send('orders', 1, { headers: { tenant: 1 } })

// @ts-expect-error — nor is it text or bytes.
void plain.send('orders', 1, { headers: { n: 1 } })

// A custom pick can name the type its mapper reads, and sees bytes when it names none.
kafka.KafkaParams(k => [k.pick((message: kafka.KafkaMessage<unknown, Tenant>) => message.headers.get('tenant')?.id)])
kafka.KafkaParams(k => [k.pick(message => message.headers.get('tenant')?.readInt8(0))])

expectTypeOf<kafka.ErrKafkaDeserialization['part']>().toEqualTypeOf<'key' | 'value' | 'header'>()

// A key is text, or what its schema holds when a record or a producer names that type.
interface OrderKey {
  tenant: string
  id: number
}
type KeyedMessage = kafka.KafkaMessage<unknown, Buffer, OrderKey>
expectTypeOf<KeyedMessage['key']>().toEqualTypeOf<OrderKey | undefined>()
expectTypeOf<ReturnType<KeyedMessage['toJSON']>['key']>().toEqualTypeOf<OrderKey | undefined>()
expectTypeOf<kafka.KafkaContext<unknown, Buffer, OrderKey>['key']>().toEqualTypeOf<OrderKey | undefined>()
expectTypeOf<kafka.KafkaContext<unknown, Buffer, OrderKey>['message']>().toEqualTypeOf<KeyedMessage>()
kafka.KafkaParams(k => [k.pick((message: KeyedMessage) => message.key?.id)])
kafka.KafkaListener({ topics: 'audit', deserializers: { key: stringDeserializer } })

declare const keyed: kafka.KafkaProducer<kafka.KafkaHeaderValue, OrderKey>
const orderKey: OrderKey = { tenant: 'a', id: 42 }
const metadata = { schemas: { key: 7, value: 42 } }
void keyed.send('orders', 1, { key: orderKey, metadata })
void keyed.sendMessage({ topic: 'orders', value: 1, key: orderKey, metadata })
void keyed.sendBatch([{ topic: 'orders', value: 1, key: orderKey, metadata }])
void plain.send('orders', 1, { key: 'o-1', metadata })

// @ts-expect-error — a producer that names no key type sends text.
void plain.send('orders', 1, { key: orderKey, metadata })

// @ts-expect-error — a number is not an `OrderKey`.
void keyed.send('orders', 1, { key: 42 })

// A context sends on the key it was given, or text.
declare const delivery: kafka.KafkaContext<unknown, Buffer, OrderKey>
void delivery.send('orders', 1, { key: delivery.key, metadata })
void delivery.send('orders', 1, { key: 'o-1' })

// @ts-expect-error — a number is neither.
void delivery.send('orders', 1, { key: 42 })

declare const registry: ConfluentSchemaRegistry
builder.schemaRegistry(registry, { keys: true })

// @ts-expect-error — values always go through the registry: only keys have a switch.
builder.schemaRegistry(registry, { values: false })
