import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import {
  deadLetterRecoverer,
  ErrKafkaDeserialization,
  ErrKafkaSchemaFetch,
  ErrKafkaSchemaFormat,
  ErrKafkaSend,
  Kafka,
  type KafkaBuilder,
  type KafkaContext,
  KafkaHandler,
  type KafkaHeaderValue,
  KafkaListener,
  KafkaListenerContainer,
  type KafkaMessage,
  KafkaParams,
  type KafkaRecoverer,
  KafkaProducer,
  type KafkaOutboundMessage,
} from '@caffeinejs/kafka'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import {
  ConfluentSchemaRegistry,
  Consumer,
  type Message,
  MessagesStreamModes,
  Producer,
  stringDeserializer,
  stringSerializer,
} from '@platformatic/kafka'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

import {
  committedOffset,
  createTopics,
  deleteTopics,
  KAFKA_BROKER,
  latestOffset,
  produceRaw,
  reachable,
  readRecords,
} from './internal/kafka/index.js'
import {
  archiveDocuments,
  deleteSubjects,
  javaConsume,
  javaProduce,
  registerSchema,
  registryReachable,
  SCHEMA_REGISTRY_URL,
  type SchemaFormat,
} from './internal/schemaregistry/index.js'
import { required } from './internal/strict.js'
import { startProxy } from './internal/tcp_proxy.js'
import { startUpstream } from './internal/upstream.js'

// Unique per run, so a rerun never meets what a previous one left behind; every topic and subject carries it.
const RUN = randomUUID()
const topic = (name: string): string => `caffeine-e2e-sr-${name}-${RUN}`

const ORDERS_PIPELINE = topic('orders')
const TOMBSTONE = topic('tombstone')
const FAILED_SEND = topic('failed-send')
const EVOLUTION = topic('evolution')
const OUTAGE = topic('outage')
const SHUTDOWN = topic('shutdown')
const PLAIN_READS = topic('plain-reads')
const PLAIN_WRITES = topic('plain-writes')
const REGISTRY_OPTION = topic('registry-option')
const DOCUMENTS = topic('documents')
const RECEIPTS = topic('receipts')
const INVOICES_OUT = topic('invoices-out')
const INVOICES_IN = topic('invoices-in')
const STREAM_REGISTRY = topic('stream-registry')

const FORMATS: SchemaFormat[] = ['avro', 'protobuf', 'json-schema']
const roundtripTopic = (format: SchemaFormat): string => topic(`roundtrip-${format}`)
const javaReadTopic = (format: SchemaFormat): string => topic(`java-reads-${format}`)
const javaWriteTopic = (format: SchemaFormat): string => topic(`java-writes-${format}`)

const PROTOBUF_TYPE = 'caffeine.e2e.OrderPlaced'
const ORDER_AVRO = JSON.stringify({
  type: 'record',
  name: 'OrderPlaced',
  fields: [
    { name: 'id', type: 'string' },
    { name: 'amount', type: 'int' },
  ],
})
// The message Java's tool writes by default is the first one, so the second one's message index matters to a reader.
const ORDER_SECOND = `syntax = "proto3"; package caffeine.e2e; message Envelope { string note = 1; } message OrderPlaced { string id = 1; int32 amount = 2; }`
const ORDER_FIRST = `syntax = "proto3"; package caffeine.e2e; message OrderPlaced { string id = 1; int32 amount = 2; }`
const ORDER_JSON = JSON.stringify({
  type: 'object',
  properties: { id: { type: 'string' }, amount: { type: 'integer' } },
  required: ['id', 'amount'],
  additionalProperties: false,
})
// Written by us, and read by us and by Java.
const SCHEMAS_WRITTEN: Record<SchemaFormat, { schema: string; type?: 'PROTOBUF' | 'JSON' }> = {
  avro: { schema: ORDER_AVRO },
  protobuf: { schema: ORDER_SECOND, type: 'PROTOBUF' },
  'json-schema': { schema: ORDER_JSON, type: 'JSON' },
}
// Written by Java's tool, and read by us.
const SCHEMAS_JAVA: Record<SchemaFormat, string> = {
  avro: ORDER_AVRO,
  protobuf: ORDER_FIRST,
  'json-schema': ORDER_JSON,
}

// Two versions of one JSON schema with one `$id`: by default the second does not compile.
const EVOLUTION_V1 = JSON.stringify({
  $id: 'https://caffeine.test/order.json',
  type: 'object',
  properties: { id: { type: 'string' }, amount: { type: 'integer' } },
  required: ['id', 'amount'],
})
const EVOLUTION_V2 = JSON.stringify({
  $id: 'https://caffeine.test/order.json',
  type: 'object',
  properties: { id: { type: 'string' }, amount: { type: 'integer' }, currency: { type: 'string' } },
  required: ['id', 'amount', 'currency'],
})

const SHIPPED_AVRO = JSON.stringify({
  type: 'record',
  name: 'OrderShipped',
  fields: [
    { name: 'id', type: 'string' },
    { name: 'carrier', type: 'string' },
  ],
})

