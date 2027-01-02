import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import {
  ConfluentSchemaRegistry,
  type ConfluentSchemaRegistryOptions,
  jsonDeserializer,
  ProduceAcks,
  UserError,
} from '@platformatic/kafka'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import type { KafkaMessage } from '../config.js'
import { KafkaListenerContainer } from '../consumer/consumer.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { KafkaParams } from '../decorators/kafka_params.js'
import { ErrKafkaDeserialization, ErrKafkaSchemaFetch, ErrKafkaSchemaFormat, ErrKafkaSend } from '../errors.js'
import { Kafka } from '../feature.js'
import type { KafkaBuilder } from '../kafka_builder.js'
import type { KafkaFailure } from '../observability/observability.js'
import { KafkaProducer } from '../producer.js'
import { encodeJSON, startRegistry, type StubRegistry } from '../schema_registry.testkit.js'
import { IKafkaListenerContainer, RetryHeaders } from '../symbols.js'

const ORDER_V1 = JSON.stringify({
  type: 'object',
  properties: { id: { type: 'string' }, amount: { type: 'integer' } },
  required: ['id', 'amount'],
})

// The release adds a field that every later producer writes.
const ORDER_V2 = JSON.stringify({
  type: 'object',
  properties: { id: { type: 'string' }, amount: { type: 'integer' }, currency: { type: 'string' } },
  required: ['id', 'amount', 'currency'],
})

const ORDER_KEY = JSON.stringify({
  type: 'object',
  properties: { tenant: { type: 'string' }, id: { type: 'integer' } },
  required: ['tenant', 'id'],
})

const orderKey = { tenant: 'a', id: 42 }

const V1 = 1
const V2 = 2
const KEY = 9
const UNKNOWN = 7777

// What the listeners of this file received, reset by `boot`.
let handled: KafkaMessage[] = []
let batches: KafkaMessage[][] = []

@KafkaHandler()
@Profile('sr-orders')
class OrdersConsumer {
  @KafkaListener({ topics: 'sr-orders', groupID: 'sr-g' })
  onOrder(message: KafkaMessage): void {
    handled.push(message)
  }
}

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

@KafkaHandler()
@Profile('sr-retry')
class RetryConsumer {
  @KafkaListener({ topics: 'sr-retry', groupID: 'sr-retry-g' })
  onOrder(message: KafkaMessage): void {
    handled.push(message)
    throw new ErrBoom('cannot place the order')
  }
}

@KafkaHandler()
@Profile('sr-batch')
class BatchConsumer {
  @KafkaListener({ topics: 'sr-batch', groupID: 'sr-batch-g', batch: 10 })
  @KafkaParams(k => [k.message()])
  onOrders(messages: KafkaMessage[]): void {
    batches.push(messages)
  }
}

@KafkaHandler()
@Profile('sr-opt-out')
class OptOutConsumer {
  @KafkaListener({ topics: 'sr-plain', groupID: 'sr-plain-g', deserializers: { value: jsonDeserializer as never } })
  onPlain(message: KafkaMessage): void {
    handled.push(message)
  }

  @KafkaListener({ topics: 'sr-raw', groupID: 'sr-raw-g', deserializers: { value: ((data: Buffer) => data) as never } })
  onRaw(message: KafkaMessage): void {
    handled.push(message)
  }
}

@KafkaHandler()
@Profile('sr-opt-out-retry')
class OptOutRetryConsumer {
  @KafkaListener({ topics: 'sr-raw', groupID: 'sr-raw-g', deserializers: { value: ((data: Buffer) => data) as never } })
  onRaw(message: KafkaMessage): void {
    handled.push(message)
    throw new ErrBoom('cannot place the order')
  }
}

@KafkaHandler()
@Profile('sr-own-key')
class OwnKeyConsumer {
  @KafkaListener({
    topics: 'sr-own-key',
    groupID: 'sr-own-key-g',
    deserializers: { key: ((data?: Buffer) => `key:${data?.toString()}`) as never },
  })
  onOrder(message: KafkaMessage): void {
    handled.push(message)
  }
}

const schemaOf = (message: KafkaMessage): unknown =>
  (message.metadata as { schemas?: { value?: number } }).schemas?.value

