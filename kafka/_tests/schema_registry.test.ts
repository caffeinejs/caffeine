import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import {
  ConfluentSchemaRegistry,
  type ConfluentSchemaRegistryOptions,
  jsonDeserializer,
  UserError,
} from '@platformatic/kafka'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../broker.testkit.js'
import type { KafkaMessage } from '../config.js'
import { KafkaListenerContainer } from '../consumer/consumer.js'
import { KafkaHandler } from '../decorators/kafka_handler.js'
import { KafkaListener } from '../decorators/kafka_listener.js'
import { KafkaParams } from '../decorators/kafka_params.js'
import { ErrKafkaDeserialization, ErrKafkaSchemaFetch, ErrKafkaSchemaFormat } from '../errors.js'
import type { KafkaBuilder } from '../kafka_builder.js'
import type { KafkaFailure } from '../observability/observability.js'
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

const V1 = 1
const V2 = 2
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
    return stub
  }

  async function boot(
    profile: string,
    stub: StubRegistry,
    configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
    options: Partial<ConfluentSchemaRegistryOptions> = {},
  ) {
    handled = []
    batches = []
    const broker = new FakeBroker({ applyDeserializers: true })
    const registry = new ConfluentSchemaRegistry({ url: stub.url, retries: 0, ...options })
    const app = createApplication({ profiles: [profile] }).install(
      KafkaWithClients(broker.clients(), k => configure(k.brokers('b').schemaRegistry(registry))),
    )
    await app.run()
    running = app
    const container = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
    return { broker, container }
  }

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
})