// The Avro types a Java application uses in one record: optional fields, an enum, an array of records, a map, a `long`,
// a default, and `bytes` inside the record, which keep their length there.
const INVOICE_AVRO = JSON.stringify({
  type: 'record',
  name: 'Invoice',
  namespace: 'caffeine.e2e',
  fields: [
    { name: 'id', type: 'string' },
    { name: 'issuedAt', type: { type: 'long', logicalType: 'timestamp-millis' } },
    { name: 'status', type: { type: 'enum', name: 'Status', symbols: ['OPEN', 'PAID'] } },
    { name: 'note', type: ['null', 'string'], default: null },
    { name: 'paidBy', type: ['null', 'string'], default: null },
    {
      name: 'lines',
      type: {
        type: 'array',
        items: {
          type: 'record',
          name: 'Line',
          fields: [
            { name: 'sku', type: 'string' },
            { name: 'quantity', type: 'int' },
          ],
        },
      },
    },
    { name: 'labels', type: { type: 'map', values: 'string' } },
    { name: 'signature', type: 'bytes' },
    { name: 'currency', type: 'string', default: 'EUR' },
  ],
})

// What a key can be. Java's tools write the first message of a Protobuf file, so the key's is the first one here.
interface KeyCase {
  readonly name: string
  readonly format: SchemaFormat
  readonly schema: string
  readonly type?: 'PROTOBUF' | 'JSON'
  readonly key: unknown
  /** The key as Java's tools take it, where that differs. */
  readonly asJava?: unknown
}

const PROTOBUF_KEY_TYPE = 'caffeine.e2e.OrderKey'
const ORDER_KEY = { tenant: 'acme', id: 42 }
const KEY_CASES: KeyCase[] = [
  {
    name: 'avro-record',
    format: 'avro',
    schema: JSON.stringify({
      type: 'record',
      name: 'OrderKey',
      fields: [
        { name: 'tenant', type: 'string' },
        { name: 'id', type: 'long' },
      ],
    }),
    key: ORDER_KEY,
  },
  { name: 'avro-string', format: 'avro', schema: '"string"', key: 'o-1' },
  // Avro's JSON form of bytes is Latin-1 text.
  { name: 'avro-bytes', format: 'avro', schema: '"bytes"', key: Buffer.from([4, 0x68, 0x69]), asJava: '\u0004hi' },
  {
    name: 'protobuf',
    format: 'protobuf',
    type: 'PROTOBUF',
    schema: 'syntax = "proto3"; package caffeine.e2e; message OrderKey { string tenant = 1; int32 id = 2; }',
    key: ORDER_KEY,
  },
  {
    name: 'json',
    format: 'json-schema',
    type: 'JSON',
    schema: JSON.stringify({
      type: 'object',
      properties: { tenant: { type: 'string' }, id: { type: 'integer' } },
      required: ['tenant', 'id'],
      additionalProperties: false,
    }),
    key: ORDER_KEY,
  },
]
const keyTopic = (name: string, writer: 'caffeine' | 'java'): string => topic(`key-${name}-${writer}`)

// The order pipeline: v2 adds a field with a default, so a reader of either version reads the other's records.
const PIPELINE_V1 = ORDER_AVRO
const PIPELINE_V2 = JSON.stringify({
  type: 'record',
  name: 'OrderPlaced',
  fields: [
    { name: 'id', type: 'string' },
    { name: 'amount', type: 'int' },
    { name: 'currency', type: 'string', default: 'EUR' },
  ],
})
const UNREGISTERED_ID = 2_000_000_000

// What a handler saw of one delivery.
interface Seen {
  readonly topic: string
  readonly key: string | undefined
  readonly value: unknown
  readonly headers: Map<string, Buffer | undefined>
  readonly schemaID: number | undefined
  readonly attempt: number
  readonly failed: boolean
}

function seen(ctx: KafkaContext, failed = false): Seen {
  const metadata = ctx.message.metadata as { schemas?: { value?: number } } | undefined
  return {
    topic: ctx.sourceTopic,
    key: ctx.key,
    value: ctx.value,
    headers: ctx.headers,
    schemaID: metadata?.schemas?.value,
    attempt: ctx.attempt,
    failed,
  }
}

/** What each handler instance saw, in order: two applications of one group are told apart by their handler. */
class Recorder {
  readonly #seen = new Map<object, Seen[]>()
  #waits: Array<() => boolean> = []

  record(handler: object, entry: Seen): void {
    this.#seen.set(handler, [...(this.#seen.get(handler) ?? []), entry])
    this.#waits = this.#waits.filter(wait => !wait())
  }

  /** Resolves with what `handler` saw once `ready` accepts it. */
  until(handler: object, ready: (all: readonly Seen[]) => boolean): Promise<readonly Seen[]> {
    const { promise, resolve } = Promise.withResolvers<readonly Seen[]>()
    const check = (): boolean => {
      const all = this.#seen.get(handler) ?? []
      if (!ready(all)) {
        return false
      }
      resolve(all)
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }
}

const recorder = new Recorder()

class ErrDeclined extends Error {
  override readonly name = 'ErrDeclined'
}

class ErrFlaky extends Error {
  override readonly name = 'ErrFlaky'
}

// Reads every topic the suite checks through one application of one group.
@KafkaHandler()
@Profile('kafka-sr-suite')
class SuiteConsumer {
  @KafkaListener({
    topics: [
      ...FORMATS.map(roundtripTopic),
      ...FORMATS.map(javaWriteTopic),
      TOMBSTONE,
      EVOLUTION,
      PLAIN_WRITES,
      REGISTRY_OPTION,
      RECEIPTS,
      INVOICES_IN,
    ],
  })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): void {
    recorder.record(this, seen(ctx))
  }
}