describe('a schema registry through the engine', () => {
  let running: { close(): Promise<void> } | undefined

  afterEach(async () => {
    if (vi.isFakeTimers()) {
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
    }
    await running?.close()
    running = undefined
  })

  async function registryWith(onTestFinished: Parameters<typeof startRegistry>[0]['onTestFinished']) {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(V1, { schemaType: 'JSON', schema: ORDER_V1 })
    stub.schemas.set(V2, { schemaType: 'JSON', schema: ORDER_V2 })
    stub.schemas.set(KEY, { schemaType: 'JSON', schema: ORDER_KEY })
    return stub
  }

  async function boot(
    profile: string,
    stub: StubRegistry,
    configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
    options: Partial<ConfluentSchemaRegistryOptions> = {},
    keys = false,
  ) {
    handled = []
    batches = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const registry = new ConfluentSchemaRegistry({ url: stub.url, retries: 0, ...options })
    const app = createApplication({ profiles: [profile] }).install(
      KafkaWithClients(broker.clients(), k => configure(k.brokers('b').schemaRegistry(registry, { keys }))),
    )
    await app.run()
    running = app
    const container = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
    return { broker, container }
  }

  const bootWithKeys = (profile: string, stub: StubRegistry, configure?: (k: KafkaBuilder) => KafkaBuilder) =>
    boot(profile, stub, configure, {}, true)

  // The timers are faked after `run()` and after a first real `fetch`: undici builds its own clock on first use.
  async function fakeTimers(stub: StubRegistry): Promise<void> {
    await fetch(`${stub.url}/warm-up`)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  }

  it('hands a listener the decoded value and the schema it was written with, and keeps the key and the headers as text and bytes', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-orders', stub)

    broker.produce({
      topic: 'sr-orders',
      key: 'o-1',
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
      headers: { 'x-text': 't1' },
    })
    await broker.committedOn('sr-orders', 1)

    expect(handled).toHaveLength(1)
    expect(handled[0]!.value).toEqual({ id: 'o-1', amount: 5 })
    expect(schemaOf(handled[0]!)).toBe(V1)
    expect(handled[0]!.key).toBe('o-1')
    expect(handled[0]!.headers.get('x-text')).toEqual(Buffer.from('t1'))
  })

  it('decodes two schema versions interleaved on one topic, asking the registry once for each', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-orders', stub)

    broker.produce({ topic: 'sr-orders', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    broker.produce({ topic: 'sr-orders', value: encodeJSON(V2, { id: 'n-1', amount: 7, currency: 'EUR' }) })
    broker.produce({ topic: 'sr-orders', value: encodeJSON(V1, { id: 'o-2', amount: 6 }) })
    broker.produce({ topic: 'sr-orders', value: encodeJSON(V2, { id: 'n-2', amount: 8, currency: 'EUR' }) })
    await broker.committedOn('sr-orders', 4)

    expect(handled.map(message => message.value)).toEqual([
      { id: 'o-1', amount: 5 },
      { id: 'n-1', amount: 7, currency: 'EUR' },
      { id: 'o-2', amount: 6 },
      { id: 'n-2', amount: 8, currency: 'EUR' },
    ])
    expect(handled.map(schemaOf)).toEqual([V1, V2, V1, V2])
    expect(stub.requests).toEqual(['/schemas/ids/1', '/schemas/ids/2'])
  })

  it('gives an unknown schema and a value that is not in the wire format to the recoverer with their bytes, commits them, and goes on', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const rejected: Array<{ record: KafkaMessage; error: unknown }> = []
    const { broker } = await boot('sr-orders', stub, k =>
      k.recoverer((record, error) => void rejected.push({ record, error })),
    )
    const unknown = encodeJSON(UNKNOWN, { id: 'x', amount: 1 })
    const plain = Buffer.from(JSON.stringify({ id: 'y', amount: 2 }))

    broker.produce({ topic: 'sr-orders', value: unknown })
    broker.produce({ topic: 'sr-orders', value: plain })
    broker.produce({ topic: 'sr-orders', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    await broker.committedOn('sr-orders', 3)

    expect(rejected).toHaveLength(2)
    expect(rejected[0]!.error).toBeInstanceOf(ErrKafkaDeserialization)
    expect(rejected[0]!.error).toMatchObject({ part: 'value' })
    expect((rejected[0]!.error as ErrKafkaDeserialization).cause).toBeInstanceOf(UserError)
    expect((rejected[0]!.error as ErrKafkaDeserialization).cause).toMatchObject({ missingSchema: UNKNOWN })
    expect(rejected[0]!.record.value).toEqual(unknown)
    expect(rejected[0]!.record.offset).toBe(0n)
    expect(rejected[1]!.error).toBeInstanceOf(ErrKafkaDeserialization)
    expect(rejected[1]!.error).toMatchObject({ part: 'value' })
    expect((rejected[1]!.error as ErrKafkaDeserialization).cause).toBeInstanceOf(ErrKafkaSchemaFormat)
    expect(rejected[1]!.record.value).toEqual(plain)
    expect(rejected[1]!.record.offset).toBe(1n)
    expect(handled.map(message => message.value)).toEqual([{ id: 'o-1', amount: 5 }])
  })

  it('reports an unknown schema once to onFailure as recover when nothing recovers it, commits it, and goes on', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const failures: KafkaFailure[] = []
    const { broker } = await boot('sr-orders', stub, k => k.onFailure(failure => void failures.push(failure)))

    broker.produce({ topic: 'sr-orders', value: encodeJSON(UNKNOWN, { id: 'x', amount: 1 }) })
    broker.produce({ topic: 'sr-orders', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    await broker.committedOn('sr-orders', 2)

    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ stage: 'recover', attempt: 0, offset: 0n })
    expect(failures[0]!.error).toBeInstanceOf(ErrKafkaDeserialization)
    expect((failures[0]!.error as ErrKafkaDeserialization).cause).toMatchObject({ missingSchema: UNKNOWN })
    expect(handled.map(message => message.value)).toEqual([{ id: 'o-1', amount: 5 }])
  })

  it('reopens the consumer while the registry answers 503, commits nothing, and handles the record once it answers', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    stub.answer = () => ({ status: 503, body: '{}' })
    const { broker, container } = await boot('sr-orders', stub)
    await fakeTimers(stub)
    const errored = deferred<unknown>()
    container.on('error', payload => errored.resolve(payload.error))

    broker.produce({ topic: 'sr-orders', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    const error = await errored.promise

    expect(error).toBeInstanceOf(ErrKafkaSchemaFetch)
    expect(error).toMatchObject({ schemaID: V1 })
    expect(broker.committed).toEqual([])
    expect(handled).toEqual([])

    stub.answer = undefined
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(1000)
    await broker.committedOn('sr-orders', 1)

    expect(handled.map(message => message.value)).toEqual([{ id: 'o-1', amount: 5 }])
  })

  it('commits nothing and never calls the recoverer when the registry answers 401', async ({ onTestFinished }) => {
    const stub = await registryWith(onTestFinished)
    stub.answer = () => ({ status: 401, body: '{"error_code":40101}' })
    let rejected = 0
    const { broker, container } = await boot('sr-orders', stub, k => k.recoverer(() => void rejected++))
    await fakeTimers(stub)
    const errored = deferred<unknown>()
    container.on('error', payload => errored.resolve(payload.error))

    broker.produce({ topic: 'sr-orders', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    const error = await errored.promise

    expect(error).toBeInstanceOf(ErrKafkaSchemaFetch)
    expect((error as ErrKafkaSchemaFetch).cause).toBeInstanceOf(UserError)
    expect(broker.committed).toEqual([])
    expect(rejected).toBe(0)
    expect(handled).toEqual([])
  })

  it('forwards a record that fails its first attempt with the bytes it came with, decodes it again from the retry topic, and dead-letters the same bytes', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-retry', stub, k =>
      k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }).deadLetter(),
    )
    const bytes = encodeJSON(V1, { id: 'o-1', amount: 5 })

    broker.produce({ topic: 'sr-retry', key: 'o-1', value: bytes })
    const [retried] = await broker.sentTo('sr-retry-sr-retry-g-retry-0', 1)
    const [deadLettered] = await broker.sentTo('sr-retry-sr-retry-g.DLT', 1)

    expect(Buffer.compare(retried!.value as Buffer, bytes)).toBe(0)
    expect(Buffer.compare(deadLettered!.value as Buffer, bytes)).toBe(0)
    expect(handled.map(message => message.value)).toEqual([
      { id: 'o-1', amount: 5 },
      { id: 'o-1', amount: 5 },
    ])
    expect(handled.map(schemaOf)).toEqual([V1, V1])
  })

  // An application that starts with records left on its retry topic: none of its consumers has fetched their schema yet.
  it('fetches the schema of a record left on a retry topic, with none read from the main topic first', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-retry', stub, k =>
      k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }).deadLetter(),
    )

    broker.produce({
      topic: 'sr-retry-sr-retry-g-retry-0',
      key: 'o-1',
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
      headers: { [RetryHeaders.ATTEMPT]: '2' },
    })
    await broker.committedOn('sr-retry-sr-retry-g-retry-0', 1)

    expect(handled.map(message => message.value)).toEqual([{ id: 'o-1', amount: 5 }])
    expect(stub.requests).toEqual(['/schemas/ids/1'])
  })

  it('reads the retry topic of a listener with its own value deserializer without the registry too', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-opt-out-retry', stub, k =>
      k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }).deadLetter(),
    )
    const bytes = encodeJSON(V1, { id: 'o-1', amount: 5 })

    broker.produce({ topic: 'sr-raw', value: bytes })
    await broker.sentTo('sr-raw-sr-raw-g.DLT', 1)

    expect(handled.map(message => message.value)).toEqual([bytes, bytes])
    expect(stub.requests).toEqual([])
  })

  it('gives protobufTypeMapper the source topic of a record on a retry topic, so a mapper by topic finds its message', async ({
    onTestFinished,
  }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(V1, { schemaType: 'PROTOBUF', schema: 'syntax = "proto3"; message Order { string id = 1; }' })
    const { broker } = await boot(
      'sr-retry',
      stub,
      k => k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }).deadLetter(),
      { protobufTypeMapper: (_id, _type, context) => (context.topic === 'sr-retry' ? 'Order' : 'Unmapped') },
    )

    // The first message of the schema, then its field 1 with the text `a`.
    broker.produce({ topic: 'sr-retry', value: Buffer.from([0, 0, 0, 0, V1, 0, 10, 1, 0x61]) })
    await broker.sentTo('sr-retry-sr-retry-g.DLT', 1)

    expect(handled.map(message => (message.value as { id: string }).id)).toEqual(['a', 'a'])
  })

  it('hands a batch listener the decoded values', async ({ onTestFinished }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-batch', stub)

    broker.produce({ topic: 'sr-batch', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    broker.produce({ topic: 'sr-batch', value: encodeJSON(V2, { id: 'n-1', amount: 7, currency: 'EUR' }) })
    await broker.committedOn('sr-batch', 2)

    expect(batches.flat().map(message => message.value)).toEqual([
      { id: 'o-1', amount: 5 },
      { id: 'n-1', amount: 7, currency: 'EUR' },
    ])
  })

  it('still decodes the value for a listener with its own key deserializer only', async ({ onTestFinished }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-own-key', stub)

    broker.produce({ topic: 'sr-own-key', key: 'o-1', value: encodeJSON(V1, { id: 'o-1', amount: 5 }) })
    await broker.committedOn('sr-own-key', 1)

    expect(handled.map(message => [message.key, message.value])).toEqual([['key:o-1', { id: 'o-1', amount: 5 }]])
    expect(stub.requests).toEqual(['/schemas/ids/1'])
  })

  it('lets a listener with its own value deserializer read plain JSON or the bytes as they are, with no request', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-opt-out', stub)
    const written = encodeJSON(V1, { id: 'o-1', amount: 5 })

    broker.produce({ topic: 'sr-plain', value: Buffer.from(JSON.stringify({ plain: true })) })
    broker.produce({ topic: 'sr-raw', value: written })
    await broker.committedOn('sr-plain', 1)
    await broker.committedOn('sr-raw', 1)

    const byTopic = (topic: string) => handled.find(message => message.topic === topic)!
    expect(byTopic('sr-plain').value).toEqual({ plain: true })
    expect(Buffer.compare(byTopic('sr-raw').value as Buffer, written)).toBe(0)
    expect((byTopic('sr-raw').value as Buffer)[0]).toBe(0)
    expect(stub.requests).toEqual([])
  })

  it('hands a listener the key decoded with its schema, with the ids of both, and none for a record without a key', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await bootWithKeys('sr-orders', stub)
    const value = encodeJSON(V1, { id: 'o-1', amount: 5 })

    broker.produce({ topic: 'sr-orders', key: encodeJSON(KEY, orderKey) as unknown as string, value })
    broker.produce({ topic: 'sr-orders', value })
    await broker.committedOn('sr-orders', 2)

    expect(handled.map(message => message.key)).toEqual([orderKey, undefined])
    expect((handled[0]!.metadata as { schemas?: unknown }).schemas).toEqual({ key: KEY, value: V1 })
    expect(stub.requests).toEqual(['/schemas/ids/9', '/schemas/ids/1'])
  })

  it('leaves a key written with a schema as text without keys, and asks for the schema of the value alone', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await boot('sr-orders', stub)
    const keyBytes = encodeJSON(KEY, orderKey)

    broker.produce({
      topic: 'sr-orders',
      key: keyBytes as unknown as string,
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
    })
    await broker.committedOn('sr-orders', 1)

    expect(handled[0]!.key).toBe(keyBytes.toString())
    expect(stub.requests).toEqual(['/schemas/ids/1'])
  })

  it('gives a record whose key has no schema, or one the registry does not know, to the recoverer with its bytes, commits it, and goes on', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const rejected: Array<{ record: KafkaMessage; error: unknown }> = []
    const { broker } = await bootWithKeys('sr-orders', stub, k =>
      k.recoverer((record, error) => void rejected.push({ record, error })),
    )
    const plain = Buffer.from('plain-key')
    const unknown = encodeJSON(UNKNOWN, orderKey)
    const value = encodeJSON(V1, { id: 'o-1', amount: 5 })

    broker.produce({ topic: 'sr-orders', key: plain as unknown as string, value })
    broker.produce({ topic: 'sr-orders', key: unknown as unknown as string, value })
    broker.produce({ topic: 'sr-orders', key: encodeJSON(KEY, orderKey) as unknown as string, value })
    await broker.committedOn('sr-orders', 3)

    expect(rejected).toHaveLength(2)
    expect(rejected[0]!.error).toBeInstanceOf(ErrKafkaDeserialization)
    expect(rejected[0]!.error).toMatchObject({ part: 'key', key: plain })
    expect((rejected[0]!.error as ErrKafkaDeserialization).cause).toBeInstanceOf(ErrKafkaSchemaFormat)
    expect(rejected[1]!.error).toBeInstanceOf(ErrKafkaDeserialization)
    expect(rejected[1]!.error).toMatchObject({ part: 'key', key: unknown, cause: { missingSchema: UNKNOWN } })
    expect(rejected.map(({ record }) => record.value)).toEqual([value, value])
    expect(handled.map(message => message.key)).toEqual([orderKey])
  })

  it('lets a listener with its own key deserializer read a key that only looks like it names a schema, with no request for it', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await bootWithKeys('sr-own-key', stub)
    // 150,994,944 as a Java `Long`: a zero byte, the id of KEY in the next four, and three more.
    const long = Buffer.from([0, 0, 0, 0, KEY, 0, 0, 0])

    broker.produce({
      topic: 'sr-own-key',
      key: long as unknown as string,
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
    })
    await broker.committedOn('sr-own-key', 1)

    expect(handled.map(message => [message.key, message.value])).toEqual([
      [`key:${long.toString()}`, { id: 'o-1', amount: 5 }],
    ])
    expect(stub.requests).toEqual(['/schemas/ids/1'])
  })

  it('reads the key with its schema for a listener with its own value deserializer, with no request for the value', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await bootWithKeys('sr-opt-out', stub)
    const value = encodeJSON(V1, { id: 'o-1', amount: 5 })

    broker.produce({ topic: 'sr-raw', key: encodeJSON(KEY, orderKey) as unknown as string, value })
    await broker.committedOn('sr-raw', 1)

    expect(handled.map(message => [message.key, message.value])).toEqual([[orderKey, value]])
    expect(stub.requests).toEqual(['/schemas/ids/9'])
  })

  it('keeps the bytes of the key through a retry topic and the dead letter, and decodes it again', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    const { broker } = await bootWithKeys('sr-retry', stub, k =>
      k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }).deadLetter(),
    )
    const keyBytes = encodeJSON(KEY, orderKey)

    broker.produce({
      topic: 'sr-retry',
      key: keyBytes as unknown as string,
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
    })
    const [retried] = await broker.sentTo('sr-retry-sr-retry-g-retry-0', 1)
    const [deadLettered] = await broker.sentTo('sr-retry-sr-retry-g.DLT', 1)

    expect(retried!.key).toEqual(keyBytes)
    expect(deadLettered!.key).toEqual(keyBytes)
    expect(handled.map(message => message.key)).toEqual([orderKey, orderKey])
  })

  it('gives protobufTypeMapper the part key and the source topic for a key on a retry topic', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    stub.schemas.set(KEY, { schemaType: 'PROTOBUF', schema: 'syntax = "proto3"; message OrderKey { string id = 1; }' })
    const { broker } = await boot(
      'sr-retry',
      stub,
      k => k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 1 } }).deadLetter(),
      {
        protobufTypeMapper: (_id, part, context) =>
          part === 'key' && context.topic === 'sr-retry' ? 'OrderKey' : 'Unmapped',
      },
      true,
    )

    broker.produce({
      topic: 'sr-retry',
      key: Buffer.from([0, 0, 0, 0, KEY, 0, 10, 1, 0x61]) as unknown as string,
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
    })
    await broker.sentTo('sr-retry-sr-retry-g.DLT', 1)

    expect(handled.map(message => (message.key as unknown as { id: string }).id)).toEqual(['a', 'a'])
  })

  it('commits nothing and recovers nothing while the schema of a key cannot be read, and handles the record once it can', async ({
    onTestFinished,
  }) => {
    const stub = await registryWith(onTestFinished)
    stub.answer = id => (id === KEY ? { status: 503, body: '{}' } : undefined)
    let rejected = 0
    const { broker, container } = await bootWithKeys('sr-orders', stub, k => k.recoverer(() => void rejected++))
    await fakeTimers(stub)
    const errored = deferred<unknown>()
    container.on('error', payload => errored.resolve(payload.error))

    broker.produce({
      topic: 'sr-orders',
      key: encodeJSON(KEY, orderKey) as unknown as string,
      value: encodeJSON(V1, { id: 'o-1', amount: 5 }),
    })
    const error = await errored.promise

    expect(error).toBeInstanceOf(ErrKafkaSchemaFetch)
    expect(error).toMatchObject({ schemaID: KEY })
    expect(broker.committed).toEqual([])

    stub.answer = undefined
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(1000)
    await broker.committedOn('sr-orders', 1)

    expect(handled.map(message => message.key)).toEqual([orderKey])
    expect(rejected).toBe(0)
  })

  // Sends through the library's own producer, which serializes a record before it looks for a broker. None answers here.
  describe('on a send', () => {
    async function producerOn(stub: StubRegistry | undefined, configure: (k: KafkaBuilder) => KafkaBuilder = k => k) {
      const app = createApplication({ profiles: ['sr-send'] }).install(
        Kafka(k => {
          k.brokers('127.0.0.1:1').client({ strict: true }).producer({ idempotent: false, retries: 0 })
          if (stub !== undefined) {
            k.schemaRegistry(new ConfluentSchemaRegistry({ url: stub.url, retries: 0 }))
          }
          return configure(k)
        }),
      )
      await app.run()
      running = app
      const kafkaProducer = app.container.get<KafkaProducer<never, unknown>>(KafkaProducer)
      const connected = vi.fn()
      kafkaProducer.producer().on('client:broker:connect', connected).on('client:broker:failed', connected)
      return { kafkaProducer, connected }
    }

    // The bytes of each key, as the partitioner gets them.
    async function keysOf(
      { kafkaProducer }: Awaited<ReturnType<typeof producerOn>>,
      messages: Array<{ key?: unknown; value?: unknown; schema?: number }>,
    ): Promise<unknown[]> {
      const keys: unknown[] = []
      const sending = kafkaProducer.producer().send({
        acks: ProduceAcks.LEADER,
        messages: messages.map(({ key, value = 1, schema }) => ({
          topic: 'orders',
          key: key as string,
          value,
          metadata: { schemas: { key: schema } },
        })),
        partitioner: (_message, key) => {
          keys.push(key)
          return 0
        },
      })
      await expect(sending).rejects.toMatchObject({ code: 'PLT_KFK_MULTIPLE' })
      return keys
    }

    const fails = (sending: Promise<unknown>): Promise<ErrKafkaSend> =>
      sending.then(
        () => {
          throw new Error('it was sent')
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(ErrKafkaSend)
          return error as ErrKafkaSend
        },
      )

    it('places each record by the bytes of its key: with its schema, as text without one, and none for a missing key', async ({
      onTestFinished,
    }) => {
      const stub = await registryWith(onTestFinished)
      const producer = await producerOn(stub)

      const keys = await keysOf(producer, [
        { key: orderKey, schema: KEY },
        { key: orderKey, schema: KEY, value: null },
        { key: 'o-1' },
        { key: null, schema: KEY },
        { schema: KEY },
      ])

      expect(keys).toEqual([
        encodeJSON(KEY, orderKey),
        encodeJSON(KEY, orderKey),
        Buffer.from('o-1'),
        undefined,
        undefined,
      ])
      expect(stub.requests).toEqual(['/schemas/ids/9'])
    })

    it("writes a key that names a schema with it, and any other with the instance's own serializer", async ({
      onTestFinished,
    }) => {
      const stub = await registryWith(onTestFinished)
      const own = (key?: unknown): Buffer => Buffer.from(`own:${JSON.stringify(key)}`)
      const producer = await producerOn(stub, k => k.serializers({ key: own as never }))

      const keys = await keysOf(producer, [{ key: orderKey, schema: KEY }, { key: orderKey }])

      expect(keys).toEqual([encodeJSON(KEY, orderKey), own(orderKey)])
    })

    it('fails a batch with a key that is not text and names no schema, and nothing reaches the broker', async ({
      onTestFinished,
    }) => {
      const stub = await registryWith(onTestFinished)
      const { kafkaProducer, connected } = await producerOn(stub)

      const error = await fails(
        kafkaProducer.sendBatch([
          { topic: 'orders', value: 1, key: orderKey, metadata: { schemas: { key: KEY } } },
          { topic: 'orders', value: { id: 'o-1', amount: 5 }, key: orderKey, metadata: { schemas: { value: V1 } } },
        ]),
      )

      expect((error.cause as Error).cause).toBeInstanceOf(TypeError)
      expect(connected).not.toHaveBeenCalled()
    })

    it('fails a key that is not text on an instance without a registry, whatever schema it names', async () => {
      const { kafkaProducer, connected } = await producerOn(undefined)

      const error = await fails(kafkaProducer.send('orders', 1, { key: orderKey, metadata: { schemas: { key: KEY } } }))

      expect((error.cause as Error).cause).toBeInstanceOf(TypeError)
      expect(connected).not.toHaveBeenCalled()
    })

    it('fails a send while the schema of its key cannot be read, with nothing sent, and writes the key once it can', async ({
      onTestFinished,
    }) => {
      const stub = await registryWith(onTestFinished)
      stub.answer = () => ({ status: 503, body: '{}' })
      const producer = await producerOn(stub)
      const { kafkaProducer, connected } = producer

      const error = await fails(kafkaProducer.send('orders', 1, { key: orderKey, metadata: { schemas: { key: KEY } } }))

      expect(error.cause).toBeInstanceOf(ErrKafkaSchemaFetch)
      expect(error.cause).toMatchObject({ schemaID: KEY })
      expect(connected).not.toHaveBeenCalled()

      stub.answer = undefined
      expect(await keysOf(producer, [{ key: orderKey, schema: KEY }])).toEqual([encodeJSON(KEY, orderKey)])
    })
  })
})