@KafkaHandler()
@Profile('kafka-sr-outage')
class OutageConsumer {
  @KafkaListener({ topics: OUTAGE })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): void {
    recorder.record(this, seen(ctx))
  }
}

@KafkaHandler()
@Profile('kafka-sr-shutdown')
class ShutdownConsumer {
  @KafkaListener({ topics: SHUTDOWN })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): void {
    recorder.record(this, seen(ctx))
  }
}

@KafkaHandler()
@Profile('kafka-sr-keys')
class KeysConsumer {
  @KafkaListener({ topics: KEY_CASES.map(({ name }) => keyTopic(name, 'java')) })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): void {
    recorder.record(this, seen(ctx))
  }
}

// Keeps a ledger of orders: `flaky` fails its first attempt, `declined` every one.
@KafkaHandler()
@Profile('kafka-sr-payments')
class PaymentsConsumer {
  @KafkaListener({ topics: ORDERS_PIPELINE })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): void {
    const order = ctx.value as { id: string }
    if (order.id === 'declined') {
      recorder.record(this, seen(ctx, true))
      throw new ErrDeclined('never accepted')
    }
    if (order.id === 'flaky' && ctx.attempt === 1) {
      recorder.record(this, seen(ctx, true))
      throw new ErrFlaky('accepted on the second attempt')
    }
    recorder.record(this, seen(ctx))
  }
}

interface Order {
  id: string
  amount: number
  currency?: string
}

// A registry object for a Caffeine instance: Protobuf names its message, and a JSON schema may repeat its `$id`.
function newRegistry(url = SCHEMA_REGISTRY_URL, options: { retries?: number; timeout?: number } = {}) {
  return new ConfluentSchemaRegistry({
    url,
    protobufTypeMapper: (_id, part) => (part === 'key' ? PROTOBUF_KEY_TYPE : PROTOBUF_TYPE),
    jsonAjvOptions: { addUsedSchema: false },
    ...options,
  })
}

// A plain `@platformatic/kafka` registry, as an application with no Caffeine in it would build it.
function plainRegistry(): ConfluentSchemaRegistry<string, unknown, string, string> {
  return new ConfluentSchemaRegistry<string, unknown, string, string>({
    url: SCHEMA_REGISTRY_URL,
    protobufTypeMapper: () => PROTOBUF_TYPE,
  })
}

const up = required('kafka', await reachable(KAFKA_BROKER))
const registryUp = required('schema registry', await registryReachable())
// The Java tools run in the compose registry container, which a custom broker or registry does not share.
const NO_JAVA = process.env.KAFKA_BROKER !== undefined || process.env.SCHEMA_REGISTRY_URL !== undefined

describe.skipIf(!up || !registryUp)('kafka schema registry', () => {
  const app = createApplication({ profiles: ['kafka-sr-suite'] }).install(
    Kafka(k =>
      k
        .brokers(KAFKA_BROKER)
        .clientID('caffeine-e2e-sr')
        .groupID(`caffeine-e2e-sr-${RUN}`)
        .schemaRegistry(newRegistry()),
    ),
  )
  const kafkaProducer = (): KafkaProducer => app.container.get<KafkaProducer>(KafkaProducer)
  const suite = (): SuiteConsumer => app.container.get(SuiteConsumer)

  beforeAll(async () => {
    await createTopics(
      [
        ...FORMATS.flatMap(format => [roundtripTopic(format), javaReadTopic(format), javaWriteTopic(format)]),
        TOMBSTONE,
        FAILED_SEND,
        EVOLUTION,
        OUTAGE,
        SHUTDOWN,
        PLAIN_READS,
        PLAIN_WRITES,
        REGISTRY_OPTION,
        DOCUMENTS,
        RECEIPTS,
        INVOICES_OUT,
        INVOICES_IN,
        STREAM_REGISTRY,
      ],
      1,
    )
    await createTopics([ORDERS_PIPELINE], 3)
    // Enough partitions for a key that is not placed as Java places it to show.
    await createTopics(
      KEY_CASES.flatMap(({ name }) => [keyTopic(name, 'caffeine'), keyTopic(name, 'java')]),
      12,
    )
    await app.run()
  })

  afterAll(async () => {
    try {
      await app.close()
    } finally {
      await deleteTopics(RUN)
      await deleteSubjects(RUN)
    }
  })

  // What the suite's handler saw on `from`, once it saw `count` records there.
  async function arrived(from: string, count: number): Promise<Seen[]> {
    const onTopic = (all: readonly Seen[]): Seen[] => all.filter(entry => entry.topic === from)
    return onTopic(await recorder.until(suite(), all => onTopic(all).length >= count))
  }

  // An application in its own group, closed when the test finishes.
  async function startApp(
    { onTestFinished }: TestContext,
    profile: string,
    group: string,
    configure: (k: KafkaBuilder) => KafkaBuilder,
  ) {
    const started = createApplication({ profiles: [profile] }).install(
      Kafka(k => configure(k.brokers(KAFKA_BROKER).clientID('caffeine-e2e-sr').groupID(group))),
    )
    onTestFinished(() => started.close())
    await started.run()
    return started
  }

  // A producer of the library with a registry of its own, connected to the registry directly. It writes the key as
  // text and the value with the schema a record names.
  function directProducer({ onTestFinished }: TestContext) {
    const registry = plainRegistry()
    const producer = new Producer<string, unknown, string, string>({
      clientId: 'caffeine-e2e-sr-direct',
      bootstrapBrokers: [KAFKA_BROKER],
      serializers: {
        key: stringSerializer,
        value: registry.getSerializers().value,
        headerKey: stringSerializer,
        headerValue: stringSerializer,
      },
      beforeSerialization: registry.getBeforeSerializationHook(),
    })
    onTestFinished(() => producer.close())
    return (
      to: string,
      key: string,
      value: unknown,
      schemaID: number,
      headers?: Record<string, string>,
    ): Promise<unknown> =>
      producer.send({ messages: [{ topic: to, key, value, headers, metadata: { schemas: { value: schemaID } } }] })
  }

  // Reads the first `count` records of `from` with a plain consumer of the library: string keys and header values, and
  // the registry's value serde and hook. The consumer closes when the test finishes.
  async function plainRead(
    from: string,
    count: number,
    { onTestFinished, signal }: TestContext,
  ): Promise<Message<string, unknown, string, string>[]> {
    signal.throwIfAborted()
    const registry = plainRegistry()
    const consumer = new Consumer<string, unknown, string, string>({
      groupId: `caffeine-e2e-sr-plain-${randomUUID()}`,
      clientId: 'caffeine-e2e-sr-plain',
      bootstrapBrokers: [KAFKA_BROKER],
      deserializers: {
        key: stringDeserializer,
        value: registry.getDeserializers().value,
        headerKey: stringDeserializer,
        headerValue: stringDeserializer,
      },
      beforeDeserialization: registry.getBeforeDeserializationHook(),
    })
    onTestFinished(() => consumer.close(true))

    const records: Message<string, unknown, string, string>[] = []
    const stream = await consumer.consume({ topics: [from], mode: MessagesStreamModes.EARLIEST, autocommit: false })
    for await (const message of stream) {
      records.push(message)
      if (records.length === count) {
        break
      }
    }
    return records
  }

  describe('values', () => {
    it.for(FORMATS)(
      'round-trips %s values with their key and a binary header, in the registry wire format',
      async (format, context) => {
        const to = roundtripTopic(format)
        const written = SCHEMAS_WRITTEN[format]
        const id = await registerSchema(`${to}-value`, written.schema, written.type)

        await kafkaProducer().sendMessage({
          topic: to,
          key: 'o-1',
          value: { id: 'o-1', amount: 5 },
          headers: { 'x-bin': Buffer.from([1, 2]) },
          metadata: { schemas: { value: id } },
        })
        const [record] = await arrived(to, 1)
        const [stored] = await readRecords(to, 1, context)

        expect(record?.key).toBe('o-1')
        expect(record?.value).toEqual({ id: 'o-1', amount: 5 })
        expect(record?.headers.get('x-bin')?.toString('hex')).toBe('0102')
        expect(record?.schemaID).toBe(id)
        const prefix = Buffer.alloc(5)
        prefix.writeInt32BE(id, 1)
        expect(stored?.value.subarray(0, 5).toString('hex')).toBe(prefix.toString('hex'))
      },
    )

    it('asStream writes a value with the schema its metadata names, in the registry wire format', async context => {
      const id = await registerSchema(`${STREAM_REGISTRY}-value`, ORDER_AVRO)
      const stream = kafkaProducer().asStream({ batchSize: 2 })

      stream.write({
        topic: STREAM_REGISTRY,
        key: 'o-1',
        value: { id: 'o-1', amount: 5 },
        metadata: { schemas: { value: id } },
      })
      await stream.close()
      const [stored] = await readRecords(STREAM_REGISTRY, 1, context)

      const prefix = Buffer.alloc(5)
      prefix.writeInt32BE(id, 1)
      expect(stored?.value.subarray(0, 5).toString('hex')).toBe(prefix.toString('hex'))
    })

    it('reads a tombstone as undefined, as a plain consumer reads it', async context => {
      await kafkaProducer().sendMessage({ topic: TOMBSTONE, key: 'o-1', value: null })
      const [record] = await arrived(TOMBSTONE, 1)
      const [stored] = await readRecords(TOMBSTONE, 1, context)

      expect(record?.key).toBe('o-1')
      expect(record?.value).toBeUndefined()
      expect(stored?.value).toBeUndefined()
    })

    it('writes nothing when a send or one record of a batch names an unknown schema, or a value does not fit its schema', async () => {
      const id = await registerSchema(`${FAILED_SEND}-value`, ORDER_AVRO)

      const unknown = await kafkaProducer()
        .sendMessage({
          topic: FAILED_SEND,
          key: 'o-1',
          value: { id: 'o-1', amount: 5 },
          metadata: { schemas: { value: UNREGISTERED_ID } },
        })
        .catch((error: unknown) => error)
      const misfit = await kafkaProducer()
        .sendMessage({
          topic: FAILED_SEND,
          key: 'o-2',
          value: { id: 7, amount: 'five' },
          metadata: { schemas: { value: id } },
        })
        .catch((error: unknown) => error)

      const batch = await kafkaProducer()
        .sendBatch(
          [id, UNREGISTERED_ID, id].map((schemaID, index) => ({
            topic: FAILED_SEND,
            key: `b-${index}`,
            value: { id: `b-${index}`, amount: index },
            metadata: { schemas: { value: schemaID } },
          })),
        )
        .catch((error: unknown) => error)

      expect(unknown).toBeInstanceOf(ErrKafkaSend)
      expect(batch).toBeInstanceOf(ErrKafkaSend)
      expect((batch as ErrKafkaSend).cause).toMatchObject({ schemaID: UNREGISTERED_ID })
      expect((unknown as ErrKafkaSend).cause).toBeInstanceOf(ErrKafkaSchemaFetch)
      expect(((unknown as ErrKafkaSend).cause as ErrKafkaSchemaFetch).schemaID).toBe(UNREGISTERED_ID)
      expect(misfit).toBeInstanceOf(ErrKafkaSend)
      expect(await latestOffset(FAILED_SEND)).toBe(0n)
    })

    it('reads two versions of a JSON schema that share one $id', async () => {
      const v1 = await registerSchema(`${EVOLUTION}-v1`, EVOLUTION_V1, 'JSON')
      const v2 = await registerSchema(`${EVOLUTION}-v2`, EVOLUTION_V2, 'JSON')

      await kafkaProducer().sendBatch([
        { topic: EVOLUTION, key: 'o-1', value: { id: 'o-1', amount: 5 }, metadata: { schemas: { value: v1 } } },
        {
          topic: EVOLUTION,
          key: 'o-2',
          value: { id: 'o-2', amount: 6, currency: 'EUR' },
          metadata: { schemas: { value: v2 } },
        },
      ])
      const records = await arrived(EVOLUTION, 2)

      expect(v2).not.toBe(v1)
      expect(records.map(record => [record.value, record.schemaID])).toEqual([
        [{ id: 'o-1', amount: 5 }, v1],
        [{ id: 'o-2', amount: 6, currency: 'EUR' }, v2],
      ])
    })
  })

  describe('keys and headers with a client that has no Caffeine in it', () => {
    const order = { id: 'o-1', amount: 5 }

    it(
      'reads what a plain client writes and is read by it, with the same key, header and value',
      { timeout: 120_000 },
      async context => {
        const id = await registerSchema(`${PLAIN_WRITES}-value`, ORDER_AVRO)
        await registerSchema(`${PLAIN_READS}-value`, ORDER_AVRO)

        await kafkaProducer().sendMessage({
          topic: PLAIN_READS,
          key: 'o-1',
          value: order,
          headers: { 'x-text': 't1' },
          metadata: { schemas: { value: id } },
        })
        const [read] = await plainRead(PLAIN_READS, 1, context)

        await directProducer(context)(PLAIN_WRITES, 'o-1', order, id, { 'x-text': 't1' })
        const [record] = await arrived(PLAIN_WRITES, 1)

        expect(read?.key).toBe('o-1')
        expect(read?.headers.get('x-text')).toBe('t1')
        expect(read?.value).toEqual(order)
        expect(record?.key).toBe('o-1')
        expect(record?.headers.get('x-text')?.toString()).toBe('t1')
        expect(record?.value).toEqual(order)
      },
    )

    it(
      'reads the JSON header values a plain producer with the registry option writes',
      { timeout: 120_000 },
      async context => {
        const id = await registerSchema(`${REGISTRY_OPTION}-value`, ORDER_AVRO)
        const registry = plainRegistry()
        const producer = new Producer<string, unknown, string, string>({
          clientId: 'caffeine-e2e-sr-option',
          bootstrapBrokers: [KAFKA_BROKER],
          registry,
        })
        context.onTestFinished(() => producer.close())

        await producer.send({
          messages: [
            {
              topic: REGISTRY_OPTION,
              key: 'o-1',
              value: order,
              headers: { 'x-text': 't1' },
              metadata: { schemas: { value: id } },
            },
          ],
        })
        const [record] = await arrived(REGISTRY_OPTION, 1)

        expect(record?.key).toBe('o-1')
        expect(record?.value).toEqual(order)
        // The library's option writes each header value as JSON: the text, with its quotes.
        expect(record?.headers.get('x-text')?.toString()).toBe('"t1"')
      },
    )
  })

  describe.skipIf(NO_JAVA)('Confluent tools', () => {
    it.for(FORMATS)('is read by Java: %s values we write', { timeout: 120_000 }, async (format, context) => {
      const to = javaReadTopic(format)
      const written = SCHEMAS_WRITTEN[format]
      const id = await registerSchema(`${to}-value`, written.schema, written.type)

      await kafkaProducer().sendMessage({
        topic: to,
        key: 'o-1',
        value: { id: 'o-1', amount: 5 },
        metadata: { schemas: { value: id } },
      })

      expect(await javaConsume(format, to, 1, context.signal)).toEqual([{ id: 'o-1', amount: 5 }])
    })

    it.for(FORMATS)(
      'reads what Java writes: %s values, with their key and header',
      { timeout: 120_000 },
      async (format, context) => {
        const to = javaWriteTopic(format)

        await javaProduce(
          format,
          to,
          SCHEMAS_JAVA[format],
          [{ key: 'o-1', value: { id: 'o-1', amount: 5 }, headers: { 'x-text': 't1' } }],
          context.signal,
        )
        const [record] = await arrived(to, 1)
        const [stored] = await readRecords(to, 1, context)

        expect(record?.key).toBe('o-1')
        expect(record?.value).toEqual({ id: 'o-1', amount: 5 })
        expect(record?.headers.get('x-text')?.toString()).toBe('t1')
        expect(record?.schemaID).toBe(stored?.value.readInt32BE(1))
      },
    )

    it(
      'exchanges a record of nested, optional and binary fields with Java, both ways',
      { timeout: 120_000 },
      async context => {
        const invoice = {
          id: 'i-1',
          issuedAt: Date.UTC(2026, 11, 17),
          status: 'PAID',
          note: 'Übergabe am Freitag',
          paidBy: null,
          lines: [
            { sku: 'beans', quantity: 2 },
            { sku: 'filter', quantity: 1 },
          ],
          labels: { region: 'eu' },
          signature: Buffer.from([4, 0, 255]),
        }
        // Avro's JSON form, which the tools read and print: a union names its type, and bytes are Latin-1 text.
        const asJava = {
          ...invoice,
          note: { string: invoice.note },
          signature: invoice.signature.toString('latin1'),
          currency: 'EUR',
        }
        const id = await registerSchema(`${INVOICES_OUT}-value`, INVOICE_AVRO)

        // Sent without its currency: the schema's default goes out.
        await kafkaProducer().sendMessage({
          topic: INVOICES_OUT,
          key: 'i-1',
          value: invoice,
          metadata: { schemas: { value: id } },
        })
        expect(await javaConsume('avro', INVOICES_OUT, 1, context.signal)).toEqual([asJava])

        await javaProduce('avro', INVOICES_IN, INVOICE_AVRO, [{ key: 'i-1', value: asJava }], context.signal)
        const [record] = await arrived(INVOICES_IN, 1)

        expect(record?.value).toEqual({ ...invoice, currency: 'EUR' })
      },
    )

    // Confluent writes a value whose whole schema is `bytes` as it is, and the same type inside another one with its
    // length first: one byte too many on either side changes a digest.
    it(
      'sends documents as plain Avro bytes to a Java application, and reads the receipts it answers with',
      { timeout: 120_000 },
      async context => {
        const documents = new Map([
          ['contract', { file: 'contract.txt', content: Buffer.from('\u0004hi, signed') }],
          ['scan', { file: 'scan.png', content: randomBytes(100 * 1024) }],
          ['blank', { file: 'blank.txt', content: Buffer.alloc(0) }],
        ])
        const id = await registerSchema(`${DOCUMENTS}-value`, '"bytes"')

        for (const [key, { file, content }] of documents) {
          await kafkaProducer().sendMessage({
            topic: DOCUMENTS,
            key,
            value: content,
            headers: { 'x-file': file },
            metadata: { schemas: { value: id } },
          })
        }
        await archiveDocuments(DOCUMENTS, RECEIPTS, documents.size, context.signal)

        // What Java read of each document, from the bytes it answered with: a wrong one fails here, not as a receipt
        // that never arrives.
        const digests = [...documents.values()].map(({ content }) => createHash('sha256').update(content).digest('hex'))
        const stored = await readRecords(RECEIPTS, documents.size, context)
        expect(stored.map(record => record.value.subarray(5).toString('hex'))).toEqual(digests)

        const receipts = await arrived(RECEIPTS, documents.size)
        expect(receipts.map(receipt => receipt.key)).toEqual([...documents.keys()])
        expect(receipts.map(receipt => (receipt.value as Buffer).toString('hex'))).toEqual(digests)
        expect(receipts.map(receipt => receipt.headers.get('x-file')?.toString())).toEqual(
          [...documents.values()].map(({ file }) => file),
        )
        expect(receipts.map(receipt => receipt.schemaID)).toEqual(stored.map(record => record.value.readInt32BE(1)))
      },
    )
  })

  describe.skipIf(NO_JAVA)('keys with Confluent tools', () => {
    it.for(KEY_CASES)(
      'writes a key as Java does ($name), byte for byte and to the same partition, and reads the one Java wrote',
      { timeout: 120_000 },
      async ({ name, format, schema, type, key, asJava = key }, context) => {
        const ours = keyTopic(name, 'caffeine')
        const theirs = keyTopic(name, 'java')
        const value = { id: 'o-1', amount: 5 }
        const ids = {
          key: await registerSchema(`${ours}-key`, schema, type),
          value: await registerSchema(`${ours}-value`, SCHEMAS_JAVA[format], type),
        }
        const reader = await startApp(context, 'kafka-sr-keys', `caffeine-e2e-sr-keys-${name}-${RUN}`, k =>
          k.schemaRegistry(newRegistry(), { keys: true }),
        )

        await app.container
          .get<KafkaProducer<KafkaHeaderValue, unknown>>(KafkaProducer)
          .send(ours, value, { key, metadata: { schemas: ids } })
        await javaProduce(format, theirs, SCHEMAS_JAVA[format], [{ key: asJava, value }], context.signal, schema)

        const [sent] = await readRecords(ours, 1, context)
        const [fromJava] = await readRecords(theirs, 1, context)
        const handled = await recorder.until(reader.container.get(KeysConsumer), all =>
          all.some(entry => entry.topic === theirs),
        )
        expect(sent?.key.toString('hex')).toBe(fromJava?.key.toString('hex'))
        expect(sent?.key.readInt32BE(1)).toBe(ids.key)
        expect(sent?.partition).toBe(fromJava?.partition)
        expect(handled.find(entry => entry.topic === theirs)?.key).toEqual(key)
      },
    )
  })

  describe('a registry that cannot answer', () => {
    it(
      'fails the consumer, keeps its offset, and carries on once the registry is back',
      { timeout: 120_000 },
      async context => {
        const known = await registerSchema(`${OUTAGE}-value`, ORDER_AVRO)
        const fresh = await registerSchema(`${OUTAGE}-shipped`, SHIPPED_AVRO)
        const registryURL = new URL(SCHEMA_REGISTRY_URL)
        const proxy = await startProxy({ host: registryURL.hostname, port: Number(registryURL.port) })
        context.onTestFinished(() => proxy.close())
        const group = `caffeine-e2e-sr-outage-${RUN}`
        const consumer = await startApp(context, 'kafka-sr-outage', group, k =>
          k.health().schemaRegistry(newRegistry(`http://127.0.0.1:${proxy.port}`, { retries: 0 })),
        )
        const handler = consumer.container.get(OutageConsumer)
        const failures: unknown[] = []
        const failed = Promise.withResolvers<void>()
        consumer.container.get(KafkaListenerContainer).on('error', ({ error }) => {
          failures.push(error)
          failed.resolve()
        })
        const readiness = async (): Promise<string | undefined> =>
          (await consumer.health.readiness()).outcomes.find(outcome => outcome.name === 'kafka')?.status
        const send = directProducer(context)

        await send(OUTAGE, 'a-1', { id: 'a-1', amount: 1 }, known)
        await recorder.until(handler, all => all.length >= 1)
        await expect.poll(() => committedOffset(group, OUTAGE), { timeout: 30_000, interval: 100 }).toBe(1n)

        proxy.refuse()
        proxy.dropConnections()
        await send(OUTAGE, 'b-1', { id: 'b-1', carrier: 'ups' }, fresh)
        await failed.promise
        await expect.poll(readiness, { timeout: 30_000, interval: 100 }).toBe('down')

        expect(failures[0]).toBeInstanceOf(ErrKafkaSchemaFetch)
        expect((failures[0] as ErrKafkaSchemaFetch).schemaID).toBe(fresh)
        expect(await committedOffset(group, OUTAGE)).toBe(1n)

        await send(OUTAGE, 'a-2', { id: 'a-2', amount: 2 }, known)
        proxy.accept()
        // A record may be handled twice after a reopen: the distinct ones are what must all arrive.
        const handled = await recorder.until(handler, all => new Set(all.map(entry => entry.key)).size >= 3)

        expect(new Set(handled.map(entry => entry.key))).toEqual(new Set(['a-1', 'a-2', 'b-1']))
        await expect.poll(readiness, { timeout: 30_000, interval: 100 }).toBe('up')
        await expect
          .poll(() => committedOffset(group, OUTAGE), { timeout: 30_000, interval: 100 })
          .toBe(await latestOffset(OUTAGE))
      },
    )

    it(
      'closes without waiting for a registry that holds a request open, and loses no record',
      { timeout: 120_000 },
      async context => {
        const fresh = await registerSchema(`${SHUTDOWN}-value`, ORDER_AVRO)
        const hung = await startUpstream('hang')
        context.onTestFinished(() => hung.close())
        const group = `caffeine-e2e-sr-shutdown-${RUN}`
        const first = await startApp(context, 'kafka-sr-shutdown', group, k =>
          k.drainTimeout(5 * Second).schemaRegistry(newRegistry(hung.origin, { retries: 0, timeout: 60_000 })),
        )

        await directProducer(context)(SHUTDOWN, 'a-1', { id: 'a-1', amount: 1 }, fresh)
        await hung.arrived(1)
        expect(hung.arrivals[0]?.path).toBe(`/schemas/ids/${fresh}`)

        const closing = performance.now()
        await first.close()
        expect(performance.now() - closing).toBeLessThan(10_000)

        const second = await startApp(context, 'kafka-sr-shutdown', group, k => k.schemaRegistry(newRegistry()))
        const handled = await recorder.until(second.container.get(ShutdownConsumer), all => all.length >= 1)

        expect(handled.map(entry => entry.key)).toEqual(['a-1'])
      },
    )
  })

  describe('an order pipeline during a release', () => {
    const v1 = (id: string, amount: number): Order => ({ id, amount })
    const v2 = (id: string, amount: number): Order => ({ id, amount, currency: 'EUR' })

    it.skipIf(NO_JAVA)(
      'keeps a ledger across a schema release, a Java sender, a flaky order, a declined one and three bad records',
      { timeout: 120_000 },
      async context => {
        const group = `caffeine-e2e-sr-payments-${RUN}`
        // A recoverer of the application publishes to this topic, so the engine does not create it.
        await createTopics([`${ORDERS_PIPELINE}-${group}.DLT`], 3)
        const errors: unknown[] = []
        const bad: Array<{ error: ErrKafkaDeserialization; record: KafkaMessage }> = []
        let deadLetter: KafkaRecoverer | undefined
        const badArrived = Promise.withResolvers<void>()
        const payments = await startApp(context, 'kafka-sr-payments', group, k =>
          k
            .schemaRegistry(newRegistry())
            .retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 200 * Millisecond } })
            .recoverer((record, error, ctx) => {
              if (error instanceof ErrKafkaDeserialization) {
                bad.push({ error, record })
                if (bad.length === 3) {
                  badArrived.resolve()
                }
                return
              }
              return deadLetter!(record, error, ctx)
            }),
        )
        deadLetter = deadLetterRecoverer(payments.container.get(KafkaProducer))
        payments.container.get(KafkaListenerContainer).on('error', ({ error }) => errors.push(error))
        const ledger = payments.container.get(PaymentsConsumer)
        const checkout = await startApp(context, 'kafka-sr-checkout', `caffeine-e2e-sr-checkout-${RUN}`, k =>
          k.schemaRegistry(newRegistry()),
        )
        const checkoutNext = await startApp(context, 'kafka-sr-checkout', `caffeine-e2e-sr-checkout-next-${RUN}`, k =>
          k.schemaRegistry(newRegistry()),
        )
        const sends = async (application: typeof checkout, orders: Order[], schemaID: number): Promise<void> => {
          await application.container.get<KafkaProducer>(KafkaProducer).sendBatch(
            orders.map((order): KafkaOutboundMessage => ({
              topic: ORDERS_PIPELINE,
              key: order.id,
              value: order,
              metadata: { schemas: { value: schemaID } },
            })),
          )
        }

        // 1. Release v1: six orders from checkout, three from a Java service, then the two that fail.
        const idV1 = await registerSchema(`${ORDERS_PIPELINE}-value`, PIPELINE_V1)
        const placed = ['o-1', 'o-2', 'o-3', 'o-4', 'o-5', 'o-6'].map((id, index) => v1(id, 10 + index))
        await sends(checkout, placed, idV1)
        const fromJava = ['j-1', 'j-2', 'j-3'].map((id, index) => v1(id, 20 + index))
        await javaProduce(
          'avro',
          ORDERS_PIPELINE,
          PIPELINE_V1,
          fromJava.map(order => ({ key: order.id, value: order })),
          context.signal,
        )
        await sends(checkout, [v1('flaky', 31), v1('declined', 32)], idV1)

        // 2. CI registers v2 while payments runs; the new checkout sends it as the old one still sends v1.
        const idV2 = await registerSchema(`${ORDERS_PIPELINE}-value`, PIPELINE_V2)
        const next = ['n-1', 'n-2', 'n-3', 'n-4'].map((id, index) => v2(id, 40 + index))
        const late = [v1('o-7', 17), v1('o-8', 18)]
        await Promise.all([sends(checkoutNext, next, idV2), sends(checkout, late, idV1)])

        // 3. A broken producer: plain JSON, an id no registry holds, and bytes that only look like the wire format, whose
        // id is negative.
        const plainJSON = Buffer.from(JSON.stringify({ id: 'broken', amount: 1 }))
        const unknownID = Buffer.alloc(8)
        unknownID.writeInt32BE(UNREGISTERED_ID, 1)
        const garbage = Buffer.from([0, 255, 255, 255, 254, 1])
        await produceRaw(ORDERS_PIPELINE, [plainJSON, unknownID, garbage])

        // 4. Both versions go on arriving.
        await Promise.all([sends(checkoutNext, [v2('n-5', 45)], idV2), sends(checkout, [v1('o-9', 19)], idV1)])

        const seenByPayments = await recorder.until(
          ledger,
          all =>
            new Set(all.filter(entry => !entry.failed).map(entry => entry.key)).size === 18 &&
            all.filter(entry => entry.key === 'declined').length === 3,
        )
        await badArrived.promise
        const [dead] = await readRecords(`${ORDERS_PIPELINE}-${group}.DLT`, 1, context)
        const sent = (await readRecords(ORDERS_PIPELINE, 22, context)).find(
          record => record.key?.toString() === 'declined',
        )
        await payments.close()

        const good = [...placed, ...late, v1('o-9', 19), ...fromJava, v1('flaky', 31), ...next, v2('n-5', 45)]
        expect(
          Object.fromEntries(
            seenByPayments.filter(entry => !entry.failed).map(entry => [entry.key, entry.value as Order]),
          ),
        ).toEqual(Object.fromEntries(good.map(order => [order.id, order])))
        expect(
          seenByPayments.filter(entry => entry.key === 'flaky').map(entry => [entry.attempt, entry.failed]),
        ).toEqual([
          [1, true],
          [2, false],
        ])
        expect(errors).toEqual([])

        expect(await latestOffset(`${ORDERS_PIPELINE}-${group}.DLT`, [0, 1, 2])).toBe(1n)
        expect(dead?.key.toString()).toBe('declined')
        expect(Buffer.compare(dead!.value, sent!.value)).toBe(0)
        expect(await javaConsume('avro', `${ORDERS_PIPELINE}-${group}.DLT`, 1, context.signal)).toEqual([
          { id: 'declined', amount: 32 },
        ])

        expect(bad).toHaveLength(3)
        const format = bad.filter(entry => entry.error.cause instanceof ErrKafkaSchemaFormat)
        const withSchema = (id: number) =>
          bad.filter(entry => (entry.error.cause as { missingSchema?: number }).missingSchema === id)
        expect(format.map(entry => entry.record.value)).toEqual([plainJSON])
        expect(withSchema(UNREGISTERED_ID).map(entry => entry.record.value)).toEqual([unknownID])
        expect(withSchema(-2).map(entry => entry.record.value)).toEqual([garbage])
        expect(await committedOffset(group, ORDERS_PIPELINE, [0, 1, 2])).toBe(22n)
        expect(idV2).not.toBe(idV1)
      },
    )
  })
})
